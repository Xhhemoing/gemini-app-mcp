import { AsyncLocalStorage } from "node:async_hooks";
import fsp from "node:fs/promises";
import { MAX_INLINE_BASE64_TOTAL_BYTES } from "../core/artifacts.js";
import { DIRECT_UPLOAD_THRESHOLD_BYTES, directUploadAttachment } from "../core/direct-upload.js";
import { AsyncMutex } from "../core/primitives.js";
import { resolveModelQueryCandidates } from "../dom/models.js";
import { normalizeConversationTarget } from "../dom/sidebar.js";
import { ExtensionBridgeServer } from "../extension/bridge.js";
import type { Logger } from "../logger.js";
import type {
  AppConfig,
  ConnectionMode,
  ConversationSummary,
  GemSummary,
  GeminiFeature,
  ModelOption,
  PreparedUploadFile,
  RawDomResponseExtraction,
  SessionSnapshot,
  StreamProbe,
  UsageSnapshot,
} from "../types.js";
import type {
  DeleteConversationsResult,
  FastGenerateParams,
  FastGenerateResult,
  FastGetConversationResult,
  GeminiDriver,
  GeminiNotebookSummary,
  GeminiScheduledTask,
  ManageTaskParams,
  RawConversationTurn,
  SubmitPromptResult,
} from "./types.js";
import { isExtensionVersionAtLeast, withAuthUserUrl } from "./extension-utils.js";

export class ExtensionDriver implements GeminiDriver {
  readonly connectionMode: ConnectionMode = "extension";
  private readonly domMutex = new AsyncMutex();
  private readonly slotMutexes = new Map<string, { mutex: AsyncMutex; active: number }>();
  private readonly tabSlotStore = new AsyncLocalStorage<string>();
  private readonly preRpcUploadControllers = new Map<string, AbortController>();
  private readonly bridge: ExtensionBridgeServer;

  constructor(
    public readonly config: AppConfig,
    private readonly logger: Logger,
    bridgeOverride?: ExtensionBridgeServer,
  ) {
    this.bridge =
      bridgeOverride ??
      new ExtensionBridgeServer(
        {
          port: config.extensionPort,
          token: config.extensionToken,
          extensionId: config.extensionId,
          allowedTestOrigin: config.extensionAllowedTestOrigin,
          bridgeConfigPath: config.bridgeConfigPath,
        },
        logger,
      );
  }

  getBridge(): ExtensionBridgeServer {
    return this.bridge;
  }

  supportsTabSlots(): boolean {
    return isExtensionVersionAtLeast(this.bridge.extensionVersion, 2, 2, 0);
  }

  runInTabSlot<T>(slot: string, fn: () => Promise<T>): Promise<T> {
    if (!slot || slot === "default") return fn();
    return this.tabSlotStore.run(slot, fn);
  }

  releaseTabSlotMutex(slot: string): void {
    const entry = this.slotMutexes.get(slot);
    if (entry && entry.active === 0) {
      this.slotMutexes.delete(slot);
    }
  }

  async closeTabSlot(slot: string): Promise<void> {
    const entry = this.slotMutexes.get(slot);
    if (entry && entry.active === 0) {
      this.slotMutexes.delete(slot);
    }
    if (!this.bridge.isClientConnected()) return;
    await this.bridge.callRpc("close_managed_tab", { tabSlot: slot }, 6_000).catch(() => {});
  }

  private currentTabSlot(): string | undefined {
    const slot = this.tabSlotStore.getStore();
    return slot && slot !== "default" ? slot : undefined;
  }

  private callSlotRpc<T>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<T> {
    const slot = this.currentTabSlot();
    const payload = slot ? { ...params, tabSlot: slot } : params;
    return this.bridge.callRpc<T>(method, payload, timeoutMs);
  }

  async start(): Promise<void> {
    await this.bridge.start();
  }

  isConnected(): boolean {
    return this.bridge.isClientConnected();
  }

  onAccountPrefs(
    listener: (prefs: { primarySlot?: string | null; authUserPool?: string[] }) => void,
  ): () => void {
    return typeof this.bridge.onAccountPrefs === "function"
      ? this.bridge.onAccountPrefs(listener)
      : () => {};
  }

  syncAccountPrefs(prefs: { primarySlot?: string | null; authUserPool?: string[] }): void {
    this.bridge.sendAccountPrefs?.(prefs);
  }

  async withDomLock<T>(fn: () => Promise<T>): Promise<T> {
    const slot = this.currentTabSlot();
    if (!slot) return this.domMutex.runExclusive(fn);
    let entry = this.slotMutexes.get(slot);
    if (!entry) {
      entry = { mutex: new AsyncMutex(), active: 0 };
      this.slotMutexes.set(slot, entry);
    }
    entry.active += 1;
    try {
      return await entry.mutex.runExclusive(fn);
    } finally {
      entry.active -= 1;
      if (entry.active === 0 && this.slotMutexes.get(slot) === entry) {
        this.slotMutexes.delete(slot);
      }
    }
  }

  async ensureReady(opts?: {
    navigateIfNeeded?: boolean;
    bringToFront?: boolean;
    authUser?: string;
    forceReload?: boolean;
  }): Promise<void> {
    await this.callSlotRpc(
      "ensure_ready",
      {
        navigateIfNeeded: opts?.navigateIfNeeded !== false,
        bringToFront: Boolean(opts?.bringToFront),
        authUser: opts?.authUser ?? this.config.authUser,
        forceReload: Boolean(opts?.forceReload),
      },
      18_000,
    );
  }

  async inspectSession(opts?: {
    ensureOpen?: boolean;
    bringToFront?: boolean;
  }): Promise<SessionSnapshot> {
    if (!this.bridge.isClientConnected()) {
      return {
        status: "disconnected",
        url: "",
        conversationId: null,
        title: null,
        currentModel: null,
        connectionMode: "extension",
        actionRequired:
          `Chrome extension is not connected to ws://127.0.0.1:${this.bridge.port}/gemini-mcp (Google Chrome may be closed). ` +
          `Ensure Google Chrome is open so the extension auto-connects silently in the background; if newly installed, load extension/ in chrome://extensions.`,
      };
    }

    try {
      if (opts?.ensureOpen) {
        await this.ensureReady({
          navigateIfNeeded: true,
          bringToFront: Boolean(opts.bringToFront),
        });
      } else if (opts?.bringToFront) {
        await this.ensureReady({ navigateIfNeeded: false, bringToFront: true });
      }

      const snap = await this.callSlotRpc<SessionSnapshot>("inspect_session", {}, 8_000);
      return { ...snap, connectionMode: "extension" };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return {
        status: "error",
        url: "",
        conversationId: null,
        title: null,
        currentModel: null,
        connectionMode: "extension",
        actionRequired:
          "Gemini web frontend failed to finish loading or stopped responding in the background tab.",
        errorDetail: detail,
      };
    }
  }

  async startNewChat(opts?: {
    temporary?: boolean;
    authUser?: string;
  }): Promise<{ temporaryActive: boolean; gateSnapshot?: SessionSnapshot }> {
    return this.withDomLock(async () => {
      const res = await this.callSlotRpc<{
        temporaryActive?: boolean;
        gateSnapshot?: SessionSnapshot;
      }>("start_new_chat", {
        temporary: Boolean(opts?.temporary),
        authUser: opts?.authUser ?? this.config.authUser,
      });
      return {
        temporaryActive: Boolean(res.temporaryActive),
        ...(res.gateSnapshot ? { gateSnapshot: res.gateSnapshot } : {}),
      };
    });
  }

  async openConversation(
    idOrUrl: string,
    opts?: { authUser?: string },
  ): Promise<{ id: string; gateSnapshot?: SessionSnapshot }> {
    return this.withDomLock(async () => {
      const authUser = opts?.authUser ?? this.config.authUser;
      const baseUrl = withAuthUserUrl(this.config.appUrl, authUser);
      const target = normalizeConversationTarget(idOrUrl, baseUrl);
      const targetUrl = new URL(target.url);
      if (opts?.authUser !== undefined && targetUrl.hostname === "gemini.google.com") {
        const path = targetUrl.pathname.replace(/^\/u\/\d+(?=\/)/, "");
        targetUrl.pathname = `/u/${encodeURIComponent(opts.authUser)}${path}`;
      }
      const res = await this.callSlotRpc<{
        id?: string;
        gateSnapshot?: SessionSnapshot;
      }>(
        "open_conversation",
        {
          id: target.id,
          url: targetUrl.href,
          authUser,
        },
        45_000,
      );
      return {
        id: res.id ?? target.id,
        ...(res.gateSnapshot ? { gateSnapshot: res.gateSnapshot } : {}),
      };
    });
  }

  async listConversations(opts: {
    limit: number;
    query?: string;
    authUser?: string;
    fastOnly?: boolean;
  }): Promise<{ conversations: ConversationSummary[]; gateSnapshot?: SessionSnapshot }> {
    const authUser = opts.authUser ?? this.config.authUser;
    if (
      this.config.appUrl.startsWith("https://gemini.google.com") &&
      isExtensionVersionAtLeast(this.bridge.extensionVersion, 2, 4, 0)
    ) {
      try {
        const fastList = await this.bridge.callRpc<ConversationSummary[]>(
          "fast_list_conversations",
          { limit: opts.limit, query: opts.query, authUser },
          16_000,
        );
        if (Array.isArray(fastList)) {
          return { conversations: fastList };
        }
        throw new Error("Gemini returned an invalid conversation list.");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("NEEDS_LOGIN:")) {
          return {
            conversations: [],
            gateSnapshot: {
              status: "needs_login",
              url: withAuthUserUrl(this.config.appUrl, authUser),
              conversationId: null,
              title: null,
              currentModel: null,
              connectionMode: "extension",
              actionRequired: "Google session is not signed in or expired in Chrome.",
            },
          };
        }
        if (opts.fastOnly || opts.authUser !== undefined) throw err;
      }
    } else if (opts.fastOnly || opts.authUser !== undefined) {
      if (!this.bridge.isClientConnected()) {
        throw new Error("Chrome extension is not connected for zero-tab conversation listing.");
      }
      throw new Error("Zero-tab conversation listing requires the Gemini Web URL and extension >= 2.4.0.");
    }
    return this.withDomLock(async () => {
      const res = await this.callSlotRpc<
        ConversationSummary[] | { gateSnapshot: SessionSnapshot }
      >("list_conversations", { limit: opts.limit, query: opts.query });
      if (!Array.isArray(res) && res && "gateSnapshot" in res) {
        return { conversations: [], gateSnapshot: res.gateSnapshot };
      }
      return { conversations: Array.isArray(res) ? res : [] };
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
    const targetAuthUser = opts?.authUser ?? this.config.authUser;
    if (
      this.config.appUrl.startsWith("https://gemini.google.com") &&
      isExtensionVersionAtLeast(this.bridge.extensionVersion, 2, 4, 0)
    ) {
      try {
        const fastRes = await this.bridge.callRpc<{
          currentModel?: string | null;
          models?: ModelOption[];
        }>(
          "fast_list_models",
          {
            authUser: targetAuthUser,
            ...(opts?.forceRefresh ? { forceRefresh: true } : {}),
          },
          16_000,
        );
        if (Array.isArray(fastRes?.models) && fastRes.models.length > 0) {
          return {
            currentModel: fastRes.currentModel ?? null,
            models: fastRes.models,
          };
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("NEEDS_LOGIN:")) {
          return {
            currentModel: null,
            models: [],
            gateSnapshot: {
              status: "needs_login",
              url: withAuthUserUrl(this.config.appUrl, targetAuthUser),
              conversationId: null,
              title: null,
              currentModel: null,
              connectionMode: "extension",
              actionRequired: "Google session is not signed in or expired in Chrome.",
            },
          };
        }
        if (opts?.fastOnly || opts?.authUser !== undefined) {
          return { currentModel: null, models: [] };
        }
        // Fall back to DOM model switcher
      }
    }
    if (opts?.fastOnly || opts?.authUser !== undefined) {
      return { currentModel: null, models: [] };
    }
    return this.withDomLock(async () => {
      const res = await this.callSlotRpc<{
        currentModel?: string | null;
        models?: ModelOption[];
        gateSnapshot?: SessionSnapshot;
      }>("list_models");
      return {
        currentModel: res.currentModel ?? null,
        models: res.models ?? [],
        ...(res.gateSnapshot ? { gateSnapshot: res.gateSnapshot } : {}),
      };
    });
  }

  async selectModel(model: string): Promise<{
    previousModel: string | null;
    selectedModel: string;
    gateSnapshot?: SessionSnapshot;
  }> {
    return this.withDomLock(async () => {
      try {
        const res = await this.callSlotRpc<{
          previousModel?: string | null;
          selectedModel?: string;
          gateSnapshot?: SessionSnapshot;
        }>("select_model", { model }, 12_000);
        return {
          previousModel: res.previousModel ?? null,
          selectedModel: res.selectedModel ?? model,
          ...(res.gateSnapshot ? { gateSnapshot: res.gateSnapshot } : {}),
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("did not confirm the selection")) {
          const check = await this.callSlotRpc<{
            currentModel?: string | null;
            models?: ModelOption[];
          }>("list_models", {}, 7_000);
          const candidates = resolveModelQueryCandidates(model);
          const active = (check.models ?? []).find((m) => {
            if (!m.selected) return false;
            const hay = `${m.label} ${m.description ?? ""}`.toLowerCase();
            return candidates.some((c) => hay.includes(c));
          });
          if (active) {
            return { previousModel: null, selectedModel: active.label };
          }
        }
        throw err;
      }
    });
  }

  async setFeature(feature: GeminiFeature): Promise<{ gateSnapshot?: SessionSnapshot }> {
    return this.withDomLock(async () => {
      const res = await this.callSlotRpc<{ gateSnapshot?: SessionSnapshot }>("set_feature", {
        feature,
      });
      return res?.gateSnapshot ? { gateSnapshot: res.gateSnapshot } : {};
    });
  }

  async uploadFiles(files: PreparedUploadFile[]): Promise<{ gateSnapshot?: SessionSnapshot }> {
    if (files.length === 0) return {};
    let totalInlineBytes = 0;
    for (const f of files) {
      if (!f.base64) {
        throw new Error(
          `Large file "${f.name}" (${f.bytes} bytes) requires fast_rpc binary transfer and cannot use DOM upload_files fallback.`,
        );
      }
      totalInlineBytes += f.bytes;
      if (totalInlineBytes > MAX_INLINE_BASE64_TOTAL_BYTES) {
        throw new Error(
          `Combined inline files (${totalInlineBytes} bytes) exceed ${MAX_INLINE_BASE64_TOTAL_BYTES} byte DOM fallback limit.`,
        );
      }
    }
    return this.withDomLock(async () => {
      const res = await this.callSlotRpc<{ gateSnapshot?: SessionSnapshot }>(
        "upload_files",
        {
          files: files.map((f) => ({
            name: f.name,
            mimeType: f.mimeType,
            base64: f.base64,
          })),
        },
        60_000,
      );
      return res?.gateSnapshot ? { gateSnapshot: res.gateSnapshot } : {};
    });
  }

  async submitPrompt(prompt: string): Promise<SubmitPromptResult> {
    return this.withDomLock(async () => {
      const res = await this.callSlotRpc<SubmitPromptResult>("submit_prompt", { prompt });
      return {
        prevUserCount: res.prevUserCount ?? 0,
        prevResponseCount: res.prevResponseCount ?? 0,
        prevLastResponseHtmlLength: res.prevLastResponseHtmlLength ?? 0,
        ...(res.gateSnapshot ? { gateSnapshot: res.gateSnapshot } : {}),
      };
    });
  }

  async confirmResearchPlan(): Promise<{ confirmed: boolean; gateSnapshot?: SessionSnapshot }> {
    return this.withDomLock(async () => {
      const res = await this.callSlotRpc<{
        confirmed?: boolean;
        gateSnapshot?: SessionSnapshot;
      }>("confirm_research_plan");
      return {
        confirmed: Boolean(res.confirmed),
        ...(res.gateSnapshot ? { gateSnapshot: res.gateSnapshot } : {}),
      };
    });
  }

  async stopGeneration(): Promise<{ stopped: boolean; gateSnapshot?: SessionSnapshot }> {
    return this.withDomLock(async () => {
      const res = await this.callSlotRpc<{
        stopped?: boolean;
        gateSnapshot?: SessionSnapshot;
      }>("stop_generation");
      return {
        stopped: Boolean(res.stopped),
        ...(res.gateSnapshot ? { gateSnapshot: res.gateSnapshot } : {}),
      };
    });
  }

  async probeStream(): Promise<StreamProbe> {
    return this.callSlotRpc<StreamProbe>("probe_stream", {}, 10_000);
  }

  async pollTurnState(): Promise<{ session: SessionSnapshot; probe?: StreamProbe }> {
    if (!this.bridge.isClientConnected()) return { session: await this.inspectSession() };
    try {
      const state = await this.callSlotRpc<{ session: SessionSnapshot; probe?: StreamProbe }>(
        "poll_turn_state", {}, 8_000,
      );
      return { ...state, session: { ...state.session, connectionMode: this.connectionMode } };
    } catch (err) {
      if (err instanceof Error && /Unknown extension RPC method.*"poll_turn_state"/i.test(err.message)) {
        const session = await this.inspectSession({ ensureOpen: false });
        if (session.status === "disconnected" || session.status === "needs_login" || session.status === "needs_human_verification") {
          return { session };
        }
        return { session, probe: await this.probeStream() };
      }
      const detail = err instanceof Error ? err.message : String(err);
      return {
        session: {
          status: "error",
          url: "",
          conversationId: null,
          title: null,
          currentModel: null,
          connectionMode: this.connectionMode,
          actionRequired: "Gemini web frontend stopped responding during generation.",
          errorDetail: detail,
        },
      };
    }
  }

  async extractRawTurn(
    index: number,
    opts: { includeThoughts: boolean; extractImages: boolean },
  ): Promise<RawDomResponseExtraction> {
    return this.callSlotRpc<RawDomResponseExtraction>(
      "extract_raw_turn",
      {
        index,
        includeThoughts: opts.includeThoughts,
        extractImages: opts.extractImages,
      },
      45_000,
    );
  }

  async extractRawConversation(opts: {
    lastNTurns: number;
    includeThoughts: boolean;
  }): Promise<RawConversationTurn[]> {
    return this.callSlotRpc<RawConversationTurn[]>(
      "extract_raw_conversation",
      {
        lastNTurns: opts.lastNTurns,
        includeThoughts: opts.includeThoughts,
      },
      45_000,
    );
  }

  async captureScreenshot(opts: {
    fullPage?: boolean;
    activateIfNeeded?: boolean;
  }): Promise<Buffer> {
    const res = await this.bridge.callRpc<{ base64: string }>("capture_screenshot", {
      activateIfNeeded: Boolean(opts.activateIfNeeded),
    });
    return Buffer.from(res.base64, "base64");
  }

  getDiagnostics(): Record<string, unknown> {
    return {
      driver: "extension",
      extensionConnected: this.bridge.isClientConnected(),
      extensionVersion: this.bridge.extensionVersion,
      bridgeEndpoint: `ws://127.0.0.1:${this.bridge.port}/gemini-mcp`,
      tokenConfigPath: this.bridge.tokenConfigPath,
    };
  }

  async getUsage(opts?: { authUser?: string; forceRefresh?: boolean }): Promise<UsageSnapshot> {
    if (!this.bridge.isClientConnected()) {
      return {
        ok: false,
        windows: [],
        fetchedAt: Date.now(),
        error: `Chrome extension is not connected to ws://127.0.0.1:${this.bridge.port}/gemini-mcp.`,
      };
    }
    return this.bridge.callRpc<UsageSnapshot>(
      "get_usage",
      {
        authUser: opts?.authUser ?? this.config.authUser,
        forceRefresh: Boolean(opts?.forceRefresh),
      },
      16_000,
    );
  }

  async listGems(opts?: {
    includeHidden?: boolean;
    authUser?: string;
  }): Promise<{ gems: GemSummary[] }> {
    if (!this.bridge.isClientConnected()) {
      throw new Error(
        `Chrome extension is not connected to ws://127.0.0.1:${this.bridge.port}/gemini-mcp.`,
      );
    }
    return this.bridge.callRpc<{ gems: GemSummary[] }>(
      "fast_list_gems",
      {
        includeHidden: Boolean(opts?.includeHidden),
        authUser: opts?.authUser ?? this.config.authUser,
      },
      16_000,
    );
  }

  async fastGenerate(opts: FastGenerateParams): Promise<FastGenerateResult> {
    if (!this.config.appUrl.startsWith("https://gemini.google.com")) {
      throw new Error("FAST_PATH_SKIP: non-production appUrl uses DOM driver.");
    }
    if (!this.bridge.isClientConnected()) {
      const reconnected = this.bridge.waitForClientConnected
        ? await this.bridge.waitForClientConnected(12_000)
        : false;
      if (!reconnected) {
        throw new Error(
          `FAST_TRANSPORT_UNAVAILABLE: Chrome extension is not connected to ws://127.0.0.1:${this.bridge.port}/gemini-mcp.`,
        );
      }
    }
    const feature = opts.feature ?? "default";
    if (feature !== "default" && !isExtensionVersionAtLeast(this.bridge.extensionVersion, 2, 6, 0)) {
      throw new Error("FAST_PATH_SKIP: Extension < 2.6.0 does not support zero-tab feature modes.");
    }
    const isCarbon =
      (!opts.model && feature !== "create_image") ||
      (typeof opts.model === "string" && /carbon|argon|^auto$|^gemini-auto$/i.test(opts.model.trim()));
    const timeoutMs =
      opts.timeoutMs ?? (feature === "deep_research" ? 600_000 : isCarbon ? 420_000 : 180_000);
    const startedAt = Date.now();
    const preUploadDeadline = startedAt + timeoutMs;
    const uploadAbort = new AbortController();
    if (opts.jobId) {
      this.preRpcUploadControllers.set(opts.jobId, uploadAbort);
    }
    const stagedBlobIds: string[] = [];
    let serializedFiles: Array<Record<string, unknown>> | undefined;
    let remainingExtensionUploadBytes = 0;
    let inlineRpcBytes = 0;
    try {
      if (opts.files && opts.files.length > 0) {
        const results = new Array<Record<string, unknown>>(opts.files.length);
        let nextIdx = 0;
        const workerCount = Math.min(2, opts.files.length);
        const runFileWorker = async () => {
          while (nextIdx < opts.files!.length) {
            if (uploadAbort.signal.aborted) {
              throw new Error("FAST_CANCELLED: Fast generation cancelled during attachment upload.");
            }
            if (Date.now() >= preUploadDeadline) {
              throw new Error("FAST_TIMEOUT: Fast generation timed out during attachment upload.");
            }
            const idx = nextIdx++;
            const f = opts.files![idx];
            if (f.bytes > DIRECT_UPLOAD_THRESHOLD_BYTES && f.path) {
              try {
                const direct = await directUploadAttachment(f, {
                  timeoutMs: Math.max(1_000, preUploadDeadline - Date.now()),
                  signal: uploadAbort.signal,
                  onProgress: () => opts.onProgress?.({ stage: "uploading", elapsedMs: Date.now() - startedAt }),
                });
                const mibPerSec =
                  direct.elapsedMs > 0 ? (f.bytes / (1024 * 1024) / (direct.elapsedMs / 1000)).toFixed(2) : "0.00";
                this.logger.info("Uploaded attachment directly over TCP", {
                  name: f.name,
                  bytes: f.bytes,
                  elapsedMs: direct.elapsedMs,
                  mibPerSec,
                });
                results[idx] = {
                  name: f.name,
                  mimeType: f.mimeType,
                  bytes: f.bytes,
                  uploadPath: direct.uploadPath,
                };
                continue;
              } catch (err) {
                if (uploadAbort.signal.aborted) {
                  throw new Error("FAST_CANCELLED: Fast generation cancelled during attachment upload.");
                }
                if (Date.now() >= preUploadDeadline) {
                  throw new Error("FAST_TIMEOUT: Fast generation timed out during attachment upload.");
                }
                this.logger.warn("Direct TCP upload failed; falling back to extension upload", {
                  name: f.name,
                  error: err instanceof Error ? err.message : String(err),
                });
              }
            }
            remainingExtensionUploadBytes += f.bytes;
            const canStageBlob =
              !f.base64 ||
              (inlineRpcBytes + f.bytes > MAX_INLINE_BASE64_TOTAL_BYTES &&
                Boolean(f.path) &&
                (await fsp
                  .lstat(f.path)
                  .then((st) => st.isFile() && !st.isSymbolicLink(), () => false)));
            if (canStageBlob) {
              const blobId = this.bridge.stageUploadFile({
                filePath: f.path,
                bytes: f.bytes,
                mimeType: f.mimeType,
                name: f.name,
              });
              stagedBlobIds.push(blobId);
              results[idx] = {
                name: f.name,
                mimeType: f.mimeType,
                bytes: f.bytes,
                blobId,
              };
            } else {
              inlineRpcBytes += f.bytes;
              results[idx] = {
                name: f.name,
                mimeType: f.mimeType,
                bytes: f.bytes,
                base64: f.base64,
              };
            }
          }
        };
        await Promise.all(Array.from({ length: workerCount }, () => runFileWorker()));
        serializedFiles = results;
      }
      if (uploadAbort.signal.aborted) {
        throw new Error("FAST_CANCELLED: Fast generation cancelled during attachment upload.");
      }
    } catch (err) {
      if (opts.jobId && this.preRpcUploadControllers.get(opts.jobId) === uploadAbort) {
        this.preRpcUploadControllers.delete(opts.jobId);
      }
      if (stagedBlobIds.length > 0) this.bridge.releaseUploadBlobs(stagedBlobIds);
      throw err;
    } finally {
      if (opts.jobId && this.preRpcUploadControllers.get(opts.jobId) === uploadAbort) {
        this.preRpcUploadControllers.delete(opts.jobId);
      }
    }
    const uploadSlackMs =
      remainingExtensionUploadBytes > 4 * 1024 * 1024
        ? Math.min(360_000, Math.ceil(remainingExtensionUploadBytes / (128 * 1024)) * 1_000)
        : 0;
    const effectiveTimeoutMs = Math.min(900_000, timeoutMs + uploadSlackMs);
    if (Date.now() >= startedAt + effectiveTimeoutMs) {
      if (stagedBlobIds.length > 0) this.bridge.releaseUploadBlobs(stagedBlobIds);
      throw new Error("FAST_TIMEOUT: Fast generation timed out before submitting RPC.");
    }
    const remainingRpcTimeoutMs = Math.max(5_000, effectiveTimeoutMs - (Date.now() - startedAt));
    // Respect caller's exact timeoutMs (+ bridge slack & large-upload slack) so uploads never starve generation.
    const hardTimeoutMs = remainingRpcTimeoutMs + 15_000;
    const idleTimeoutMs =
      feature === "deep_research"
        ? Math.min(240_000, Math.max(120_000, timeoutMs + 10_000))
        : isCarbon
          ? Math.min(300_000, Math.max(180_000, timeoutMs + 10_000))
          : timeoutMs > 600_000
            ? Math.min(300_000, Math.max(150_000, timeoutMs + 10_000))
            : Math.min(150_000, Math.max(100_000, timeoutMs + 10_000));
    try {
      return await this.bridge.callRpc<FastGenerateResult>(
        "fast_generate",
        {
          ...(opts.jobId ? { jobId: opts.jobId } : {}),
          prompt: opts.prompt,
          ...(feature !== "default" ? { feature } : {}),
          ...(opts.researchPlanAction ? { researchPlanAction: opts.researchPlanAction } : {}),
          ...(opts.confirmResearchPlan ? { confirmResearchPlan: true } : {}),
          model: opts.model,
          ...(opts.gemId ? { gemId: opts.gemId } : {}),
          ...(opts.notebookIds && opts.notebookIds.length > 0 ? { notebookIds: opts.notebookIds } : {}),
          temporary: opts.temporary !== false,
          ...(opts.deferTemporaryDelete ? { deferTemporaryDelete: true } : {}),
          ...(opts.fetchImages ? { fetchImages: true } : {}),
          ...(serializedFiles ? { files: serializedFiles } : {}),
          ...(opts.conversationId ? { conversationId: opts.conversationId } : {}),
          ...(opts.responseId ? { responseId: opts.responseId } : {}),
          ...(opts.choiceId ? { choiceId: opts.choiceId } : {}),
          authUser: opts.authUser ?? this.config.authUser,
          timeoutMs: remainingRpcTimeoutMs,
        },
        idleTimeoutMs,
        {
          onProgress: opts.onProgress,
          hardTimeoutMs,
        },
      );
    } finally {
      if (stagedBlobIds.length > 0) {
        this.bridge.releaseUploadBlobs(stagedBlobIds);
      }
    }
  }

  async fastGetConversation(opts: {
    conversationId: string;
    lastNTurns: number;
    includeThoughts: boolean;
    authUser?: string;
  }): Promise<FastGetConversationResult> {
    if (!this.config.appUrl.startsWith("https://gemini.google.com")) {
      throw new Error("FAST_PATH_SKIP: non-production appUrl uses DOM driver.");
    }
    if (!this.bridge.isClientConnected()) {
      const reconnected = this.bridge.waitForClientConnected
        ? await this.bridge.waitForClientConnected(8_000)
        : false;
      if (!reconnected) {
        throw new Error(
          `FAST_TRANSPORT_UNAVAILABLE: Chrome extension is not connected to ws://127.0.0.1:${this.bridge.port}/gemini-mcp.`,
        );
      }
    }
    if (!isExtensionVersionAtLeast(this.bridge.extensionVersion, 2, 6, 0)) {
      throw new Error("FAST_PATH_SKIP: Extension < 2.6.0 does not support zero-tab conversation read.");
    }
    const target = normalizeConversationTarget(
      opts.conversationId,
      withAuthUserUrl(this.config.appUrl, opts.authUser ?? this.config.authUser),
    );
    return this.bridge.callRpc<FastGetConversationResult>(
      "fast_get_conversation",
      {
        conversationId: target.id,
        lastNTurns: opts.lastNTurns,
        includeThoughts: opts.includeThoughts,
        authUser: opts.authUser ?? this.config.authUser,
      },
      20_000,
    );
  }

  async listNotebooks(opts?: { authUser?: string }): Promise<{ notebooks: GeminiNotebookSummary[] }> {
    if (!this.bridge.isClientConnected()) {
      throw new Error(
        `Chrome extension is not connected to ws://127.0.0.1:${this.bridge.port}/gemini-mcp.`,
      );
    }
    if (!isExtensionVersionAtLeast(this.bridge.extensionVersion, 2, 7, 0)) {
      throw new Error("Extension >= 2.7.0 is required for zero-tab NotebookLM listing.");
    }
    return this.bridge.callRpc<{ notebooks: GeminiNotebookSummary[] }>(
      "fast_list_notebooks",
      { authUser: opts?.authUser ?? this.config.authUser },
      15_000,
    );
  }

  async manageTask(opts: ManageTaskParams): Promise<{
    ok?: boolean;
    action?: string;
    taskId?: string;
    tasks?: GeminiScheduledTask[];
    maxRunningTasks?: number;
    task?: GeminiScheduledTask | null;
    raw?: unknown;
  }> {
    if (!this.bridge.isClientConnected()) {
      throw new Error(
        `Chrome extension is not connected to ws://127.0.0.1:${this.bridge.port}/gemini-mcp.`,
      );
    }
    if (!isExtensionVersionAtLeast(this.bridge.extensionVersion, 2, 7, 0)) {
      throw new Error("Extension >= 2.7.0 is required for zero-tab Gemini Tasks management.");
    }
    const rpcMethod = opts.action === "list" ? "fast_list_tasks" : "fast_manage_task";
    return this.bridge.callRpc(
      rpcMethod,
      { ...opts, authUser: opts.authUser ?? this.config.authUser },
      15_000,
    );
  }

  async deleteConversations(
    conversationIds: string[],
    opts?: { authUser?: string },
  ): Promise<DeleteConversationsResult> {
    const failed = (error: string) => conversationIds.map((id) => ({ id, error }));
    if (conversationIds.length === 0) return { deleted: [], failed: [] };
    if (!this.bridge.isClientConnected()) {
      return { deleted: [], failed: failed("EXTENSION_DISCONNECTED") };
    }
    if (!isExtensionVersionAtLeast(this.bridge.extensionVersion, 2, 5, 0)) {
      return { deleted: [], failed: failed("EXTENSION_VERSION_UNSUPPORTED"), unsupported: true };
    }
    return this.bridge.callRpc<DeleteConversationsResult>(
      "fast_delete_conversations",
      { conversationIds, authUser: opts?.authUser ?? this.config.authUser },
      45_000,
    );
  }

  onConnected(listener: () => void): () => void {
    return this.bridge.onClientConnected(listener);
  }

  async cancelFastGenerate(jobId: string): Promise<boolean> {
    if (!jobId) return false;
    let cancelledLocal = false;
    const uploadController = this.preRpcUploadControllers.get(jobId);
    if (uploadController) {
      this.preRpcUploadControllers.delete(jobId);
      uploadController.abort(new Error("FAST_CANCELLED: Fast generation cancelled by caller."));
      cancelledLocal = true;
    }
    if (!this.bridge.isClientConnected()) return cancelledLocal;
    try {
      const res = await this.bridge.callRpc<{ cancelled?: boolean }>(
        "cancel_fast_generate",
        { jobId },
        5_000,
      );
      return cancelledLocal || Boolean(res?.cancelled);
    } catch {
      return cancelledLocal;
    }
  }

  async closeManagedTab(allSlots = false): Promise<void> {
    if (!this.bridge.isClientConnected()) return;
    await this.bridge.callRpc("close_managed_tab", allSlots ? { allSlots: true } : {}, 6_000).catch(() => {});
  }

  async shutdown(): Promise<void> {
    for (const controller of this.preRpcUploadControllers.values()) {
      controller.abort(new Error("FAST_CANCELLED: Driver shutting down."));
    }
    this.preRpcUploadControllers.clear();
    await this.closeManagedTab(true);
    this.slotMutexes.clear();
    this.logger.info("Shutting down extension bridge driver.");
    await this.bridge.stop();
  }
}
