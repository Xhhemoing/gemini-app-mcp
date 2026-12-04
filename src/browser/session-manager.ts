import fs from "node:fs/promises";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { sanitizeUrlForLogs } from "../config.js";
import type { Logger } from "../logger.js";
import type { AppConfig, BrowserChannel, ConnectionMode } from "../types.js";

/**
 * FIFO async mutex to serialize mutating browser interactions so concurrent
 * MCP tool calls never interleave typing, clicking, or tab navigation.
 */
export class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();

  async runExclusive<T>(fn: () => Promise<T>, acquireTimeoutMs = 25_000): Promise<T> {
    let release!: () => void;
    const prev = this.tail;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });

    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        prev,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new Error(
                  `DOM mutex acquisition timed out after ${acquireTimeoutMs}ms (previous frontend operation stalled).`,
                ),
              ),
            acquireTimeoutMs,
          );
        }),
      ]);
      if (timer) clearTimeout(timer);
      return await fn();
    } finally {
      if (timer) clearTimeout(timer);
      release();
    }
  }
}

export interface ActiveGenerationStopResult {
  wasGenerating: boolean;
  partialMarkdown: string | null;
}

export interface ActiveGenerationController {
  readonly signal: AbortSignal;
  /**
   * Executes Stop click + partial readback while the owning `gemini_send_message`
   * still holds the chat mutex, then aborts the waiter so no queued send can slip in.
   */
  requestStop: () => Promise<ActiveGenerationStopResult>;
}

export function extractConversationIdFromUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    const appMatch = parsed.pathname.match(/(?:\/u\/\d+)?\/app\/([a-zA-Z0-9_-]{3,})/);
    if (appMatch) return appMatch[1];
    const gemMatch = parsed.pathname.match(/(?:\/u\/\d+)?\/gem\/[^/]+\/([a-zA-Z0-9_-]{3,})/);
    if (gemMatch) return gemMatch[1];
    return null;
  } catch {
    return null;
  }
}

const VERIFICATION_OR_AUTH_URL_PATTERN =
  /google\.com\/sorry|\/challenge\/|\/recaptcha\/|accounts\.google\.com|workspace\.google\.com/i;

export function isConfiguredOrigin(rawUrl: string, appUrl: string): boolean {
  try {
    return new URL(rawUrl).origin === new URL(appUrl).origin;
  } catch {
    return false;
  }
}

function isGeminiOrGateUrl(rawUrl: string, appUrl: string): boolean {
  if (isConfiguredOrigin(rawUrl, appUrl)) return true;
  if (VERIFICATION_OR_AUTH_URL_PATTERN.test(rawUrl)) return true;
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === "gemini.google.com";
  } catch {
    return false;
  }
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

      if (!candidate) {
        candidate = await this.context.newPage();
      }

      this.attachPageListeners(candidate);
      this.page = candidate;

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
        const sanitizedMsg = msg.replaceAll(this.config.cdpUrl, safeEndpoint);
        throw new Error(`Failed connecting to CDP endpoint ${safeEndpoint}: ${sanitizedMsg}`);
      }

      if (this.closing) {
        await browser.close().catch(() => {});
        throw new Error("SessionManager is shutting down.");
      }

      this.browser = browser;
      this.ownsBrowser = false;
      browser.on("disconnected", () => {
        if (this.browser !== browser) return;
        if (!this.closing) {
          this.logger.warn("CDP browser disconnected; handles cleared for reconnect.");
        }
        this.resetHandles();
      });

      const existingContexts = browser.contexts();
      this.context = existingContexts[0] ?? (await browser.newContext());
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
    if (this.closing) return;
    this.closing = true;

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
  }
}
