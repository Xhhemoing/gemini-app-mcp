import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "playwright";
import { sanitizeUrlForLogs } from "../config.js";
import {
  isConfiguredOrigin,
  isTrustedAuthGateUrl,
  SessionManager,
} from "../browser/session-manager.js";
import { openConversation } from "../dom/sidebar.js";
import type { Logger } from "../logger.js";
import type {
  AppConfig,
  ConnectionMode,
  ConversationSummary,
  GeminiFeature,
  ModelOption,
  PreparedUploadFile,
  RawDomResponseExtraction,
  SessionSnapshot,
  StreamProbe,
} from "../types.js";
import type { GeminiDriver, RawConversationTurn, SubmitPromptResult } from "./types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONTENT_SCRIPT_PATH = path.resolve(__dirname, "..", "..", "extension", "content.js");
let cachedContentScriptSource: string | null = null;

function getContentScriptSource(): string {
  if (!cachedContentScriptSource) {
    cachedContentScriptSource = fs.readFileSync(CONTENT_SCRIPT_PATH, "utf8");
  }
  return cachedContentScriptSource;
}

/**
 * Playwright-backed GeminiDriver (`persistent_profile` or `cdp`) that injects and
 * delegates DOM operations to the exact same `extension/content.js` engine so both
 * drivers share 100% identical selectors, Deep Research, Temporary Chat, Canvas,
 * Sources, and Image extraction behavior.
 */
export class PlaywrightDriver implements GeminiDriver {
  readonly manager: SessionManager;
  private readonly contentScriptInjections = new WeakMap<Page, Promise<void>>();

  constructor(
    public readonly config: AppConfig,
    logger: Logger,
  ) {
    this.manager = new SessionManager(config, logger);
  }

  get connectionMode(): ConnectionMode {
    return this.manager.connectionMode;
  }

  async start(): Promise<void> {
    // Lazy launch on first tool call
  }

  isConnected(): boolean {
    return this.manager.isConnected();
  }

  async withDomLock<T>(fn: () => Promise<T>): Promise<T> {
    return this.manager.withLock(fn);
  }

  private buildOffOriginGateSnapshot(page: Page): SessionSnapshot | null {
    const rawUrl = page.url();
    if (isConfiguredOrigin(rawUrl, this.config.appUrl)) {
      return null;
    }
    const safeUrl = sanitizeUrlForLogs(rawUrl);
    if (isTrustedAuthGateUrl(rawUrl)) {
      try {
        const parsed = new URL(rawUrl);
        const host = parsed.hostname.toLowerCase();
        if (host === "accounts.google.com" || host === "workspace.google.com") {
          return {
            status: "needs_login",
            url: safeUrl,
            conversationId: null,
            title: null,
            currentModel: null,
            connectionMode: this.connectionMode,
            actionRequired: "Google Sign-In required in browser before continuing.",
          };
        }
      } catch {
        // fall through
      }
      return {
        status: "needs_human_verification",
        url: safeUrl,
        conversationId: null,
        title: null,
        currentModel: null,
        connectionMode: this.connectionMode,
        actionRequired: "Human verification required on Google page before continuing.",
      };
    }
    return {
      status: "error",
      url: safeUrl,
      conversationId: null,
      title: null,
      currentModel: null,
      connectionMode: this.connectionMode,
      actionRequired: `Refusing to interact with unexpected page origin ("${safeUrl}").`,
    };
  }

  private async ensureContentScript(page: Page): Promise<void> {
    if (!isConfiguredOrigin(page.url(), this.config.appUrl)) {
      throw new Error(
        `Refusing to inject content script on non-configured origin ("${sanitizeUrlForLogs(page.url())}").`,
      );
    }
    const existing = this.contentScriptInjections.get(page);
    if (existing) {
      await existing;
      return;
    }
    const pending = (async () => {
      if (!isConfiguredOrigin(page.url(), this.config.appUrl)) {
        throw new Error(
          `Refusing to inject content script on non-configured origin ("${sanitizeUrlForLogs(page.url())}").`,
        );
      }
      const loaded = await page
        .evaluate(() => Boolean((window as unknown as { __geminiMcpContentApi?: unknown }).__geminiMcpContentApi))
        .catch(() => false);
      if (!loaded) {
        if (!isConfiguredOrigin(page.url(), this.config.appUrl)) {
          throw new Error(
            `Refusing to inject content script on non-configured origin ("${sanitizeUrlForLogs(page.url())}").`,
          );
        }
        await page.addScriptTag({ content: getContentScriptSource() });
      }
    })();
    this.contentScriptInjections.set(page, pending);
    try {
      await pending;
    } finally {
      if (this.contentScriptInjections.get(page) === pending) {
        this.contentScriptInjections.delete(page);
      }
    }
  }

  private async callContent<T>(page: Page, action: string, params: Record<string, unknown> = {}): Promise<T> {
    await this.ensureContentScript(page);
    if (!isConfiguredOrigin(page.url(), this.config.appUrl)) {
      throw new Error(
        `Refusing to dispatch "${action}" on non-configured origin ("${sanitizeUrlForLogs(page.url())}").`,
      );
    }
    return page.evaluate(
      async ({ act, payload }) => {
        const api = (
          window as unknown as {
            __geminiMcpContentApi: {
              dispatchAction: (msg: Record<string, unknown>) => Promise<unknown>;
            };
          }
        ).__geminiMcpContentApi;
        return api.dispatchAction({ action: act, ...payload });
      },
      { act: action, payload: params },
    ) as Promise<T>;
  }

  private async inspectPageSafe(page: Page): Promise<{ snap: SessionSnapshot; gate?: SessionSnapshot }> {
    const preGate = this.buildOffOriginGateSnapshot(page);
    if (preGate) {
      return { snap: preGate, gate: preGate };
    }
    const rawSnap = await this.callContent<SessionSnapshot>(page, "inspect_session");
    const snap: SessionSnapshot = { ...rawSnap, connectionMode: this.connectionMode };
    const gate = this.checkOriginGate(page, snap);
    return { snap, gate };
  }

  private async getPageOrThrow(opts?: {
    navigateIfNeeded?: boolean;
    bringToFront?: boolean;
  }): Promise<Page> {
    return this.manager.ensurePage({
      navigateIfNeeded: opts?.navigateIfNeeded !== false,
      bringToFront: Boolean(opts?.bringToFront),
    });
  }

  private checkOriginGate(page: Page, snap: SessionSnapshot): SessionSnapshot | undefined {
    if (
      snap.status === "needs_login" ||
      snap.status === "needs_human_verification" ||
      snap.status === "disconnected"
    ) {
      return snap;
    }
    if (!isConfiguredOrigin(page.url(), this.config.appUrl)) {
      return {
        ...snap,
        status: "error",
        url: sanitizeUrlForLogs(page.url()),
        actionRequired: `Refusing to interact with unexpected page origin ("${sanitizeUrlForLogs(page.url())}").`,
      };
    }
    return undefined;
  }

  private resolveAuthAppUrl(authUser?: string): string {
    const slot = authUser ?? this.config.authUser;
    if (!slot) return this.config.appUrl;
    try {
      const parsed = new URL(this.config.appUrl);
      if (parsed.hostname.toLowerCase() === "gemini.google.com") {
        return `https://gemini.google.com/u/${encodeURIComponent(slot)}/app`;
      }
    } catch {
      // ignore
    }
    return this.config.appUrl;
  }

  private async ensureAuthSlot(page: Page, authUser?: string): Promise<void> {
    let parsed: URL;
    try {
      parsed = new URL(page.url());
    } catch {
      return;
    }
    if (parsed.hostname.toLowerCase() !== "gemini.google.com") return;
    const slot = authUser ?? this.config.authUser;
    if (!slot) {
      // Avoid sticky leakage if a prior call switched the shared tab to /u/<n>/
      const stickyMatch = parsed.pathname.match(/^\/u\/(\d+)(?:\/|$)/);
      if (stickyMatch && stickyMatch[1] !== "0") {
        await page.goto(this.config.appUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
      }
      return;
    }
    const expectedPrefix = `/u/${slot}/`;
    if (parsed.pathname === `/u/${slot}/app` || parsed.pathname.startsWith(expectedPrefix)) {
      return;
    }
    const targetUrl = `https://gemini.google.com/u/${encodeURIComponent(slot)}/app`;
    await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
    const after = new URL(page.url());
    if (
      after.hostname.toLowerCase() === "gemini.google.com" &&
      after.pathname !== `/u/${slot}/app` &&
      !after.pathname.startsWith(expectedPrefix)
    ) {
      throw new Error(
        `Failed to confirm Google account slot "/u/${slot}/" (active URL: "${sanitizeUrlForLogs(page.url())}").`,
      );
    }
  }

  async ensureReady(opts?: {
    navigateIfNeeded?: boolean;
    bringToFront?: boolean;
    authUser?: string;
  }): Promise<void> {
    await this.withDomLock(async () => {
      const page = await this.getPageOrThrow(opts);
      await this.ensureAuthSlot(page, opts?.authUser);
    });
  }

  async inspectSession(opts?: {
    ensureOpen?: boolean;
    bringToFront?: boolean;
  }): Promise<SessionSnapshot> {
    const inspect = async (): Promise<SessionSnapshot> => {
      const page = opts?.ensureOpen
        ? await this.getPageOrThrow({
            navigateIfNeeded: true,
            bringToFront: Boolean(opts.bringToFront),
          })
        : this.manager.getActivePageIfConnected();

      if (!page || page.isClosed()) {
        return {
          status: "disconnected",
          url: "",
          conversationId: null,
          title: null,
          currentModel: null,
          connectionMode: this.connectionMode,
          actionRequired: "Browser session is not connected. Call gemini_status with ensureOpen=true.",
        };
      }

      if (opts?.bringToFront && !opts?.ensureOpen) {
        await page.bringToFront().catch(() => {});
      }

      const { snap, gate } = await this.inspectPageSafe(page);
      return gate ?? snap;
    };
    return opts?.ensureOpen ? this.withDomLock(inspect) : inspect();
  }

  async startNewChat(opts?: {
    temporary?: boolean;
    authUser?: string;
  }): Promise<{ temporaryActive: boolean; gateSnapshot?: SessionSnapshot }> {
    return this.withDomLock(async () => {
      const page = await this.getPageOrThrow({ navigateIfNeeded: true });
      await this.ensureAuthSlot(page, opts?.authUser);
      const { gate } = await this.inspectPageSafe(page);
      if (gate) return { temporaryActive: false, gateSnapshot: gate };

      const res = await this.callContent<{ temporaryActive: boolean }>(page, "start_new_chat", {
        temporary: Boolean(opts?.temporary),
        appUrl: this.resolveAuthAppUrl(opts?.authUser),
      });
      return { temporaryActive: Boolean(res.temporaryActive) };
    });
  }

  async openConversation(
    idOrUrl: string,
    opts?: { authUser?: string },
  ): Promise<{ id: string; gateSnapshot?: SessionSnapshot }> {
    const urlSlot = idOrUrl.trim().match(/^(?:https?:\/\/[^/]+)?\/?u\/(\d+)\//i)?.[1];
    if (urlSlot !== undefined && opts?.authUser !== undefined && urlSlot !== opts.authUser) {
      throw new Error(
        `Conflicting account slot: URL targets "/u/${urlSlot}/" but authUser="${opts.authUser}" was requested.`,
      );
    }
    const effectiveSlot = opts?.authUser ?? urlSlot;
    return this.withDomLock(async () => {
      const page = await this.getPageOrThrow({ navigateIfNeeded: true });
      await this.ensureAuthSlot(page, effectiveSlot);
      const { gate } = await this.inspectPageSafe(page);
      if (gate) return { id: "", gateSnapshot: gate };

      const id = await openConversation(page, this.resolveAuthAppUrl(effectiveSlot), idOrUrl);
      const { gate: afterGate } = await this.inspectPageSafe(page);
      if (afterGate) return { id, gateSnapshot: afterGate };
      return { id };
    });
  }

  async listConversations(opts: {
    limit: number;
    query?: string;
    authUser?: string;
  }): Promise<{ conversations: ConversationSummary[]; gateSnapshot?: SessionSnapshot }> {
    return this.withDomLock(async () => {
      const page = await this.getPageOrThrow({ navigateIfNeeded: true });
      await this.ensureAuthSlot(page, opts.authUser);
      const { gate } = await this.inspectPageSafe(page);
      if (gate) return { conversations: [], gateSnapshot: gate };

      const conversations = await this.callContent<ConversationSummary[]>(
        page,
        "list_conversations",
        { limit: opts.limit, query: opts.query },
      );
      return { conversations };
    });
  }

  async listModels(opts?: {
    authUser?: string;
    forceRefresh?: boolean;
    fastOnly?: boolean;
  }): Promise<{
    currentModel: string | null;
    models: ModelOption[];
    gateSnapshot?: SessionSnapshot;
  }> {
    if (opts?.fastOnly) {
      return { currentModel: null, models: [] };
    }
    return this.withDomLock(async () => {
      const page = await this.getPageOrThrow({ navigateIfNeeded: true });
      await this.ensureAuthSlot(page, opts?.authUser);
      const { gate } = await this.inspectPageSafe(page);
      if (gate) return { currentModel: null, models: [], gateSnapshot: gate };

      return this.callContent<{ currentModel: string | null; models: ModelOption[] }>(
        page,
        "list_models",
      );
    });
  }

  async selectModel(model: string): Promise<{
    previousModel: string | null;
    selectedModel: string;
    gateSnapshot?: SessionSnapshot;
  }> {
    return this.withDomLock(async () => {
      const page = await this.getPageOrThrow({ navigateIfNeeded: true });
      const { gate } = await this.inspectPageSafe(page);
      if (gate) return { previousModel: null, selectedModel: model, gateSnapshot: gate };

      return this.callContent<{ previousModel: string | null; selectedModel: string }>(
        page,
        "select_model",
        { model },
      );
    });
  }

  async setFeature(feature: GeminiFeature): Promise<{ gateSnapshot?: SessionSnapshot }> {
    return this.withDomLock(async () => {
      const page = await this.getPageOrThrow({ navigateIfNeeded: true });
      const { gate } = await this.inspectPageSafe(page);
      if (gate) return { gateSnapshot: gate };

      await this.callContent(page, "set_feature", { feature });
      return {};
    });
  }

  async uploadFiles(files: PreparedUploadFile[]): Promise<{ gateSnapshot?: SessionSnapshot }> {
    if (files.length === 0) return {};
    return this.withDomLock(async () => {
      const page = await this.getPageOrThrow({ navigateIfNeeded: true });
      const { gate } = await this.inspectPageSafe(page);
      if (gate) return { gateSnapshot: gate };

      const encodedFiles = await Promise.all(
        files.map(async (f) => ({
          name: f.name,
          mimeType: f.mimeType,
          base64: f.base64 || (await fs.promises.readFile(f.path)).toString("base64"),
        })),
      );
      await this.callContent(page, "upload_files", {
        files: encodedFiles,
      });
      return {};
    });
  }

  async submitPrompt(prompt: string): Promise<SubmitPromptResult> {
    return this.withDomLock(async () => {
      const page = await this.getPageOrThrow({ navigateIfNeeded: true });
      const { gate } = await this.inspectPageSafe(page);
      if (gate) {
        return {
          prevUserCount: 0,
          prevResponseCount: 0,
          prevLastResponseHtmlLength: 0,
          gateSnapshot: gate,
        };
      }

      const res = await this.callContent<SubmitPromptResult>(page, "submit_prompt", { prompt });
      if (res.gateSnapshot) {
        return {
          ...res,
          gateSnapshot: { ...res.gateSnapshot, connectionMode: this.connectionMode },
        };
      }
      return res;
    });
  }

  async confirmResearchPlan(): Promise<{ confirmed: boolean; gateSnapshot?: SessionSnapshot }> {
    return this.withDomLock(async () => {
      const page = await this.getPageOrThrow({ navigateIfNeeded: true });
      const { gate } = await this.inspectPageSafe(page);
      if (gate) return { confirmed: false, gateSnapshot: gate };

      return this.callContent<{ confirmed: boolean }>(page, "confirm_research_plan");
    });
  }

  async stopGeneration(): Promise<{ stopped: boolean; gateSnapshot?: SessionSnapshot }> {
    return this.withDomLock(async () => {
      const page = this.manager.getActivePageIfConnected();
      if (!page) return { stopped: false };
      const { gate } = await this.inspectPageSafe(page);
      if (gate) return { stopped: false, gateSnapshot: gate };

      return this.callContent<{ stopped: boolean }>(page, "stop_generation");
    });
  }

  async probeStream(): Promise<StreamProbe> {
    const page = await this.getPageOrThrow({ navigateIfNeeded: false });
    return this.callContent<StreamProbe>(page, "probe_stream");
  }

  async pollTurnState(): Promise<{ session: SessionSnapshot; probe?: StreamProbe }> {
    const page = this.manager.getActivePageIfConnected();
    if (!page || page.isClosed()) return { session: await this.inspectSession() };
    const preGate = this.buildOffOriginGateSnapshot(page);
    if (preGate) return { session: preGate };
    const state = await this.callContent<{ session: SessionSnapshot; probe?: StreamProbe }>(
      page, "poll_turn_state",
    );
    return { ...state, session: { ...state.session, connectionMode: this.connectionMode } };
  }

  async extractRawTurn(
    index: number,
    opts: { includeThoughts: boolean; extractImages: boolean },
  ): Promise<RawDomResponseExtraction> {
    const page = await this.getPageOrThrow({ navigateIfNeeded: false });
    return this.callContent<RawDomResponseExtraction>(page, "extract_raw_turn", {
      index,
      includeThoughts: opts.includeThoughts,
      extractImages: opts.extractImages,
    });
  }

  async extractRawConversation(opts: {
    lastNTurns: number;
    includeThoughts: boolean;
  }): Promise<RawConversationTurn[]> {
    return this.withDomLock(async () => {
      const page = await this.getPageOrThrow({ navigateIfNeeded: true });
      const { gate } = await this.inspectPageSafe(page);
      if (gate) {
        throw new Error(gate.actionRequired ?? `Cannot extract conversation while session status is "${gate.status}".`);
      }
      return this.callContent<RawConversationTurn[]>(page, "extract_raw_conversation", {
        lastNTurns: opts.lastNTurns,
        includeThoughts: opts.includeThoughts,
      });
    });
  }

  async captureScreenshot(opts: {
    fullPage?: boolean;
    activateIfNeeded?: boolean;
  }): Promise<Buffer> {
    return this.withDomLock(async () => {
      const page = await this.getPageOrThrow({
        navigateIfNeeded: true,
        bringToFront: Boolean(opts.activateIfNeeded),
      });
      const { gate } = await this.inspectPageSafe(page);
      if (gate) {
        throw new Error(
          gate.actionRequired ??
            `Refusing to capture screenshot while page is gated ("${gate.status}" at "${sanitizeUrlForLogs(page.url())}").`,
        );
      }
      return page.screenshot({ fullPage: Boolean(opts.fullPage), type: "png" });
    });
  }

  getDiagnostics(): Record<string, unknown> {
    return {
      driver: "playwright",
      connectionMode: this.connectionMode,
      connected: this.isConnected(),
    };
  }

  async shutdown(): Promise<void> {
    await this.manager.shutdown();
  }
}
