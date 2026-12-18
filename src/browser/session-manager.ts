import fs from "node:fs/promises";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { sanitizeUrlForLogs } from "../config.js";
import {
  AsyncMutex,
  extractConversationIdFromUrl,
  isConfiguredOrigin,
  type ActiveGenerationController,
  type ActiveGenerationStopResult,
} from "../core/primitives.js";
import type { Logger } from "../logger.js";
import type { AppConfig, BrowserChannel, ConnectionMode } from "../types.js";

export {
  AsyncMutex,
  extractConversationIdFromUrl,
  isConfiguredOrigin,
  type ActiveGenerationController,
  type ActiveGenerationStopResult,
};

export function isTrustedAuthGateUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (host === "accounts.google.com" || host === "workspace.google.com") {
      return true;
    }
    if ((host === "www.google.com" || host === "google.com") && /^\/sorry(?:\/|$)/i.test(parsed.pathname)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function isGeminiOrGateUrl(rawUrl: string, appUrl: string): boolean {
  if (isConfiguredOrigin(rawUrl, appUrl)) return true;
  if (isTrustedAuthGateUrl(rawUrl)) return true;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "https:" && parsed.hostname.toLowerCase() === "gemini.google.com";
  } catch {
    return false;
  }
}

function sanitizeUrlsInText(text: string): string {
  return text.replace(/\b(?:https?|wss?):\/\/[^\s"'<>]+/gi, (matched) => sanitizeUrlForLogs(matched));
}

function channelFallbackOrder(preferred: BrowserChannel): BrowserChannel[] {
  const all: BrowserChannel[] = ["chrome", "msedge", "chromium"];
  return [preferred, ...all.filter((c) => c !== preferred)];
}

export class SessionManager {
  private readonly chatMutex = new AsyncMutex();
  private readonly initMutex = new AsyncMutex();
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private ownsBrowser = false;
  private closing = false;
  private shutdownPromise: Promise<void> | null = null;
  private pendingInit: Promise<unknown> | null = null;
  private activeGeneration: ActiveGenerationController | null = null;

  constructor(
    public readonly config: AppConfig,
    private readonly logger: Logger,
  ) {}

  get connectionMode(): ConnectionMode {
    return this.config.cdpUrl ? "cdp" : "persistent_profile";
  }

  async withLock<T>(fn: () => Promise<T>): Promise<T> {
    if (this.closing) {
      throw new Error("SessionManager is shutting down.");
    }
    return this.chatMutex.runExclusive(async () => {
      if (this.closing) {
        throw new Error("SessionManager is shutting down.");
      }
      return fn();
    });
  }

  /**
   * Registers an exclusive stop handler for the currently active `gemini_send_message`
   * while it holds `chatMutex`. Must be paired with `clearActiveGeneration`.
   */
  setActiveGeneration(controller: ActiveGenerationController): void {
    this.activeGeneration = controller;
  }

  clearActiveGeneration(controller: ActiveGenerationController): void {
    if (this.activeGeneration === controller) {
      this.activeGeneration = null;
    }
  }

  getActiveGeneration(): ActiveGenerationController | null {
    return this.activeGeneration;
  }

  isConnected(): boolean {
    if (!this.context) return false;
    if (this.browser && !this.browser.isConnected()) return false;
    if (this.page && this.page.isClosed()) return false;
    return true;
  }

  getActivePageIfConnected(): Page | null {
    if (!this.isConnected() || !this.page || this.page.isClosed()) {
      return null;
    }
    return this.page;
  }

  async ensurePage(options: {
    navigateIfNeeded?: boolean;
    bringToFront?: boolean;
  } = {}): Promise<Page> {
    if (this.closing) {
      throw new Error("SessionManager is shutting down.");
    }

    const { navigateIfNeeded = true, bringToFront = false } = options;

    const run = this.initMutex.runExclusive(async () => {
      if (this.closing) {
        throw new Error("SessionManager is shutting down.");
      }

      if (this.page && !this.page.isClosed() && this.isConnected()) {
        const currentUrl = this.page.url();
        if (navigateIfNeeded && !isGeminiOrGateUrl(currentUrl, this.config.appUrl)) {
          await this.page.goto(this.config.appUrl, {
            waitUntil: "domcontentloaded",
            timeout: 30_000,
          });
        }
        if (bringToFront) {
          await this.page.bringToFront().catch(() => {});
        }
        return this.page;
      }

      await this.connectContext();
      if (!this.context || this.closing) {
        throw new Error("Failed to establish browser context.");
      }

      const pages = this.context.pages().filter((p) => !p.isClosed());
      let candidate =
        pages.find((p) => isGeminiOrGateUrl(p.url(), this.config.appUrl)) ??
        pages.find((p) => p.url() === "about:blank") ??
        null;

      const createdPage = !candidate;
      if (!candidate) {
        candidate = await this.context.newPage();
      }

      try {
        const currentUrl = candidate.url();
        if (navigateIfNeeded && !isGeminiOrGateUrl(currentUrl, this.config.appUrl)) {
          this.logger.info("Navigating to Gemini App", {
            url: sanitizeUrlForLogs(this.config.appUrl),
          });
          await candidate.goto(this.config.appUrl, {
            waitUntil: "domcontentloaded",
            timeout: 30_000,
          });
        }
        if (this.closing) {
          throw new Error("SessionManager is shutting down.");
        }
      } catch (err) {
        if (createdPage) {
          await candidate.close().catch(() => {});
        }
        throw err;
      }

      this.attachPageListeners(candidate);
      this.page = candidate;

      if (bringToFront) {
        await candidate.bringToFront().catch(() => {});
      }

      return candidate;
    });

    this.pendingInit = run;
    try {
      return await run;
    } finally {
      if (this.pendingInit === run) {
        this.pendingInit = null;
      }
    }
  }

  private async connectContext(): Promise<void> {
    if (this.context && (!this.browser || this.browser.isConnected())) {
      return;
    }

    this.resetHandles();

    if (this.config.cdpUrl) {
      const safeEndpoint = sanitizeUrlForLogs(this.config.cdpUrl);
      this.logger.info("Connecting to browser via CDP", { cdpEndpoint: safeEndpoint });
      let browser: Browser;
      try {
        browser = await chromium.connectOverCDP(this.config.cdpUrl);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const sanitizedMsg = sanitizeUrlsInText(msg.replaceAll(this.config.cdpUrl, safeEndpoint));
        throw new Error(`Failed connecting to CDP endpoint ${safeEndpoint}: ${sanitizedMsg}`);
      }

      if (this.closing) {
        await browser.close().catch(() => {});
        throw new Error("SessionManager is shutting down.");
      }

      const existingContexts = browser.contexts();
      const createdContext = existingContexts.length === 0;
      let context: BrowserContext;
      try {
        context = existingContexts[0] ?? (await browser.newContext());
      } catch (err) {
        await browser.close().catch(() => {});
        this.resetHandles();
        throw err;
      }

      if (this.closing) {
        if (createdContext) {
          await context.close().catch(() => {});
        }
        await browser.close().catch(() => {});
        this.resetHandles();
        throw new Error("SessionManager is shutting down.");
      }

      this.browser = browser;
      this.context = context;
      this.ownsBrowser = false;
      browser.on("disconnected", () => {
        if (this.browser !== browser) return;
        if (!this.closing) {
          this.logger.warn("CDP browser disconnected; handles cleared for reconnect.");
        }
        this.resetHandles();
      });
      return;
    }

    await fs.mkdir(this.config.userDataDir, { recursive: true });
    const channels = channelFallbackOrder(this.config.browserChannel);
    let lastError: unknown;

    for (const channel of channels) {
      if (this.closing) {
        throw new Error("SessionManager is shutting down.");
      }
      try {
        this.logger.info("Launching persistent browser profile", {
          channel,
          userDataDir: this.config.userDataDir,
          headless: this.config.headless,
        });
        const launchOptions: Parameters<typeof chromium.launchPersistentContext>[1] = {
          headless: this.config.headless,
          viewport: this.config.headless ? { width: 1280, height: 900 } : null,
          ...(channel !== "chromium" ? { channel } : {}),
        };
        const context = await chromium.launchPersistentContext(
          this.config.userDataDir,
          launchOptions,
        );

        if (this.closing) {
          await context.close().catch(() => {});
          throw new Error("SessionManager is shutting down.");
        }

        this.context = context;
        this.browser = context.browser();
        this.ownsBrowser = true;
        context.on("close", () => {
          if (this.context !== context) return;
          if (!this.closing) {
            this.logger.warn("Persistent browser context closed.");
          }
          this.resetHandles();
        });
        return;
      } catch (err) {
        lastError = err;
        this.logger.warn(`Failed launching browser channel "${channel}", trying next fallback`, {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    throw new Error(
      `Unable to launch Chromium/Chrome/Edge persistent browser: ${
        lastError instanceof Error ? lastError.message : String(lastError)
      }`,
    );
  }

  private attachPageListeners(page: Page): void {
    page.on("close", () => {
      if (this.page === page) {
        this.logger.warn("Active Gemini tab was closed.");
        this.page = null;
      }
    });
  }

  private resetHandles(): void {
    this.page = null;
    this.context = null;
    this.browser = null;
  }

  async shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.closing = true;
    this.shutdownPromise = (async () => {
      if (this.activeGeneration) {
        await this.activeGeneration.requestStop().catch(() => {});
      }

      if (this.pendingInit) {
        await this.pendingInit.catch(() => {});
      }

      try {
        if (this.ownsBrowser && this.context) {
          this.logger.info("Closing owned persistent browser context.");
          await this.context.close().catch(() => {});
        } else if (!this.ownsBrowser && this.browser) {
          // In CDP mode, NEVER close user's pages/context; detach only.
          this.logger.info("Detaching from external CDP browser without closing user tabs.");
          await this.browser.close().catch(() => {});
        }
      } finally {
        this.resetHandles();
      }
    })();
    return this.shutdownPromise;
  }
}
