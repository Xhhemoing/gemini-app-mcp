import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "playwright";
import {
  isConfiguredOrigin,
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

  private async ensureContentScript(page: Page): Promise<void> {
    const loaded = await page
      .evaluate(() => Boolean((window as unknown as { __geminiMcpContentApi?: unknown }).__geminiMcpContentApi))
      .catch(() => false);
    if (!loaded) {
      await page.addScriptTag({ content: getContentScriptSource() });
    }
  }

  private async callContent<T>(page: Page, action: string, params: Record<string, unknown> = {}): Promise<T> {
    await this.ensureContentScript(page);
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
        actionRequired: `Refusing to interact with unexpected page origin ("${page.url()}").`,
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
    const slot = authUser ?? this.config.authUser;
    if (!slot) return;
    let parsed: URL;
    try {
      parsed = new URL(page.url());
    } catch {
      return;
    }
    if (parsed.hostname.toLowerCase() !== "gemini.google.com") return;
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
        `Failed to confirm Google account slot "/u/${slot}/" (active URL: "${page.url()}").`,
      );
    }
  }

  async ensureReady(opts?: {
    navigateIfNeeded?: boolean;
    bringToFront?: boolean;
    authUser?: string;
  }): Promise<void> {
    const page = await this.getPageOrThrow(opts);
    await this.ensureAuthSlot(page, opts?.authUser);
  }

  async inspectSession(opts?: {
    ensureOpen?: boolean;
    bringToFront?: boolean;
  }): Promise<SessionSnapshot> {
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

    const snap = await this.callContent<SessionSnapshot>(page, "inspect_session");
    return { ...snap, connectionMode: this.connectionMode };
  }

  async startNewChat(opts?: {
    temporary?: boolean;
    authUser?: string;
  }): Promise<{ temporaryActive: boolean; gateSnapshot?: SessionSnapshot }> {
    return this.withDomLock(async () => {
      const page = await this.getPageOrThrow({ navigateIfNeeded: true });
      const snap = await this.callContent<SessionSnapshot>(page, "inspect_session");
      const gate = this.checkOriginGate(page, { ...snap, connectionMode: this.connectionMode });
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
    return this.withDomLock(async () => {
      const page = await this.getPageOrThrow({ navigateIfNeeded: true });
      await this.ensureAuthSlot(page, opts?.authUser);
      const snap = await this.callContent<SessionSnapshot>(page, "inspect_session");
      const gate = this.checkOriginGate(page, { ...snap, connectionMode: this.connectionMode });
      if (gate) return { id: "", gateSnapshot: gate };

      const id = await openConversation(page, this.resolveAuthAppUrl(opts?.authUser), idOrUrl);
      const afterSnap = await this.callContent<SessionSnapshot>(page, "inspect_session");
      const afterGate = this.checkOriginGate(page, {
        ...afterSnap,
        connectionMode: this.connectionMode,
      });
      if (afterGate) return { id, gateSnapshot: afterGate };
      return { id };
    });
  }

  async listConversations(opts: {
    limit: number;
    query?: string;
  }): Promise<{ conversations: ConversationSummary[]; gateSnapshot?: SessionSnapshot }> {
    return this.withDomLock(async () => {
      const page = await this.getPageOrThrow({ navigateIfNeeded: true });
      const snap = await this.callContent<SessionSnapshot>(page, "inspect_session");
      const gate = this.checkOriginGate(page, { ...snap, connectionMode: this.connectionMode });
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
      const snap = await this.callContent<SessionSnapshot>(page, "inspect_session");
      const gate = this.checkOriginGate(page, { ...snap, connectionMode: this.connectionMode });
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
      const snap = await this.callContent<SessionSnapshot>(page, "inspect_session");
      const gate = this.checkOriginGate(page, { ...snap, connectionMode: this.connectionMode });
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
      const snap = await this.callContent<SessionSnapshot>(page, "inspect_session");
      const gate = this.checkOriginGate(page, { ...snap, connectionMode: this.connectionMode });
      if (gate) return { gateSnapshot: gate };

      await this.callContent(page, "set_feature", { feature });
      return {};
    });
  }

  async uploadFiles(files: PreparedUploadFile[]): Promise<{ gateSnapshot?: SessionSnapshot }> {
    if (files.length === 0) return {};
    return this.withDomLock(async () => {
      const page = await this.getPageOrThrow({ navigateIfNeeded: true });
      const snap = await this.callContent<SessionSnapshot>(page, "inspect_session");
      const gate = this.checkOriginGate(page, { ...snap, connectionMode: this.connectionMode });
      if (gate) return { gateSnapshot: gate };

      await this.callContent(page, "upload_files", {
        files: files.map((f) => ({
          name: f.name,
          mimeType: f.mimeType,
          base64: f.base64,
        })),
      });
      return {};
    });
  }

  async submitPrompt(prompt: string): Promise<SubmitPromptResult> {
    return this.withDomLock(async () => {
      const page = await this.getPageOrThrow({ navigateIfNeeded: true });
      const snap = await this.callContent<SessionSnapshot>(page, "inspect_session");
      const gate = this.checkOriginGate(page, { ...snap, connectionMode: this.connectionMode });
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
      const snap = await this.callContent<SessionSnapshot>(page, "inspect_session");
      const gate = this.checkOriginGate(page, { ...snap, connectionMode: this.connectionMode });
      if (gate) return { confirmed: false, gateSnapshot: gate };

      return this.callContent<{ confirmed: boolean }>(page, "confirm_research_plan");
    });
  }

  async stopGeneration(): Promise<{ stopped: boolean; gateSnapshot?: SessionSnapshot }> {
    return this.withDomLock(async () => {
      const page = this.manager.getActivePageIfConnected();
      if (!page) return { stopped: false };
      const snap = await this.callContent<SessionSnapshot>(page, "inspect_session");
      const gate = this.checkOriginGate(page, { ...snap, connectionMode: this.connectionMode });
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
    const page = await this.getPageOrThrow({ navigateIfNeeded: true });
    return this.callContent<RawConversationTurn[]>(page, "extract_raw_conversation", {
      lastNTurns: opts.lastNTurns,
      includeThoughts: opts.includeThoughts,
    });
  }

  async captureScreenshot(opts: {
    fullPage?: boolean;
    activateIfNeeded?: boolean;
  }): Promise<Buffer> {
    const page = await this.getPageOrThrow({
      navigateIfNeeded: true,
      bringToFront: Boolean(opts.activateIfNeeded),
    });
    return page.screenshot({ fullPage: Boolean(opts.fullPage), type: "png" });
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
