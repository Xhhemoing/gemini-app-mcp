import crypto from "node:crypto";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { AsyncMutex } from "./primitives.js";
import type { GeminiDriver } from "../drivers/types.js";
import {
  CleanupQueue,
  extractCanonicalConversationId,
  normalizeConversationId,
  type CleanupRecord,
} from "./cleanup-queue.js";
import type {
  CanvasArtifact,
  CodeBlock,
  ExtractedResponse,
  FailedImageArtifact,
  GeminiFeature,
  IsolationMode,
  RpcProgressEvent,
  SavedImageArtifact,
  SessionSnapshot,
  SourceLink,
  StreamProbe,
} from "../types.js";
import {
  prepareUploadFiles,
  saveGeneratedImages,
  saveReportToFile,
  truncateMarkdown,
} from "./artifacts.js";
import { finalizeExtraction, renderFullReportMarkdown, stripGeminiCites } from "./markdown.js";
import type { ManagedSessionRecord, SessionStore } from "./session-store.js";
import {
  SlotCapabilityRouter,
  type SlotCapabilityPublicSummary,
} from "./slot-capabilities.js";

export type JobStatus =
  | "running"
  | "awaiting_research_plan"
  | "completed"
  | "stopped"
  | "timed_out"
  | "quota_limited"
  | "gated"
  | "failed";

export interface AskOptions {
  prompt: string;
  files?: string[];
  model?: string;
  gemId?: string;
  notebookIds?: string[];
  feature?: GeminiFeature;
  isolation?: IsolationMode;
  sessionKey?: string;
  conversationId?: string;
  newChat?: boolean;
  keepInHistory?: boolean;
  allowActiveTabReuse?: boolean;
  authUser?: string;
  wait?: boolean;
  researchPlanAction?: "auto_confirm" | "pause";
  includeThoughts?: boolean;
  includeSources?: boolean;
  saveToFile?: string;
  overwriteSaveFile?: boolean;
  downloadImagesDir?: string;
  includeImagesInline?: boolean;
  maxResponseChars?: number;
  timeoutMs?: number;
  syncWaitCapMs?: number;
  onProgress?: (progress: RpcProgressEvent) => void;
}

export interface JobSummaryEntry {
  jobId: string;
  status: JobStatus;
  phase: JobSnapshot["phase"];
  stage?: string;
  transport: JobTransport;
  model: string | null;
  feature: GeminiFeature;
  elapsedMs: number;
  updatedAgoMs: number;
  textChars?: number;
  thoughtChars?: number;
  saveToFile?: string;
  savedFile?: { path: string; bytes: number };
  conversationId: string | null;
  error?: string;
}

export type JobTransport = "fast_rpc" | "dom";

type CleanupPolicy = "auto_delete" | "keep" | "session_ttl" | "unmanaged";
interface JobCleanup {
  policy: CleanupPolicy;
  remoteDeleted: boolean;
  queued?: boolean;
  error?: string;
}

interface SessionDeletion {
  deleted: boolean;
  remoteDeleted: boolean;
  queued?: boolean;
  skippedReason?: "active_job" | "user_bound";
}

interface ConversationReference {
  sessionKey?: string;
  conversationId?: string | null;
  authUser?: string;
}

export interface JobSnapshot {
  jobId: string;
  status: JobStatus;
  phase?: "kickoff" | "awaiting_research_plan" | "cloud_researching" | "generating" | "completed" | "stopped" | "failed" | "timed_out" | "quota_limited" | "gated";
  recommendedPollSec?: number;
  transport?: JobTransport;
  fallbackReason?: string;
  requestedModel?: string | null;
  modelDowngraded?: boolean;
  feature: GeminiFeature;
  isolation: IsolationMode;
  temporaryActive: boolean;
  sessionKey?: string;
  conversationId: string | null;
  turnIndex: number | null;
  startedAt: number;
  updatedAt: number;
  durationMs: number;
  progress?: {
    stage: string;
    textChars?: number;
    thoughtChars?: number;
    elapsedMs: number;
  };
  suspiciousShortReply?: boolean;
  session: SessionSnapshot;
  cleanup?: JobCleanup;
  response?: {
    markdown: string;
    plainText?: string;
    truncated: boolean;
    totalChars: number;
    thoughts?: string;
    codeBlocks: CodeBlock[];
    sources?: SourceLink[];
    canvas?: CanvasArtifact;
    savedFile?: { path: string; bytes: number };
    savedFileError?: string;
    savedImages?: SavedImageArtifact[];
    failedImages?: FailedImageArtifact[];
    inlineImages?: Array<{ mimeType: string; base64: string }>;
    uiBanner?: string;
    stoppedEarly: boolean;
    timedOut: boolean;
    partial?: boolean;
  };
  error?: string;
}

interface InternalJobState {
  jobId: string;
  status: JobStatus;
  transport: JobTransport;
  fallbackReason?: string;
  requestedModel?: string | null;
  modelDowngraded?: boolean;
  tabSlot?: string;
  fastPromise?: Promise<void>;
  fastResearchPlanCursor?: {
    conversationId: string;
    responseId: string;
    choiceId: string;
    confirmQuery: string;
    model?: string;
    gemId?: string;
    authUser?: string;
    deadline: number;
    onProgress?: (progress: RpcProgressEvent) => void;
  };
  drPlanConfirmed?: boolean;
  drConfirmedAt?: number;
  drCloudDetached?: boolean;
  drLastDetachCheckAt?: number;
  drLastPlanCheckAt?: number;
  drConfirmQuery?: string;
  cloudDeadline?: number;
  submitPromise?: ReturnType<GeminiDriver["submitPrompt"]>;
  cleanup: JobCleanup;
  disposable: boolean;
  remoteConversationId?: string;
  targetConversationId?: string | null;
  previousConversationId?: string | null;
  cleanupKey?: string;
  cleanupPromise?: Promise<void>;
  lastClientActivityAt: number;
  released?: boolean;
  feature: GeminiFeature;
  isolation: IsolationMode;
  temporaryActive: boolean;
  sessionKey?: string;
  authUser?: string;
  prevUserCount: number;
  prevResponseCount: number;
  prevLastResponseHtmlLength: number;
  turnIndex: number | null;
  startedAt: number;
  submittedAt: number;
  updatedAt: number;
  progressStage?: string;
  progressTextChars?: number;
  progressThoughtChars?: number;
  suspiciousShortReply?: boolean;
  deadlineTimer?: NodeJS.Timeout;
  includeThoughts: boolean;
  includeSources: boolean;
  hasFiles?: boolean;
  autoDriverTimer?: NodeJS.Timeout;
  researchPlanAction: "auto_confirm" | "pause";
  saveToFile?: string;
  overwriteSaveFile: boolean;
  downloadImagesDir?: string;
  includeImagesInline: boolean;
  maxResponseChars: number;
  artifactsPromise?: Promise<void>;
  savedFile?: { path: string; bytes: number };
  savedFileError?: string;
  savedImages?: SavedImageArtifact[];
  failedImages?: FailedImageArtifact[];
  extracted?: ExtractedResponse;
  partial?: boolean;
  uiBanner?: string;
  error?: string;
  session: SessionSnapshot;
  stopController: AbortController;
  stopPromise: Promise<JobSnapshot> | null;
  pollTail: Promise<void>;
  submitted: boolean;
  activeWaiters: number;
  consecutiveErrors: number;
  lastObservedHash: string;
  lastObservedLength: number;
  syncedSession?: Pick<SessionSnapshot, "conversationId" | "title" | "currentModel">;
  stableSince: number | null;
  startedStreaming: boolean;
  lastBanner: string | null;
  bannerSince: number | null;
}

const MAX_RETAINED_TERMINAL_JOBS = 25;
const MAX_CONCURRENT_DOM_JOBS = 4;
const MIN_DOM_FALLBACK_BUDGET_MS = 15_000;
const SYNC_WAIT_SOFT_CAP_MS = 135_000;
const MAX_INLINE_TEXT_FILE_BYTES = 64 * 1024;
const MAX_INLINE_TEXT_TOTAL_BYTES = 128 * 1024;
const RECENT_JOB_WINDOW_MS = 10 * 60_000;
const DEFAULT_INLINE_MAX_RESPONSE_CHARS = 12_000;
const DEFAULT_SAVED_FILE_PREVIEW_CHARS = 2_500;
const AUTH_SLOT_COOLDOWN_MS = 5 * 60_000;

function resolveDefaultMaxResponseChars(opts: Pick<AskOptions, "maxResponseChars" | "saveToFile">): number {
  if (typeof opts.maxResponseChars === "number") return opts.maxResponseChars;
  return opts.saveToFile ? DEFAULT_SAVED_FILE_PREVIEW_CHARS : DEFAULT_INLINE_MAX_RESPONSE_CHARS;
}

const ASYNC_KICKOFF_PREAMBLE_RE =
  /已解压|启动并行|正在后台|完成后将汇总|稍后将汇总|并行逐模块|正在分析并稍后|i['’]ve unpacked|starting parallel|launched parallel|running in the background|will summarize once|once finished|putting your report together|ok,\s*starting now/i;

const INLINEABLE_TEXT_EXT_RE =
  /\.(?:md|markdown|txt|ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|c|cpp|h|cs|rb|php|swift|kt|sql|vue|svelte|sh|ps1|toml|json|yaml|yml|xml|html|css|log)$/i;

function isLikelyAsyncKickoffPreamble(markdown: string): boolean {
  const trimmed = markdown.trim();
  if (!trimmed || trimmed.length >= 220) return false;
  return ASYNC_KICKOFF_PREAMBLE_RE.test(trimmed);
}

function maybeInlineSmallTextFilesForFast(
  prompt: string,
  files: readonly Awaited<ReturnType<typeof prepareUploadFiles>>[number][],
): { prompt: string; remainingFiles: typeof files; inlinedNames: string[] } {
  if (files.length === 0) return { prompt, remainingFiles: files, inlinedNames: [] };
  let totalBytes = 0;
  for (const f of files) {
    if (f.bytes > MAX_INLINE_TEXT_FILE_BYTES) {
      return { prompt, remainingFiles: files, inlinedNames: [] };
    }
    const isCsv = /\.csv$|\.tsv$/i.test(f.name) || f.mimeType === "text/csv" || f.mimeType === "text/tab-separated-values";
    if (isCsv) {
      return { prompt, remainingFiles: files, inlinedNames: [] };
    }
    const isTextLike =
      INLINEABLE_TEXT_EXT_RE.test(f.name) ||
      f.mimeType.startsWith("text/") ||
      f.mimeType === "application/json" ||
      f.mimeType === "application/xml";
    if (!isTextLike) {
      return { prompt, remainingFiles: files, inlinedNames: [] };
    }
    totalBytes += f.bytes;
    if (totalBytes > MAX_INLINE_TEXT_TOTAL_BYTES) {
      return { prompt, remainingFiles: files, inlinedNames: [] };
    }
  }
  const blocks: string[] = [];
  const inlinedNames: string[] = [];
  for (const f of files) {
    const buf = Buffer.from(f.base64, "base64");
    if (buf.includes(0)) {
      return { prompt, remainingFiles: files, inlinedNames: [] };
    }
    const text = buf.toString("utf8");
    inlinedNames.push(f.name);
    blocks.push(`--- ATTACHED FILE: ${f.name} ---\n${text}\n--- END FILE: ${f.name} ---`);
  }
  return {
    prompt: `${prompt}\n\n${blocks.join("\n\n")}`,
    remainingFiles: [],
    inlinedNames,
  };
}
const STALE_JOB_LEASE_TTL_MS = 15 * 60_000;
const TIMED_OUT_LEASE_TTL_MS = 60_000;
const DELETE_BATCH_SIZE = 25;

function requestedConversationId(raw?: string): string | null {
  return extractCanonicalConversationId(raw);
}

function authUserFromUrl(url: string): string | undefined {
  if (!url.startsWith("https://gemini.google.com/")) return undefined;
  return url.match(/^https:\/\/gemini\.google\.com\/u\/(\d+)\//)?.[1];
}

function sameAuthUser(a?: string, b?: string): boolean {
  const normA = a && a !== "0" ? a : "0";
  const normB = b && b !== "0" ? b : "0";
  return normA === normB;
}

const ORPHAN_CID_RE = /\s*\[MCP_ORPHAN_CID:([a-zA-Z0-9_-]+)\]/g;
const ORPHAN_AUTH_RE = /\s*\[MCP_ORPHAN_AUTH_USER:(\d+)\]/g;

function extractOrphanMarkers(rawMessage: string): {
  cleanMessage: string;
  orphanIds: string[];
  authUser?: string;
} {
  const orphanIds: string[] = [];
  let authUser: string | undefined;
  ORPHAN_CID_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ORPHAN_CID_RE.exec(rawMessage)) !== null) {
    const id = normalizeConversationId(match[1]);
    if (id && !orphanIds.includes(id)) orphanIds.push(id);
  }
  ORPHAN_AUTH_RE.lastIndex = 0;
  while ((match = ORPHAN_AUTH_RE.exec(rawMessage)) !== null) {
    authUser = match[1];
  }
  const cleanMessage = rawMessage
    .replace(ORPHAN_CID_RE, "")
    .replace(ORPHAN_AUTH_RE, "")
    .trim();
  return { cleanMessage, orphanIds, authUser };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
const FAST_CODE_MARKER_RE =
  /```([a-zA-Z0-9_+#.-]+)\?code_(?:reference|stdout)&code_event_index=\d+/g;
const FENCED_CODE_BLOCK_RE = /```([a-zA-Z0-9_+#.-]*)\n([\s\S]*?)```/g;

function cleanFastMarkdown(rawText: string): string {
  // Preserve cloud Python code execution blocks and stdout as clean standard fenced blocks.
  return stripGeminiCites(rawText.replace(FAST_CODE_MARKER_RE, "```$1")).trim();
}

function classifyFastFallbackReason(msg: string): string | null {
  if (msg.includes("FAST_PATH_SKIP:")) return "FAST_PATH_SKIP";
  if (msg.includes("FAST_MODEL_UNSUPPORTED:")) return "FAST_MODEL_UNSUPPORTED";
  if (msg.includes("FAST_UPLOAD_FALLBACK:")) return "FAST_UPLOAD_FALLBACK";
  if (msg.includes("FAST_PROTOCOL_MISMATCH:")) return "FAST_PROTOCOL_MISMATCH";
  if (msg.includes("FAST_TRANSPORT_UNAVAILABLE:")) return "FAST_TRANSPORT_UNAVAILABLE";
  if (msg.includes("CURSOR_STALE:")) return "CURSOR_STALE";
  if (/Unknown extension RPC method.*"fast_generate"/i.test(msg)) return "FAST_RPC_UNSUPPORTED";
  return null;
}

function extractCodeBlocksFromMarkdown(md: string): CodeBlock[] {
  const blocks: CodeBlock[] = [];
  FENCED_CODE_BLOCK_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FENCED_CODE_BLOCK_RE.exec(md)) !== null) {
    blocks.push({
      language: (match[1] || "").trim().toLowerCase(),
      code: match[2].replace(/\r\n/g, "\n").replace(/\n$/, ""),
    });
  }
  return blocks;
}

function isTerminalJobStatus(status: JobStatus): boolean {
  return (
    status === "completed" ||
    status === "stopped" ||
    status === "quota_limited" ||
    status === "failed"
  );
}

function isGatedSession(session: SessionSnapshot): boolean {
  return (
    session.status === "needs_login" ||
    session.status === "needs_human_verification" ||
    session.status === "disconnected"
  );
}

function resolveTurnIndex(
  probe: StreamProbe,
  prevUserCount: number,
  prevResponseCount: number,
  prevLastHtmlLength: number,
): number | null {
  if (probe.responseCount > prevResponseCount) {
    return probe.responseCount - 1;
  }
  if (
    probe.responseCount > 0 &&
    probe.userCount > prevUserCount &&
    probe.lastHtmlLength !== prevLastHtmlLength
  ) {
    return probe.responseCount - 1;
  }
  return null;
}

async function sleepForPoll(ms: number, signal: AbortSignal): Promise<void> {
  try {
    await delay(ms, undefined, { signal });
  } catch (err) {
    if (!signal.aborted) throw err;
  }
}

/**
 * Coordinates the single-tab TurnLease across synchronous (`wait: true`) and
 * asynchronous (`wait: false` / Deep Research) turns, runs Node-scheduled
 * quiescence detection (immune to Chrome background-tab timer throttling),
 * handles exclusive idempotent stops, and executes artifact saving once.
 */
export class JobManager {
  private readonly activeDomJobIds = new Set<string>();
  private readonly activeFastJobIds = new Set<string>();
  private readonly jobs = new Map<string, InternalJobState>();
  private readonly sessionKeyMutexes = new Map<string, AsyncMutex>();
  private idleCloseTimer: NodeJS.Timeout | null = null;
  private readonly slotCloseTimers = new Map<string, NodeJS.Timeout>();

  private readonly pendingAsks = new Set<ConversationReference>();
  private readonly draining = new AsyncMutex();
  private readonly maintenanceTimer: NodeJS.Timeout;
  private readonly disconnectMaintenance?: () => void;
  private maintenanceTail: Promise<void> = Promise.resolve();
  private maintenanceError?: string;
  private disposed = false;

  private readonly inFlightAuthSlotCounts = new Map<string, number>();
  private readonly authSlotCooldownUntil = new Map<string, number>();
  private readonly slotRouter: SlotCapabilityRouter;

  private markAuthSlotQuotaCooldown(slot: string | undefined): void {
    if (!slot) return;
    const pool = this.driver.config?.authUserPool;
    if (!pool || pool.length <= 1) return;
    this.authSlotCooldownUntil.set(slot, Date.now() + AUTH_SLOT_COOLDOWN_MS);
  }

  async getAccountCapabilities(opts?: {
    forceRefresh?: boolean;
    includeDiscovery?: boolean;
  }): Promise<SlotCapabilityPublicSummary[]> {
    return this.slotRouter.getAllSummaries(opts);
  }

  async selectBestUsageSlot(): Promise<string | undefined> {
    return this.slotRouter.selectBestDefaultSlot(2);
  }

  constructor(
    private readonly driver: GeminiDriver,
    private readonly sessionStore: SessionStore,
    private readonly cleanupQueue = new CleanupQueue(
      driver.config.cleanupQueuePath ?? path.join(path.dirname(sessionStore.filePath), "cleanup-queue.json"),
    ),
  ) {
    this.slotRouter = new SlotCapabilityRouter(
      driver,
      (slot) => this.inFlightAuthSlotCounts.get(slot) ?? 0,
      (slot) => this.authSlotCooldownUntil.get(slot) ?? 0,
    );
    const scheduleMaintenance = (reconnected = false) => {
      if (reconnected) {
        this.slotRouter.invalidateAll();
      }
      void this.runMaintenance(reconnected).catch((err) => {
        this.maintenanceError = errorMessage(err);
      });
    };
    this.maintenanceTimer = setInterval(scheduleMaintenance, 60_000);
    this.maintenanceTimer.unref();
    this.disconnectMaintenance = driver.onConnected?.(() => scheduleMaintenance(true));
    if (driver.isConnected?.()) scheduleMaintenance(true);
  }

  dispose(): void {
    this.disposed = true;
    clearInterval(this.maintenanceTimer);
    this.disconnectMaintenance?.();
    for (const job of this.jobs.values()) {
      if (job.autoDriverTimer) {
        clearInterval(job.autoDriverTimer);
        job.autoDriverTimer = undefined;
      }
      if (job.deadlineTimer) {
        clearTimeout(job.deadlineTimer);
        job.deadlineTimer = undefined;
      }
      if (job.disposable && job.remoteConversationId && !job.cleanup.remoteDeleted && !job.cleanupKey) {
        void this.queueJobDeletion(job, job.remoteConversationId, "shutdown_flush").catch(() => {});
      }
    }
    this.cancelIdleTabClose();
    for (const slot of this.slotCloseTimers.keys()) this.cancelIdleTabClose(slot);
  }

  private startBackgroundAutoDriver(job: InternalJobState): void {
    if (job.autoDriverTimer || this.disposed) return;
    let inTick = false;
    const stopDriver = () => {
      if (job.autoDriverTimer) {
        clearInterval(job.autoDriverTimer);
        job.autoDriverTimer = undefined;
      }
      if (job.deadlineTimer) {
        clearTimeout(job.deadlineTimer);
        job.deadlineTimer = undefined;
      }
    };
    const timer = setInterval(() => {
      if (
        this.disposed ||
        !this.activeDomJobIds.has(job.jobId) ||
        isTerminalJobStatus(job.status) ||
        job.status === "gated" ||
        job.status === "timed_out"
      ) {
        stopDriver();
        return;
      }
      if (inTick || job.activeWaiters > 0 || job.stopPromise) return;
      inTick = true;
      void this.pollJob(job.jobId, { action: "poll", waitMs: 0, internal: true })
        .catch(() => {})
        .finally(() => {
          inTick = false;
          if (
            this.disposed ||
            !this.activeDomJobIds.has(job.jobId) ||
            isTerminalJobStatus(job.status) ||
            job.status === "gated"
          ) {
            stopDriver();
          }
        });
    }, 3_000);
    timer.unref?.();
    job.autoDriverTimer = timer;
  }

  async getCleanupDiagnostics() {
    const [stats, sessions] = await Promise.all([
      this.cleanupQueue.getStats(),
      this.sessionStore.list().catch(() => []),
    ]);
    return {
      ...stats,
      managedSessionCount: sessions.length,
      sessionTtlMs: this.driver.config.sessionTtlMs ?? 86_400_000,
      ...(this.maintenanceError ? { lastMaintenanceError: this.maintenanceError } : {}),
    };
  }

  runMaintenance(reconnected = false): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const maintenance = this.maintenanceTail.then(async () => {
      if (this.disposed) return;
      await this.reclaimLeaseIfSettledOrStale();
      const ttl = this.driver.config.sessionTtlMs ?? 86_400_000;
      if (ttl > 0) {
        await this.sessionStore.sweepExpired(ttl, Date.now(), (record) => this.isProtected(record), async (records) => {
          for (const record of records) await this.queueSessionDeletion(record, "session_expired");
        });
      }
      await this.drainCleanupQueue(undefined, reconnected);
      this.maintenanceError = undefined;
    });
    this.maintenanceTail = maintenance.catch(() => {});
    return maintenance;
  }

  private isProtected(record: ConversationReference, ownJobId?: string): boolean {
    const matches = (reference: ConversationReference) => {
      if (record.sessionKey && record.sessionKey === reference.sessionKey) return true;
      const id = requestedConversationId(record.conversationId ?? undefined);
      return Boolean(id && id === requestedConversationId(reference.conversationId ?? undefined) &&
        (!record.authUser || !reference.authUser || record.authUser === reference.authUser));
    };
    for (const reference of this.pendingAsks) {
      if (matches(reference)) return true;
    }
    for (const jobId of [...this.activeDomJobIds, ...this.activeFastJobIds]) {
      if (jobId === ownJobId) continue;
      const job = this.jobs.get(jobId);
      if (job && matches({
        sessionKey: job.sessionKey,
        conversationId: job.remoteConversationId ?? job.targetConversationId ?? job.session.conversationId,
        authUser: job.authUser,
      })) return true;
    }
    return false;
  }

  private sessionAuthUser(record: ManagedSessionRecord): string | undefined {
    return record.authUser ?? authUserFromUrl(record.url) ?? this.driver.config.authUser;
  }

  private queueSessionDeletion(record: ManagedSessionRecord, reason: string): Promise<CleanupRecord> {
    return this.cleanupQueue.enqueue({
      conversationId: record.conversationId,
      authUser: this.sessionAuthUser(record),
      reason,
      ownerType: "session",
      ownerId: record.sessionKey,
    });
  }

  async bindUserSession(params: {
    sessionKey: string;
    conversationId: string;
    url: string;
    authUser?: string;
  }): Promise<ManagedSessionRecord> {
    const record = await this.sessionStore.upsert({
      sessionKey: params.sessionKey,
      conversationId: params.conversationId,
      url: params.url,
      title: null,
      lastModel: null,
      lastFeature: "default",
      authUser: params.authUser,
      origin: "user_bound",
    });
    // Purge any queued deletion for this newly user-bound conversation immediately
    const queued = await this.cleanupQueue.list().catch(() => []);
    const toPurge = queued
      .filter(
        (r) =>
          r.conversationId === params.conversationId &&
          sameAuthUser(params.authUser ?? this.driver.config.authUser, r.authUser),
      )
      .map((r) => r.key);
    if (toPurge.length > 0) {
      await this.cleanupQueue.markSucceeded(toPurge).catch(() => {});
    }
    return record;
  }

  async deleteManagedSession(sessionKey: string, { deleteRemote = true } = {}): Promise<SessionDeletion> {
    let skippedReason: SessionDeletion["skippedReason"];
    let key: string | undefined;
    const deleted = await this.sessionStore.delete(sessionKey, async (record, records) => {
      if (!deleteRemote) return;
      skippedReason = this.sessionDeletionSkip(record, records);
      if (!skippedReason) key = (await this.queueSessionDeletion(record, "session_deleted")).key;
    });
    return { deleted, ...(await this.sessionDeletionOutcome(key, skippedReason)) };
  }

  async clearManagedSessions({ deleteRemote = true } = {}) {
    const plans: Array<{ sessionKey: string; skippedReason?: SessionDeletion["skippedReason"]; key?: string }> = [];
    const cleared = await this.sessionStore.clear(async (records) => {
      for (const record of records) {
        const skippedReason = deleteRemote ? this.sessionDeletionSkip(record, records) : undefined;
        const key = deleteRemote && !skippedReason
          ? (await this.queueSessionDeletion(record, "sessions_cleared")).key
          : undefined;
        plans.push({ sessionKey: record.sessionKey, skippedReason, key });
      }
    });
    const keys = new Set(plans.flatMap(({ key }) => key ? [key] : []));
    const outcomes = keys.size > 0 ? await this.drainCleanupQueue(keys) : new Map();
    const sessions = plans.map(({ sessionKey, key, skippedReason }) => ({
      sessionKey,
      deleted: true,
      remoteDeleted: Boolean(key && outcomes.get(key)?.remoteDeleted),
      ...(key && !outcomes.get(key)?.remoteDeleted ? { queued: true } : {}),
      ...(skippedReason ? { skippedReason } : {}),
    }));
    return {
      cleared,
      deleted: cleared > 0,
      remoteDeleted: cleared > 0 && sessions.every((session) => session.remoteDeleted),
      ...(sessions.some((session) => session.queued) ? { queued: true } : {}),
      sessions,
    };
  }

  private sessionDeletionSkip(record: ManagedSessionRecord, records: ManagedSessionRecord[]): SessionDeletion["skippedReason"] {
    const id = requestedConversationId(record.conversationId);
    if (record.origin === "user_bound" || records.some((other) =>
      other.origin === "user_bound" &&
      sameAuthUser(this.sessionAuthUser(other), this.sessionAuthUser(record)) &&
      id === requestedConversationId(other.conversationId),
    )) return "user_bound";
    if (this.isProtected({ ...record, authUser: this.sessionAuthUser(record) })) return "active_job";
  }

  private async sessionDeletionOutcome(key?: string, skippedReason?: SessionDeletion["skippedReason"]) {
    if (!key) return { remoteDeleted: false, ...(skippedReason ? { skippedReason } : {}) };
    const outcome = (await this.drainCleanupQueue(new Set([key]))).get(key);
    return outcome?.remoteDeleted ? { remoteDeleted: true } : { remoteDeleted: false, queued: true };
  }

  private drainCleanupQueue(keys?: Set<string>, reconnected = false) {
    return this.draining.runExclusive(async () => {
      const outcomes = new Map<string, Omit<JobCleanup, "policy">>();
      const now = Date.now();
      const records = await this.cleanupQueue.list();
      const sessions = records.length > 0 ? await this.sessionStore.list() : [];
      const groups = new Map<string | undefined, CleanupRecord[]>();
      const purgedUserBoundKeys: string[] = [];
      for (const record of records) {
        if (keys && !keys.has(record.key)) continue;
        outcomes.set(record.key, {
          remoteDeleted: false,
          queued: !record.exhausted,
          error: record.lastError,
        });
        const matchingSession = sessions.find(
          (session) =>
            requestedConversationId(session.conversationId) === record.conversationId &&
            sameAuthUser(this.sessionAuthUser(session), record.authUser),
        );
        if (matchingSession) {
          if (matchingSession.origin === "user_bound") {
            purgedUserBoundKeys.push(record.key);
            outcomes.set(record.key, { remoteDeleted: false, queued: false });
          }
          continue;
        }
        if (record.exhausted || (record.nextAttemptAt > now &&
            !(reconnected && /EXTENSION_(?:DISCONNECTED|VERSION_UNSUPPORTED)/.test(record.lastError ?? "")))) continue;
        // Preserve explicit "0" authUser so multi-account defaults never route deletion to the wrong slot
        const groupAuth = record.authUser !== undefined && record.authUser !== "" ? record.authUser : undefined;
        let group = groups.get(groupAuth);
        if (!group) groups.set(groupAuth, group = []);
        group.push(record);
      }
      if (purgedUserBoundKeys.length > 0) {
        await this.cleanupQueue.markSucceeded(purgedUserBoundKeys);
      }
      for (const [authUser, group] of groups) {
        for (let offset = 0; offset < group.length; offset += DELETE_BATCH_SIZE) {
          // Re-check live session store immediately before each batch so a concurrent
          // gemini_sessions(action="bind") during an earlier batch can never be deleted.
          const freshSessions = await this.sessionStore.list().catch(() => sessions);
          const newlyBoundKeys: string[] = [];
          const batch = group.slice(offset, offset + DELETE_BATCH_SIZE).filter((record) => {
            const matched = freshSessions.find(
              (session) =>
                requestedConversationId(session.conversationId) === record.conversationId &&
                sameAuthUser(this.sessionAuthUser(session), record.authUser),
            );
            if (matched) {
              if (matched.origin === "user_bound") {
                newlyBoundKeys.push(record.key);
                outcomes.set(record.key, { remoteDeleted: false, queued: false });
              }
              return false;
            }
            return !this.isProtected(record, record.ownerType === "job" ? record.ownerId : undefined);
          });
          if (newlyBoundKeys.length > 0) {
            await this.cleanupQueue.markSucceeded(newlyBoundKeys).catch(() => {});
          }
          if (batch.length === 0) continue;
          const ids = batch.map((record) => record.conversationId);
          const succeeded: string[] = [];
          if (!this.driver.deleteConversations) {
            for (const record of batch) outcomes.set(record.key, {
              remoteDeleted: false, queued: true, error: "DELETE_UNSUPPORTED",
            });
            continue;
          }
          const result = await this.driver.deleteConversations(ids, { authUser }).catch((err) => ({
            deleted: [],
            failed: ids.map((id) => ({ id, error: errorMessage(err) })),
            unsupported: false,
          }));
          const deleted = new Set(result.deleted.map(normalizeConversationId));
          for (const record of batch) {
            if (deleted.has(record.conversationId)) {
              succeeded.push(record.key);
              outcomes.set(record.key, { remoteDeleted: true });
            } else {
              const error = result.failed.find(({ id }) => normalizeConversationId(id) === record.conversationId)?.error ??
                "Remote deletion was not confirmed.";
              const deferWithoutExhaustion =
                Boolean(result.unsupported) ||
                /EXTENSION_(?:DISCONNECTED|VERSION_UNSUPPORTED)/.test(error);
              await this.cleanupQueue.markFailed(
                record.key,
                error,
                now,
                deferWithoutExhaustion ? { countAttempt: false, retryAfterMs: 60_000 } : undefined,
              );
              outcomes.set(record.key, { remoteDeleted: false, queued: true, error });
            }
          }
          if (succeeded.length > 0) await this.cleanupQueue.markSucceeded(succeeded);
        }
      }
      for (const key of keys ?? []) {
        if (!outcomes.has(key)) outcomes.set(key, { remoteDeleted: true });
      }
      for (const job of this.jobs.values()) {
        const outcome = job.cleanupKey ? outcomes.get(job.cleanupKey) : undefined;
        if (!outcome) continue;
        job.cleanup = { policy: job.cleanup.policy, ...outcome };
        if (outcome.remoteDeleted) this.clearDeletedConversation(job);
      }
      return outcomes;
    }, 300_000);
  }

  private clearDeletedConversation(job: InternalJobState): void {
    const scrubbed = job.session.url
      .replace(/(\/app)(?:\/[^?#]+)?(?:[?#].*)?$/, "$1")
      .replace(/(\/(?:u\/\d+\/)?)gem\/[^?#]+(?:[?#].*)?$/, "$1app");
    const url = scrubbed || this.driver.config.appUrl;
    job.session = { ...job.session, conversationId: null, url };
  }

  private observeDomSession(job: InternalJobState, session: SessionSnapshot): void {
    job.session = session;
    if (!job.disposable || !job.submitted) return;
    const id = requestedConversationId(session.conversationId ?? undefined);
    if (id && id !== job.previousConversationId) {
      job.remoteConversationId = id;
      job.authUser = authUserFromUrl(session.url) ?? job.authUser;
    }
  }

  private async queueJobDeletion(job: InternalJobState, conversationId: string, reason: string) {
    return this.cleanupQueue.enqueue({
      conversationId,
      authUser: job.authUser ?? this.driver.config.authUser,
      reason,
      ownerType: "job",
      ownerId: job.jobId,
    });
  }

  private finalizeJobCleanup(job: InternalJobState): Promise<void> {
    if (!job.disposable || !job.remoteConversationId || job.cleanup.remoteDeleted) return Promise.resolve();
    const id = job.remoteConversationId;
    return job.cleanupPromise ??= (async () => {
      try {
        const record = await this.queueJobDeletion(job, id, job.fallbackReason ?? job.status);
        job.cleanupKey = record.key;
        job.cleanup = { policy: "auto_delete", remoteDeleted: false, queued: true };
        await this.drainCleanupQueue(new Set([record.key]));
      } catch (err) {
        job.cleanup.error = errorMessage(err);
        this.maintenanceError = job.cleanup.error;
        job.cleanupPromise = undefined;
      }
    })();
  }

  private async finishDomJob(job: InternalJobState): Promise<void> {
    await this.materializeArtifactsOnce(job);
    await this.finalizeJobCleanup(job);
    job.released = true;
    this.releaseLease(job.jobId);
  }

  private readonly sessionKeyWaiters = new Map<string, number>();
  private readonly activeSessionFastTails = new Map<string, Promise<void>>();

  private async runWithSessionKeyLock<T>(
    sessionKey: string | undefined,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (!sessionKey) return fn();
    let mutex = this.sessionKeyMutexes.get(sessionKey);
    if (!mutex) {
      mutex = new AsyncMutex();
      this.sessionKeyMutexes.set(sessionKey, mutex);
    }
    this.sessionKeyWaiters.set(sessionKey, (this.sessionKeyWaiters.get(sessionKey) ?? 0) + 1);
    try {
      return await mutex.runExclusive(fn);
    } finally {
      const remaining = (this.sessionKeyWaiters.get(sessionKey) ?? 1) - 1;
      if (remaining <= 0) {
        this.sessionKeyWaiters.delete(sessionKey);
        if (this.sessionKeyMutexes.get(sessionKey) === mutex) {
          this.sessionKeyMutexes.delete(sessionKey);
        }
      } else {
        this.sessionKeyWaiters.set(sessionKey, remaining);
      }
    }
  }

  private maxDomJobs(): number {
    return this.driver.supportsTabSlots?.() ? MAX_CONCURRENT_DOM_JOBS : 1;
  }

  private runInJobSlot<T>(slot: string | undefined, fn: () => Promise<T>): Promise<T> {
    if (slot && this.driver.supportsTabSlots?.() && typeof this.driver.runInTabSlot === "function") {
      return this.driver.runInTabSlot(slot, fn);
    }
    return fn();
  }

  private cancelIdleTabClose(slot?: string): void {
    if (slot) {
      const existing = this.slotCloseTimers.get(slot);
      if (existing) {
        clearTimeout(existing);
        this.slotCloseTimers.delete(slot);
      }
      return;
    }
    if (this.idleCloseTimer) {
      clearTimeout(this.idleCloseTimer);
      this.idleCloseTimer = null;
    }
  }

  private scheduleIdleTabClose(delayMs: number, slot?: string): void {
    if (slot && typeof this.driver.closeTabSlot === "function") {
      this.cancelIdleTabClose(slot);
      const timer = setTimeout(() => {
        this.slotCloseTimers.delete(slot);
        if (this.activeDomJobIds.has(slot)) return;
        void this.driver.closeTabSlot?.(slot).catch(() => {});
      }, delayMs);
      timer.unref?.();
      this.slotCloseTimers.set(slot, timer);
      return;
    }
    if (typeof this.driver.closeManagedTab !== "function") return;
    this.cancelIdleTabClose();
    this.idleCloseTimer = setTimeout(() => {
      this.idleCloseTimer = null;
      if (this.activeDomJobIds.size > 0) return;
      void this.driver.closeManagedTab?.().catch(() => {});
    }, delayMs);
    this.idleCloseTimer.unref?.();
  }

  getActiveJobId(): string | null {
    let last: string | null = null;
    for (const id of this.activeDomJobIds) last = id;
    return last;
  }

  getActiveDomJobIds(): string[] {
    return Array.from(this.activeDomJobIds);
  }

  getActiveFastJobIds(): string[] {
    return Array.from(this.activeFastJobIds);
  }

  getJobSummaries(): { activeJobs: JobSummaryEntry[]; recentJobs: JobSummaryEntry[] } {
    const now = Date.now();
    const toSummary = (job: InternalJobState): JobSummaryEntry => {
      const snap = this.formatSnapshot(job, 200);
      return {
        jobId: job.jobId,
        status: job.status,
        phase: snap.phase,
        ...(job.progressStage ? { stage: job.progressStage } : {}),
        transport: job.transport,
        model: job.session.currentModel ?? job.requestedModel ?? null,
        feature: job.feature,
        elapsedMs: snap.durationMs,
        updatedAgoMs: Math.max(0, now - job.updatedAt),
        ...(typeof job.progressTextChars === "number" ? { textChars: job.progressTextChars } : {}),
        ...(typeof job.progressThoughtChars === "number"
          ? { thoughtChars: job.progressThoughtChars }
          : {}),
        ...(job.saveToFile ? { saveToFile: job.saveToFile } : {}),
        ...(job.savedFile ? { savedFile: job.savedFile } : {}),
        conversationId: job.session.conversationId,
        ...(job.error ? { error: job.error } : {}),
      };
    };

    const activeJobs: JobSummaryEntry[] = [];
    const recentTerminal: Array<{ updatedAt: number; entry: JobSummaryEntry }> = [];
    for (const job of this.jobs.values()) {
      if (this.activeFastJobIds.has(job.jobId) || this.activeDomJobIds.has(job.jobId)) {
        activeJobs.push(toSummary(job));
      } else if (now - job.updatedAt <= RECENT_JOB_WINDOW_MS) {
        recentTerminal.push({ updatedAt: job.updatedAt, entry: toSummary(job) });
      }
    }
    recentTerminal.sort((a, b) => b.updatedAt - a.updatedAt);
    return {
      activeJobs,
      recentJobs: recentTerminal.slice(0, 5).map((r) => r.entry),
    };
  }

  hasActiveLease(): boolean {
    return this.activeDomJobIds.size > 0;
  }

  private async reclaimLeaseIfSettledOrStale(): Promise<void> {
    const candidates = Array.from(this.activeDomJobIds).filter((id) => !id.startsWith("op_"));
    for (const busyId of candidates) {
      const current = this.jobs.get(busyId);
      if (!current || current.activeWaiters > 0 || current.stopPromise || !current.submitted) {
        continue;
      }
      const now = Date.now();
      if (isTerminalJobStatus(current.status)) {
        await this.finishDomJob(current);
        continue;
      }
      if (current.status === "timed_out" || current.status === "gated") {
        const snap = await this.runInJobSlot(current.tabSlot, () =>
          this.driver.inspectSession({ ensureOpen: false }),
        ).catch(() => null);
        if (snap) this.observeDomSession(current, snap);
        if (!snap || snap.status !== "generating" || now - current.updatedAt >= TIMED_OUT_LEASE_TTL_MS) {
          if (current.disposable && snap?.status === "generating") {
            await this.runInJobSlot(current.tabSlot, () => this.driver.stopGeneration()).catch(() => {});
          }
          await this.finishDomJob(current);
        }
        continue;
      }
      if (now - current.lastClientActivityAt >= STALE_JOB_LEASE_TTL_MS) {
        const snap = await this.runInJobSlot(current.tabSlot, () =>
          this.driver.inspectSession({ ensureOpen: false }),
        ).catch(() => null);
        if (snap) this.observeDomSession(current, snap);
        if (current.disposable) {
          await this.runInJobSlot(current.tabSlot, () => this.driver.stopGeneration()).catch(() => {});
        }
        current.status = "failed";
        current.error = "Job lease expired after 15 minutes of inactivity.";
        current.updatedAt = now;
        await this.finishDomJob(current);
        continue;
      }
      await this.pollJob(busyId, { action: "poll", waitMs: 0, internal: true }).catch(() => null);
      if (
        this.activeDomJobIds.has(busyId) &&
        current.status === "running" &&
        current.session.status === "ready"
      ) {
        const settleWaitMs = Math.min(this.driver.config.quiescenceMs + 300, 2_000);
        await this.pollJob(busyId, { action: "poll", waitMs: settleWaitMs, internal: true }).catch(() => null);
      }
      const afterStatus = this.jobs.get(busyId)?.status;
      if (this.activeDomJobIds.has(busyId) && afterStatus) {
        if (isTerminalJobStatus(afterStatus) || afterStatus === "gated") {
          await this.finishDomJob(current);
        }
      }
    }
  }

  private async waitForShortActiveLease(maxWaitMs = 15_000, requireZero = false): Promise<void> {
    const deadline = Date.now() + maxWaitMs;
    const cap = requireZero ? 1 : this.maxDomJobs();
    while (this.activeDomJobIds.size >= cap && Date.now() < deadline) {
      await this.reclaimLeaseIfSettledOrStale();
      if (this.activeDomJobIds.size < cap) return;
      let anyShort = false;
      for (const busyId of this.activeDomJobIds) {
        if (busyId.startsWith("op_")) {
          anyShort = true;
          break;
        }
        const current = this.jobs.get(busyId);
        if (
          current &&
          current.feature !== "deep_research" &&
          current.status !== "awaiting_research_plan" &&
          (!current.submitted || current.activeWaiters > 0)
        ) {
          anyShort = true;
          break;
        }
      }
      if (!anyShort) return;
      await delay(250);
    }
  }

  /**
   * Atomically claims the default managed-tab lease for short mutating tools
   * (`gemini_new_chat`, `gemini_open_conversation`, `gemini_select_model`) so
   * they can never interleave with a concurrent `gemini_ask` on the default tab.
   */
  async withExclusiveLease<T>(
    label: string,
    fn: () => Promise<T>,
  ): Promise<{ acquired: true; value: T } | { acquired: false; activeJobId: string }> {
    const hasDefaultConflict = () => {
      for (const id of this.activeDomJobIds) {
        if (id.startsWith("op_")) return id;
        const job = this.jobs.get(id);
        if (!job?.tabSlot) return id;
      }
      return null;
    };
    if (hasDefaultConflict()) {
      await this.waitForShortActiveLease(12_000, true);
    }
    const conflictId = hasDefaultConflict();
    if (conflictId) {
      return { acquired: false, activeJobId: conflictId };
    }
    const leaseId = `op_${label}_${crypto.randomBytes(4).toString("hex")}`;
    this.cancelIdleTabClose();
    this.activeDomJobIds.add(leaseId);
    try {
      const value = await fn();
      return { acquired: true, value };
    } finally {
      this.releaseLease(leaseId);
    }
  }

  private pruneTerminalJobs(): void {
    const evictable: InternalJobState[] = [];
    for (const job of this.jobs.values()) {
      if (
        !this.activeDomJobIds.has(job.jobId) &&
        !this.activeFastJobIds.has(job.jobId) &&
        job.activeWaiters === 0
      ) {
        evictable.push(job);
      }
    }
    if (evictable.length <= MAX_RETAINED_TERMINAL_JOBS) return;
    evictable.sort((a, b) => a.updatedAt - b.updatedAt);
    const excess = evictable.length - MAX_RETAINED_TERMINAL_JOBS;
    for (let i = 0; i < excess; i++) {
      this.jobs.delete(evictable[i].jobId);
    }
  }

  private releaseLease(jobId: string): void {
    const wasActive = this.activeDomJobIds.delete(jobId);
    const released = this.jobs.get(jobId);
    if (released?.autoDriverTimer) {
      clearInterval(released.autoDriverTimer);
      released.autoDriverTimer = undefined;
    }
    this.pruneTerminalJobs();
    if (wasActive) {
      const isGated =
        released?.status === "gated" ||
        released?.session.status === "needs_login" ||
        released?.session.status === "needs_human_verification";
      if (isGated) {
        if (released?.tabSlot) {
          this.driver.releaseTabSlotMutex?.(released.tabSlot);
        }
      } else {
        const isReusableSession =
          jobId.startsWith("op_") || Boolean(released?.sessionKey);
        if (released?.tabSlot) {
          this.scheduleIdleTabClose(isReusableSession ? 15_000 : 1_500, released.tabSlot);
        } else if (this.activeDomJobIds.size === 0) {
          this.scheduleIdleTabClose(isReusableSession ? 15_000 : 1_500);
        }
      }
    }
  }

  private formatSnapshot(job: InternalJobState, maxCharsOverride?: number): JobSnapshot {
    const maxChars = maxCharsOverride ?? job.maxResponseChars;
    const durationFrozen =
      isTerminalJobStatus(job.status) || job.status === "timed_out" || job.status === "gated";
    const durationMs = Math.max(
      0,
      (durationFrozen ? job.updatedAt : Math.max(job.updatedAt, Date.now())) - job.startedAt,
    );
    let responseObj: JobSnapshot["response"];

    if (job.extracted || job.uiBanner || isTerminalJobStatus(job.status) || job.status === "timed_out") {
      const ext = job.extracted ?? {
        markdown: "",
        plainText: "",
        codeBlocks: [],
        sources: [],
        images: [],
      };
      const truncated = truncateMarkdown(ext.markdown, maxChars);
      const inlineImages =
        job.includeImagesInline && ext.images.length > 0
          ? ext.images
              .filter((img) => Boolean(img.base64))
              .map((img) => ({
                mimeType: img.mimeType || "image/png",
                base64: img.base64!,
              }))
          : undefined;

      responseObj = {
        markdown: truncated.text,
        truncated: truncated.truncated,
        totalChars: truncated.totalChars,
        ...(ext.thoughts ? { thoughts: ext.thoughts } : {}),
        codeBlocks: ext.codeBlocks,
        ...(job.includeSources && ext.sources.length > 0 ? { sources: ext.sources } : {}),
        ...(ext.canvas ? { canvas: ext.canvas } : {}),
        ...(job.savedFile ? { savedFile: job.savedFile } : {}),
        ...(job.savedFileError ? { savedFileError: job.savedFileError } : {}),
        ...(job.savedImages ? { savedImages: job.savedImages } : {}),
        ...(job.failedImages && job.failedImages.length > 0
          ? { failedImages: job.failedImages }
          : {}),
        ...(inlineImages && inlineImages.length > 0 ? { inlineImages } : {}),
        ...(job.uiBanner ? { uiBanner: job.uiBanner } : {}),
        stoppedEarly: job.status === "stopped",
        timedOut: job.status === "timed_out",
        ...(job.partial ? { partial: true } : {}),
      };
    }

    const phase: JobSnapshot["phase"] =
      job.status === "running"
        ? job.drCloudDetached
          ? "cloud_researching"
          : job.feature === "deep_research" && !job.drPlanConfirmed
            ? "kickoff"
            : "generating"
        : job.status;
    const recommendedPollSec =
      job.status === "running"
        ? phase === "cloud_researching"
          ? 60
          : phase === "kickoff"
            ? 15
            : job.progressStage === "thinking" || job.progressStage === "requesting"
              ? 15
              : 5
        : 0;

    return {
      jobId: job.jobId,
      status: job.status,
      phase,
      recommendedPollSec,
      transport: job.transport,
      ...(job.fallbackReason ? { fallbackReason: job.fallbackReason } : {}),
      ...(job.requestedModel ? { requestedModel: job.requestedModel } : {}),
      ...(job.modelDowngraded ? { modelDowngraded: true } : {}),
      feature: job.feature,
      isolation: job.isolation,
      temporaryActive: job.temporaryActive,
      ...(job.sessionKey ? { sessionKey: job.sessionKey } : {}),
      conversationId: job.session.conversationId,
      turnIndex: job.turnIndex,
      startedAt: job.startedAt,
      updatedAt: job.updatedAt,
      durationMs,
      ...(job.progressStage
        ? {
            progress: {
              stage: job.progressStage,
              ...(typeof job.progressTextChars === "number"
                ? { textChars: job.progressTextChars }
                : {}),
              ...(typeof job.progressThoughtChars === "number"
                ? { thoughtChars: job.progressThoughtChars }
                : {}),
              elapsedMs: durationMs,
            },
          }
        : {}),
      ...(job.suspiciousShortReply ? { suspiciousShortReply: true } : {}),
      session: job.session,
      ...(responseObj ? { response: responseObj } : {}),
      cleanup: job.cleanup,
      ...(job.error ? { error: job.error } : {}),
    };
  }

  private async materializeArtifactsOnce(job: InternalJobState): Promise<void> {
    if (job.artifactsPromise) return job.artifactsPromise;
    if (!job.extracted) return;
    const extracted = job.extracted;
    job.artifactsPromise = this.materializeArtifacts(job, extracted);
    return job.artifactsPromise;
  }

  private async materializeArtifacts(job: InternalJobState, extracted: ExtractedResponse): Promise<void> {

    if (job.saveToFile) {
      try {
        const fullReport = renderFullReportMarkdown({
          markdown: extracted.markdown,
          thoughts: extracted.thoughts,
          canvas: extracted.canvas,
          sources: job.includeSources ? extracted.sources : undefined,
          model: job.session.currentModel,
          conversationUrl: job.disposable ? undefined : job.session.url,
        });
        const saved = await saveReportToFile(job.saveToFile, fullReport, {
          outputRoot: this.driver.config.outputRoot,
          overwrite: job.overwriteSaveFile,
        });
        job.savedFile = { path: saved.savedPath, bytes: saved.bytes };
      } catch (err) {
        job.savedFileError = err instanceof Error ? err.message : String(err);
      }
    }

    if (job.downloadImagesDir && extracted.images.length > 0) {
      try {
        const imgResult = await saveGeneratedImages(
          extracted.images,
          job.downloadImagesDir,
          job.jobId,
          { outputRoot: this.driver.config.outputRoot },
        );
        job.savedImages = imgResult.saved;
        job.failedImages = imgResult.failed;
      } catch (err) {
        job.failedImages = [
          {
            url: job.downloadImagesDir,
            reason: err instanceof Error ? err.message : String(err),
          },
        ];
      }
    }
    if (!job.includeImagesInline) extracted.images = [];
  }

  private async syncSessionStore(job: InternalJobState, terminal = false): Promise<void> {
    if (!job.sessionKey || job.isolation === "temporary") return;
    const convId = job.session.conversationId;
    if (!convId) return;
    const { conversationId, title, currentModel } = job.session;
    const previous = job.syncedSession;
    if (!terminal && previous?.conversationId === conversationId &&
        previous.title === title && previous.currentModel === currentModel) return;
    await this.sessionStore.upsert({
      sessionKey: job.sessionKey,
      conversationId: convId,
      url: job.session.url,
      title: job.session.title,
      lastModel: job.session.currentModel,
      lastFeature: job.feature,
      authUser: job.authUser,
      origin: "mcp",
      // Invalidate any stale fast_rpc cursor after a DOM turn advances the conversation
      rpcCursor: null,
      touch: terminal,
    });
    job.syncedSession = { conversationId, title, currentModel };
  }

  private async tryFastGenerateAsk(
    opts: AskOptions,
    ctx: {
      isolation: IsolationMode;
      cleanupPolicy: CleanupPolicy;
      disposable: boolean;
      preparedFiles: Awaited<ReturnType<typeof prepareUploadFiles>>;
      existingSession: Awaited<ReturnType<SessionStore["get"]>>;
      deadline: number;
    },
  ): Promise<
    | {
        handled: true;
        result: {
          ok: boolean;
          handedOffToAsync?: boolean;
          note?: string;
          job?: JobSnapshot;
          session?: SessionSnapshot;
        };
      }
    | { handled: false; fallbackReason: string }
  > {
    if (typeof this.driver.fastGenerate !== "function") {
      return { handled: false, fallbackReason: "FAST_RPC_UNSUPPORTED" };
    }
    const startedAt = Date.now();
    const feature: GeminiFeature = opts.feature ?? "default";
    const jobId = `fast_${crypto.randomBytes(6).toString("hex")}`;
    const temporary =
      feature === "deep_research" || feature === "canvas" ? false : ctx.isolation === "temporary";
    const deferTemporaryDelete =
      ctx.disposable && typeof this.driver.deleteConversations === "function";
    const sessionRecord = ctx.existingSession;

    const slotDecision = await this.slotRouter.resolveSlotForAsk({
      explicitAuthUser: opts.authUser,
      sessionAuthUser: sessionRecord?.authUser,
      model: opts.model,
      feature,
    });
    if (slotDecision.blockedReason) {
      const blockedSession: SessionSnapshot = {
        status: "quota_limited",
        url: sessionRecord?.url ?? this.driver.config.appUrl,
        conversationId: sessionRecord?.conversationId ?? null,
        title: sessionRecord?.title ?? null,
        currentModel: opts.model ?? sessionRecord?.lastModel ?? null,
        temporaryActive: temporary,
        connectionMode: this.driver.connectionMode,
        actionRequired: slotDecision.blockedReason,
      };
      return {
        handled: true,
        result: {
          ok: false,
          job: {
            jobId,
            status: "quota_limited",
            phase: "quota_limited",
            transport: "fast_rpc",
            requestedModel: opts.model ?? null,
            feature,
            isolation: ctx.isolation,
            temporaryActive: temporary,
            ...(opts.sessionKey ? { sessionKey: opts.sessionKey } : {}),
            conversationId: sessionRecord?.conversationId ?? null,
            turnIndex: null,
            startedAt,
            updatedAt: startedAt,
            durationMs: 0,
            session: blockedSession,
            cleanup: { policy: ctx.cleanupPolicy, remoteDeleted: false },
            error: slotDecision.blockedReason,
          },
          session: blockedSession,
        },
      };
    }

    const effectiveAuthUser = slotDecision.authUser;

    const job: InternalJobState = {
      jobId,
      status: "running",
      transport: "fast_rpc",
      cleanup: { policy: ctx.cleanupPolicy, remoteDeleted: false },
      disposable: ctx.disposable,
      targetConversationId: sessionRecord?.conversationId ?? null,
      lastClientActivityAt: startedAt,
      feature,
      isolation: ctx.isolation,
      temporaryActive: temporary,
      sessionKey: opts.sessionKey,
      authUser: effectiveAuthUser,
      prevUserCount: 0,
      prevResponseCount: 0,
      prevLastResponseHtmlLength: 0,
      turnIndex: 0,
      startedAt,
      submittedAt: startedAt,
      updatedAt: startedAt,
      includeThoughts: Boolean(opts.includeThoughts),
      includeSources: Boolean(opts.includeSources),
      hasFiles: ctx.preparedFiles.length > 0,
      researchPlanAction: opts.researchPlanAction ?? "auto_confirm",
      saveToFile: opts.saveToFile,
      overwriteSaveFile: Boolean(opts.overwriteSaveFile),
      downloadImagesDir: opts.downloadImagesDir,
      includeImagesInline: Boolean(opts.includeImagesInline),
      maxResponseChars: resolveDefaultMaxResponseChars(opts),
      session: {
        status: "generating",
        url: sessionRecord?.url ?? this.driver.config.appUrl,
        conversationId: sessionRecord?.conversationId ?? null,
        title: sessionRecord?.title ?? null,
        currentModel: opts.model ?? sessionRecord?.lastModel ?? null,
        temporaryActive: temporary,
        connectionMode: this.driver.connectionMode,
      },
      stopController: new AbortController(),
      stopPromise: null,
      pollTail: Promise.resolve(),
      submitted: true,
      activeWaiters: 0,
      consecutiveErrors: 0,
      lastObservedHash: "",
      lastObservedLength: 0,
      stableSince: null,
      startedStreaming: true,
      lastBanner: null,
      bannerSince: null,
    };

    const enqueueAndDrainOrphans = async (
      orphanIds: string[],
      reason: string,
      authUserOverride?: string,
    ): Promise<Map<string, Omit<JobCleanup, "policy">>> => {
      if (!ctx.disposable || orphanIds.length === 0) return new Map();
      const keys = new Set<string>();
      for (const rawId of orphanIds) {
        const clean = normalizeConversationId(rawId);
        if (!clean) continue;
        const record = await this.cleanupQueue
          .enqueue({
            conversationId: clean,
            authUser: authUserOverride ?? job.authUser ?? this.driver.config.authUser,
            reason,
            ownerType: "job",
            ownerId: job.jobId,
          })
          .catch(() => null);
        if (record) keys.add(record.key);
      }
      if (keys.size > 0) {
        return this.drainCleanupQueue(keys).catch(() => new Map());
      }
      return new Map();
    };

    const prevSessionFastTail = opts.sessionKey
      ? this.activeSessionFastTails.get(opts.sessionKey)
      : undefined;

    const runFast = async (): Promise<
      | {
          handled: true;
          result: {
            ok: boolean;
            handedOffToAsync?: boolean;
            note?: string;
            job?: JobSnapshot;
            session?: SessionSnapshot;
          };
        }
      | { handled: false; fallbackReason: string }
    > => {
      this.jobs.set(jobId, job);
      this.activeFastJobIds.add(jobId);
      const trackedAuthSlot = effectiveAuthUser;
      if (trackedAuthSlot) {
        this.inFlightAuthSlotCounts.set(
          trackedAuthSlot,
          (this.inFlightAuthSlotCounts.get(trackedAuthSlot) ?? 0) + 1,
        );
      }
      let followUpNow = false;
      let isNewSessionTurn1 = Boolean(opts.sessionKey && !sessionRecord);
      let watchdogFired = false;
      const handleProgress = (p: RpcProgressEvent) => {
        if (p.cid) {
          const earlyCid = normalizeConversationId(p.cid);
          if (earlyCid && !followUpNow && (ctx.disposable || isNewSessionTurn1)) {
            job.remoteConversationId = earlyCid;
          }
        }
        if (isTerminalJobStatus(job.status)) return;
        job.updatedAt = Date.now();
        if (p.stage) job.progressStage = p.stage;
        if (typeof p.textChars === "number") job.progressTextChars = p.textChars;
        if (typeof p.thoughtChars === "number") job.progressThoughtChars = p.thoughtChars;
        opts.onProgress?.(p);
      };
      const hardWatchdogMs = Math.max(8_000, ctx.deadline - Date.now() + 8_000);
      job.deadlineTimer = setTimeout(() => {
        if (isTerminalJobStatus(job.status)) return;
        watchdogFired = true;
        job.status = "timed_out";
        job.error = `FAST_TIMEOUT: Job exceeded deadline (${Math.max(0, Date.now() - job.startedAt)}ms) without extension settlement.`;
        job.updatedAt = Date.now();
        this.activeFastJobIds.delete(jobId);
        void this.driver.cancelFastGenerate?.(jobId).catch(() => {});
        if (ctx.disposable && job.remoteConversationId) {
          void this.finalizeJobCleanup(job).catch(() => {});
        }
      }, hardWatchdogMs);
      job.deadlineTimer.unref?.();
      try {
        // Keep per-sessionKey serialization through full fast-job settlement & cursor persistence
        // even when earlier asks returned early via wait=false or 135s soft handoff.
        if (prevSessionFastTail) {
          await prevSessionFastTail.catch(() => {});
        }
        if (watchdogFired || job.stopController.signal.aborted || job.status === "stopped") {
          if (!watchdogFired) {
            job.status = "stopped";
            job.updatedAt = Date.now();
          }
          return { handled: true, result: { ok: false, job: this.formatSnapshot(job) } };
        }
        const freshSession = opts.sessionKey ? await this.sessionStore.get(opts.sessionKey) : sessionRecord;
        const activeSession = freshSession ?? sessionRecord;
        const resolvedAuthUser = opts.authUser ?? activeSession?.authUser ?? effectiveAuthUser;
        if (resolvedAuthUser !== undefined) {
          job.authUser = resolvedAuthUser;
        }
        isNewSessionTurn1 = Boolean(opts.sessionKey && !activeSession);
        followUpNow = Boolean(
          !temporary && activeSession?.conversationId && activeSession?.rpcCursor,
        );
        const fastInput =
          feature === "default" && ctx.preparedFiles.length > 0
            ? maybeInlineSmallTextFilesForFast(opts.prompt, ctx.preparedFiles)
            : { prompt: opts.prompt, remainingFiles: ctx.preparedFiles, inlinedNames: [] };
        const runFastGenerateOnce = (targetAuthUser?: string) =>
          this.driver.fastGenerate!({
            jobId,
            prompt: fastInput.prompt,
            ...(feature !== "default" ? { feature } : {}),
            ...(feature === "deep_research" ? { researchPlanAction: opts.researchPlanAction ?? "auto_confirm" } : {}),
            model: opts.model,
            ...(opts.gemId ? { gemId: opts.gemId } : {}),
            ...(opts.notebookIds && opts.notebookIds.length > 0 ? { notebookIds: opts.notebookIds } : {}),
            temporary,
            ...(deferTemporaryDelete ? { deferTemporaryDelete: true } : {}),
            fetchImages: Boolean(opts.downloadImagesDir || opts.includeImagesInline || feature === "create_image"),
            files: fastInput.remainingFiles.length > 0 ? [...fastInput.remainingFiles] : undefined,
            ...(followUpNow && activeSession?.rpcCursor
              ? {
                  conversationId: activeSession.conversationId,
                  responseId: activeSession.rpcCursor.rid,
                  choiceId: activeSession.rpcCursor.rcid,
                }
              : {}),
            authUser: targetAuthUser,
            timeoutMs: Math.max(5_000, ctx.deadline - Date.now()),
            onProgress: handleProgress,
          });

        let res = await runFastGenerateOnce(resolvedAuthUser);

        // Reactive downgrade shield: if Gemini silently downgraded an advanced model request,
        // mark the slot degraded immediately and retry once on a healthy eligible slot when unpinned.
        if (res.modelDowngraded) {
          const usedSlot = res.authUser ?? resolvedAuthUser ?? this.driver.config.authUser;
          this.slotRouter.recordModelDowngrade(usedSlot, opts.model ?? res.requestedModel, res.reportedModel);
          if (
            usedSlot &&
            !opts.authUser &&
            !opts.sessionKey &&
            !opts.conversationId &&
            !watchdogFired &&
            !job.stopController.signal.aborted
          ) {
            const altDecision = await this.slotRouter.resolveSlotForAsk({
              model: opts.model,
              feature,
              excludeSlots: [usedSlot],
            });
            if (altDecision.authUser && altDecision.authUser !== usedSlot) {
              const downgradedCid = normalizeConversationId(res.remoteConversationId ?? res.conversationId ?? "");
              if (downgradedCid) {
                await enqueueAndDrainOrphans([downgradedCid], "model_downgraded_reroute", usedSlot);
              }
              if (res.orphanConversationIds && res.orphanConversationIds.length > 0) {
                await enqueueAndDrainOrphans(res.orphanConversationIds, "fast_retry_orphan", usedSlot);
              }
              job.authUser = altDecision.authUser;
              res = await runFastGenerateOnce(altDecision.authUser);
              if (res.modelDowngraded) {
                this.slotRouter.recordModelDowngrade(
                  res.authUser ?? altDecision.authUser,
                  opts.model ?? res.requestedModel,
                  res.reportedModel,
                );
              }
            }
          }
        }

        if (res.authUser !== undefined) {
          job.authUser = res.authUser;
        }
        const remoteCid =
          normalizeConversationId(res.remoteConversationId ?? res.conversationId ?? "") ?? undefined;
        if ((ctx.disposable || isNewSessionTurn1) && remoteCid) {
          job.remoteConversationId = remoteCid;
        }
        if (res.orphanConversationIds && res.orphanConversationIds.length > 0) {
          await enqueueAndDrainOrphans(res.orphanConversationIds, "fast_retry_orphan");
        }

        const cleanupAbandonedTurn1 = async (reason: string) => {
          if (!job.remoteConversationId) return;
          if (ctx.disposable) {
            await this.finalizeJobCleanup(job);
            return;
          }
          if (isNewSessionTurn1 && !job.cleanup.remoteDeleted) {
            const rec = await this.cleanupQueue
              .enqueue({
                conversationId: job.remoteConversationId,
                authUser: job.authUser ?? this.driver.config.authUser,
                reason,
                ownerType: "job",
                ownerId: job.jobId,
              })
              .catch(() => null);
            if (rec) {
              const out = (await this.drainCleanupQueue(new Set([rec.key])).catch(() => new Map())).get(rec.key);
              if (out) job.cleanup = { policy: job.cleanup.policy, ...out };
            }
          }
        };

        if (watchdogFired) {
          await cleanupAbandonedTurn1("session_turn1_watchdog");
          return { handled: true, result: { ok: false, job: this.formatSnapshot(job) } };
        }

        if (job.stopController.signal.aborted || (job.status as JobStatus) === "stopped") {
          job.status = "stopped";
          job.updatedAt = Date.now();
          await cleanupAbandonedTurn1("session_turn1_stopped");
          return { handled: true, result: { ok: false, job: this.formatSnapshot(job) } };
        }
        const markdown = cleanFastMarkdown(res.text);
        const thoughts =
          opts.includeThoughts && res.thoughts ? stripGeminiCites(res.thoughts).trim() : undefined;
        const codeBlocks = extractCodeBlocksFromMarkdown(markdown);
        const canvas = res.canvas
          ? {
              ...res.canvas,
              content: cleanFastMarkdown(res.canvas.content),
            }
          : undefined;
        const extractedImages = res.images ?? [];

        // Zero-tab Deep Research pause checkpoint (researchPlanAction="pause")
        if (res.awaitingResearchPlan && remoteCid && res.responseId && res.choiceId) {
          job.requestedModel = res.requestedModel ?? (opts.model ?? null);
          job.modelDowngraded = Boolean(res.modelDowngraded);
          job.extracted = {
            markdown,
            plainText: markdown,
            ...(thoughts ? { thoughts } : {}),
            codeBlocks,
            sources: [],
            images: [],
          };
          job.fastResearchPlanCursor = {
            conversationId: remoteCid,
            responseId: res.responseId,
            choiceId: res.choiceId,
            confirmQuery: res.confirmQuery || res.researchPlan?.confirmQuery || "Start research",
            model: opts.model,
            gemId: opts.gemId,
            authUser: res.authUser ?? opts.authUser ?? activeSession?.authUser,
            deadline: ctx.deadline,
            onProgress: opts.onProgress,
          };
          job.temporaryActive = false;
          job.session = {
            status: "awaiting_research_plan",
            url: res.url,
            conversationId: remoteCid,
            title: res.researchPlan?.title || sessionRecord?.title || null,
            currentModel: res.reportedModel,
            temporaryActive: false,
            connectionMode: this.driver.connectionMode,
            actionRequired:
              "Gemini Deep Research proposed a research plan. Call gemini_poll with action='confirm_research_plan' to start.",
          };
          job.status = "awaiting_research_plan";
          job.updatedAt = Date.now();
          return {
            handled: true,
            result: { ok: true, job: this.formatSnapshot(job), session: job.session },
          };
        }

        if (
          !res.partial &&
          (opts.downloadImagesDir || opts.includeImagesInline || feature === "create_image") &&
          extractedImages.length === 0 &&
          opts.wait !== false
        ) {
          job.fallbackReason = "FAST_NO_IMAGES_FALLBACK";
          await this.finalizeJobCleanup(job);
          this.jobs.delete(jobId);
          return { handled: false, fallbackReason: "FAST_NO_IMAGES_FALLBACK" };
        }
        job.requestedModel = res.requestedModel ?? (opts.model ?? null);
        job.modelDowngraded = Boolean(res.modelDowngraded);
        job.extracted = {
          markdown,
          plainText: markdown,
          ...(thoughts ? { thoughts } : {}),
          codeBlocks,
          sources: job.includeSources ? (res.sources ?? []) : [],
          ...(canvas ? { canvas } : {}),
          images: extractedImages,
        };
        job.temporaryActive = res.temporaryActive;
        job.session = {
          status: "ready",
          url: res.url,
          conversationId: res.conversationId,
          title: sessionRecord?.title ?? null,
          currentModel: res.reportedModel,
          temporaryActive: res.temporaryActive,
          connectionMode: this.driver.connectionMode,
        };
        await this.materializeArtifactsOnce(job);
        if (opts.sessionKey && !temporary && res.conversationId) {
          const cursor =
            res.responseId && res.choiceId
              ? { rid: res.responseId, rcid: res.choiceId, updatedAt: new Date().toISOString() }
              : undefined;
          await this.sessionStore.upsert({
            sessionKey: opts.sessionKey,
            conversationId: res.conversationId,
            url: res.url,
            title: sessionRecord?.title ?? null,
            lastModel: res.reportedModel,
            lastFeature: feature,
            authUser: res.authUser ?? opts.authUser ?? sessionRecord?.authUser,
            origin: "mcp",
            ...(cursor ? { rpcCursor: cursor } : {}),
            touch: true,
          });
        }
        const suspiciousShort =
          !res.partial && ctx.preparedFiles.length > 0 && isLikelyAsyncKickoffPreamble(markdown);
        if (suspiciousShort) {
          job.suspiciousShortReply = true;
          job.uiBanner =
            "Gemini returned a short kickoff message while processing uploaded files (likely running an async cloud subagent). Remote conversation was preserved instead of auto-deleted—call gemini_get_conversation(conversationId) later to retrieve the completed report, or pass a directory/plain-text bundle instead of .zip.";
          if (remoteCid) {
            job.session = {
              ...job.session,
              conversationId: remoteCid,
              url: res.url || job.session.url,
            };
          }
          job.cleanup = { policy: "keep", remoteDeleted: false };
        } else if (ctx.disposable) {
          if (deferTemporaryDelete && job.remoteConversationId) {
            await this.finalizeJobCleanup(job);
          } else if (res.temporaryDeleteError && job.remoteConversationId) {
            await this.finalizeJobCleanup(job);
          } else if (temporary && !res.temporaryDeleteError) {
            job.cleanup = { policy: "auto_delete", remoteDeleted: true };
            this.clearDeletedConversation(job);
          } else if (job.remoteConversationId) {
            await this.finalizeJobCleanup(job);
          }
        }
        if (res.partial) {
          job.partial = true;
          job.status = "timed_out";
          job.error = res.partialTimeoutReason || "FAST_TIMEOUT: Partial response preserved after timeout.";
          job.uiBanner =
            "Generation timed out after streaming partial content; partial text was preserved" +
            (job.savedFile ? ` and saved to ${job.savedFile.path}.` : ".");
          job.updatedAt = Date.now();
          return {
            handled: true,
            result: { ok: true, job: this.formatSnapshot(job), session: job.session },
          };
        }
        job.status = "completed";
        job.updatedAt = Date.now();
        return {
          handled: true,
          result: { ok: true, job: this.formatSnapshot(job), session: job.session },
        };
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : String(err);
        const { cleanMessage: msg, orphanIds, authUser: orphanAuthUser } =
          extractOrphanMarkers(rawMsg);
        const allOrphans = Array.from(
          new Set([
            ...orphanIds,
            ...(job.remoteConversationId ? [job.remoteConversationId] : []),
          ]),
        );
        if (!followUpNow && (ctx.disposable || isNewSessionTurn1) && allOrphans.length > 0) {
          if (ctx.disposable && allOrphans.length === 1) {
            job.remoteConversationId = allOrphans[0];
            if (orphanAuthUser !== undefined) job.authUser = orphanAuthUser;
            await this.finalizeJobCleanup(job);
          } else {
            const keys = new Set<string>();
            for (const cid of allOrphans) {
              const rec = await this.cleanupQueue
                .enqueue({
                  conversationId: cid,
                  authUser: orphanAuthUser ?? job.authUser ?? this.driver.config.authUser,
                  reason: isNewSessionTurn1 ? "session_turn1_aborted" : "fast_error",
                  ownerType: "job",
                  ownerId: job.jobId,
                })
                .catch(() => null);
              if (rec) keys.add(rec.key);
            }
            const outcomes = keys.size > 0 ? await this.drainCleanupQueue(keys).catch(() => new Map()) : new Map();
            const vals = Array.from(outcomes.values());
            if (vals.length > 0) {
              const allDeleted = vals.every((o) => o.remoteDeleted);
              const anyQueued = vals.some((o) => o.queued);
              const firstErr = vals.find((o) => o.error)?.error;
              job.cleanup = {
                policy: job.cleanup.policy,
                remoteDeleted: allDeleted,
                ...(anyQueued ? { queued: true } : {}),
                ...(firstErr ? { error: firstErr } : {}),
              };
            }
          }
        }
        if (watchdogFired) {
          return { handled: true, result: { ok: false, job: this.formatSnapshot(job) } };
        }
        if (msg.includes("NEEDS_LOGIN:")) {
          job.status = "gated";
          job.error = msg;
          job.updatedAt = Date.now();
          job.session = {
            status: "needs_login",
            url: this.driver.config.appUrl,
            conversationId: null,
            title: null,
            currentModel: null,
            connectionMode: this.driver.connectionMode,
            actionRequired:
              "Google session is not signed in or expired in Chrome. Sign in to gemini.google.com in Chrome, then retry.",
          };
          return { handled: true, result: { ok: false, session: job.session } };
        }
        if (msg.includes("QUOTA_LIMITED:")) {
          this.markAuthSlotQuotaCooldown(job.authUser ?? trackedAuthSlot);
          job.status = "quota_limited";
          job.error = msg;
          job.updatedAt = Date.now();
          job.session = {
            ...job.session,
            status: "quota_limited",
            actionRequired: msg,
          };
          return { handled: true, result: { ok: false, job: this.formatSnapshot(job) } };
        }
        if (msg.includes("FAST_CANCELLED:")) {
          job.status = "stopped";
          job.error = undefined;
          job.updatedAt = Date.now();
          return { handled: true, result: { ok: false, job: this.formatSnapshot(job) } };
        }
        if (
          (msg.includes("FAST_TIMEOUT:") || (/aborted/i.test(msg) && !msg.includes("FAST_UPLOAD_FALLBACK:")))
        ) {
          job.status = "timed_out";
          job.error = msg;
          job.updatedAt = Date.now();
          return { handled: true, result: { ok: false, job: this.formatSnapshot(job) } };
        }
        if (msg.includes("CURSOR_STALE:") && opts.sessionKey && sessionRecord) {
          await this.sessionStore
            .upsert({
              sessionKey: opts.sessionKey,
              conversationId: sessionRecord.conversationId,
              url: sessionRecord.url,
              title: sessionRecord.title,
              lastModel: sessionRecord.lastModel,
              lastFeature: sessionRecord.lastFeature,
              authUser: sessionRecord.authUser,
              rpcCursor: null,
            })
            .catch(() => {});
        }
        if (opts.wait === false) {
          job.status = "failed";
          job.error = msg;
          job.updatedAt = Date.now();
          return { handled: true, result: { ok: false, job: this.formatSnapshot(job) } };
        }
        const fallbackReason = classifyFastFallbackReason(msg);
        if (fallbackReason) {
          this.jobs.delete(jobId);
          return { handled: false, fallbackReason };
        }
        this.jobs.delete(jobId);
        return { handled: false, fallbackReason: "FAST_ERROR_FALLBACK" };
      } finally {
        if (job.deadlineTimer) {
          clearTimeout(job.deadlineTimer);
          job.deadlineTimer = undefined;
        }
        if (trackedAuthSlot) {
          const next = (this.inFlightAuthSlotCounts.get(trackedAuthSlot) ?? 1) - 1;
          if (next <= 0) this.inFlightAuthSlotCounts.delete(trackedAuthSlot);
          else this.inFlightAuthSlotCounts.set(trackedAuthSlot, next);
        }
        this.activeFastJobIds.delete(jobId);
        this.pruneTerminalJobs();
      }
    };

    const run = runFast();
    const settledTail = run.then(() => {}, () => {});
    job.fastPromise = settledTail;
    if (opts.sessionKey) {
      const key = opts.sessionKey;
      this.activeSessionFastTails.set(key, settledTail);
      void settledTail.finally(() => {
        if (this.activeSessionFastTails.get(key) === settledTail) {
          this.activeSessionFastTails.delete(key);
        }
      });
    }
    if (opts.wait === false) {
      return {
        handled: true,
        result: { ok: true, job: this.formatSnapshot(job), session: job.session },
      };
    }

    const syncWaitCapMs = opts.syncWaitCapMs ?? SYNC_WAIT_SOFT_CAP_MS;
    if (syncWaitCapMs > 0 && ctx.deadline - startedAt > syncWaitCapMs) {
      let capTimer: NodeJS.Timeout | undefined;
      const capPromise = new Promise<"soft_handoff">((resolve) => {
        capTimer = setTimeout(() => resolve("soft_handoff"), syncWaitCapMs);
        capTimer.unref?.();
      });
      const winner = await Promise.race([run, capPromise]);
      if (capTimer) clearTimeout(capTimer);
      if (winner === "soft_handoff" && !isTerminalJobStatus(job.status)) {
        return {
          handled: true,
          result: {
            ok: true,
            handedOffToAsync: true,
            note: `Task is still running after ${Math.round(syncWaitCapMs / 1000)}s and was handed off to async mode to avoid MCP host hard timeouts. Poll with gemini_poll(jobId="${jobId}", waitMs=0).`,
            job: this.formatSnapshot(job),
            session: job.session,
          },
        };
      }
      if (winner !== "soft_handoff") {
        return winner;
      }
    }

    return run;
  }

  async submitAsk(opts: AskOptions): Promise<{
    ok: boolean;
    busy?: boolean;
    handedOffToAsync?: boolean;
    note?: string;
    activeJobId?: string;
    job?: JobSnapshot;
    session?: SessionSnapshot;
  }> {
    const feature: GeminiFeature = opts.feature ?? "default";
    const hasFiles = Boolean(opts.files && opts.files.length > 0);
    // Gemini App's Temporary Chat does not support Deep Research, Canvas, or DOM file ingestion.
    // Keep temporary eligible for zero-tab fast upload when feature='default' and no sessionKey/conversationId.
    const requiresDomSessionMode = feature === "deep_research" || feature === "canvas";
    if (opts.isolation === "temporary" && (opts.sessionKey || opts.conversationId)) {
      throw new Error(
        "Cannot combine isolation='temporary' with sessionKey or conversationId.",
      );
    }
    if (opts.isolation === "temporary" && opts.keepInHistory) {
      throw new Error("Cannot combine isolation='temporary' with keepInHistory=true.");
    }
    const keepInHistory = Boolean(opts.keepInHistory);
    const reuseActiveTab = Boolean(
      opts.allowActiveTabReuse && !opts.newChat && !opts.sessionKey && !opts.conversationId,
    );
    const cleanupPolicy: CleanupPolicy = opts.conversationId
      ? "unmanaged"
      : opts.sessionKey
        ? "session_ttl"
        : reuseActiveTab
          ? (keepInHistory ? "keep" : "unmanaged")
          : keepInHistory
            ? "keep"
            : "auto_delete";
    const requestedIsolation: IsolationMode = requiresDomSessionMode
      ? "session"
      : (opts.isolation ??
          (opts.sessionKey || opts.conversationId || keepInHistory ? "session" : "temporary"));
    const isCarbonModel =
      (!opts.model && feature !== "create_image") ||
      (typeof opts.model === "string" && /carbon|argon|^auto$|^gemini-auto$/i.test(opts.model.trim()));
    const defaultTimeout =
      feature === "deep_research" ? 600_000 : isCarbonModel ? 420_000 : 180_000;
    const totalTimeoutMs = opts.timeoutMs ?? defaultTimeout;
    const deadline = Date.now() + totalTimeoutMs;

    if (opts.newChat && opts.conversationId) {
      throw new Error("Cannot combine newChat=true with conversationId.");
    }

    const pendingRef: ConversationReference = {
      sessionKey: opts.sessionKey,
      conversationId: requestedConversationId(opts.conversationId),
      authUser: opts.authUser ?? this.driver.config.authUser,
    };
    this.pendingAsks.add(pendingRef);
    try {
    // Prepare & validate uploads (including auto-packing directories) BEFORE fast-path or tab lease
    const preparedFiles =
      opts.files && opts.files.length > 0 ? await prepareUploadFiles(opts.files) : [];

    const combinedPayloadBytes =
      Buffer.byteLength(opts.prompt, "utf8") +
      preparedFiles.reduce((acc, f) => acc + Buffer.byteLength(f.base64, "utf8"), 0);
    if (combinedPayloadBytes > 15.2 * 1024 * 1024) {
      throw new Error(
        `Combined prompt + base64 upload payload (${Math.round(combinedPayloadBytes / 1024)} KiB) exceeds the 15.2 MiB WebSocket bridge limit. Split files or reduce prompt size.`,
      );
    }

    // Zero-tab, lock-free same-origin StreamGenerate fast-path:
    // covers plain text, direct file uploads (content-push), multi-turn sessionKey (serialized per key), and wait=false!
    let fastFallbackReason: string | undefined;
    const fastCheck = await this.runWithSessionKeyLock(opts.sessionKey, async () => {
      const existingSession = opts.sessionKey ? await this.sessionStore.get(opts.sessionKey) : null;
      const sessionEligibleForFast =
        !opts.sessionKey || !existingSession || Boolean(existingSession.rpcCursor);
      const canTryFast =
        !reuseActiveTab &&
        (feature === "default" || feature === "create_image") &&
        !opts.conversationId &&
        !(opts.wait === false && (opts.downloadImagesDir || opts.includeImagesInline)) &&
        sessionEligibleForFast &&
        Boolean(this.driver.config?.appUrl?.startsWith("https://gemini.google.com")) &&
        typeof this.driver.fastGenerate === "function";

      if (!canTryFast) {
        return { existingSession, handledResult: null as { ok: boolean; job?: JobSnapshot; session?: SessionSnapshot } | null, fallbackReason: undefined as string | undefined };
      }

      const fastOutcome = await this.tryFastGenerateAsk(opts, {
        isolation: requestedIsolation,
        cleanupPolicy,
        disposable: cleanupPolicy === "auto_delete",
        preparedFiles,
        existingSession,
        deadline,
      });
      if (fastOutcome.handled) {
        return { existingSession, handledResult: fastOutcome.result, fallbackReason: undefined as string | undefined };
      }
      return { existingSession, handledResult: null, fallbackReason: fastOutcome.fallbackReason };
    });

    if (fastCheck.handledResult) return fastCheck.handledResult;
    fastFallbackReason = fastCheck.fallbackReason;
    if (fastFallbackReason) {
      const remainingAfterFast = deadline - Date.now();
      if (opts.wait !== false && remainingAfterFast < MIN_DOM_FALLBACK_BUDGET_MS) {
        const now = Date.now();
        return {
          ok: false,
          job: {
            jobId: `fast_timeout_${crypto.randomBytes(4).toString("hex")}`,
            status: "timed_out",
            transport: "fast_rpc",
            fallbackReason: fastFallbackReason,
            feature,
            isolation: requestedIsolation,
            temporaryActive: requestedIsolation === "temporary",
            ...(opts.sessionKey ? { sessionKey: opts.sessionKey } : {}),
            conversationId: fastCheck.existingSession?.conversationId ?? null,
            turnIndex: null,
            startedAt: deadline - totalTimeoutMs,
            updatedAt: now,
            durationMs: Math.max(0, now - (deadline - totalTimeoutMs)),
            session: {
              status: "error",
              url: this.driver.config.appUrl,
              conversationId: fastCheck.existingSession?.conversationId ?? null,
              title: fastCheck.existingSession?.title ?? null,
              currentModel: opts.model ?? null,
              connectionMode: this.driver.connectionMode,
            },
            cleanup: { policy: cleanupPolicy, remoteDeleted: false },
            error: `Fast path failed (${fastFallbackReason}) with insufficient remaining timeout budget (${remainingAfterFast}ms) for DOM fallback.`,
          },
        };
      }
    }

    const isolation: IsolationMode = hasFiles ? "session" : requestedIsolation;
    const forceFreshSessionChat =
      Boolean(opts.newChat) ||
      (!opts.sessionKey && !opts.conversationId && !opts.allowActiveTabReuse);
    const domDisposable =
      cleanupPolicy === "auto_delete" &&
      !opts.conversationId &&
      !opts.sessionKey &&
      (isolation === "temporary" || forceFreshSessionChat);

    const domCap = this.maxDomJobs();
    if (this.activeDomJobIds.size >= domCap) {
      const remaining = Math.max(0, deadline - Date.now());
      const waitBudget = opts.wait === false ? 5_000 : Math.min(remaining, 60_000);
      if (waitBudget > 0) {
        await this.waitForShortActiveLease(waitBudget);
      }
    }

    // Atomic synchronous check-and-claim so concurrent asks never exceed DOM tab pool capacity
    if (this.activeDomJobIds.size >= domCap) {
      const busyJobId = this.getActiveJobId()!;
      const current = this.jobs.get(busyJobId);
      const session = await this.driver.inspectSession({ ensureOpen: false });
      return {
        ok: false,
        busy: true,
        activeJobId: busyJobId,
        session: {
          ...session,
          actionRequired:
            domCap > 1
              ? `All ${domCap} isolated Gemini background tab slots are currently in use (active jobs: ${this.getActiveDomJobIds().join(", ")}). Wait and retry shortly, or call gemini_poll on your own jobId.`
              : `Managed Gemini tab is currently in use by job "${busyJobId}" (status: ${current?.status ?? "running"}). Wait and retry shortly, or call gemini_poll(jobId="${busyJobId}") if you started that job (do NOT stop another agent's active job).`,
        },
      };
    }

    const domSlotDecision = await this.slotRouter.resolveSlotForAsk({
      explicitAuthUser: opts.authUser,
      sessionAuthUser: fastCheck.existingSession?.authUser,
      model: opts.model,
      feature,
    });
    if (domSlotDecision.blockedReason) {
      const nowBlocked = Date.now();
      const blockedSession: SessionSnapshot = {
        status: "quota_limited",
        url: this.driver.config.appUrl,
        conversationId: requestedConversationId(opts.conversationId),
        title: null,
        currentModel: opts.model ?? null,
        temporaryActive: false,
        connectionMode: this.driver.connectionMode,
        actionRequired: domSlotDecision.blockedReason,
      };
      return {
        ok: false,
        job: {
          jobId: `job_${crypto.randomBytes(6).toString("hex")}`,
          status: "quota_limited",
          phase: "quota_limited",
          transport: "dom",
          requestedModel: opts.model ?? null,
          feature,
          isolation,
          temporaryActive: false,
          ...(opts.sessionKey ? { sessionKey: opts.sessionKey } : {}),
          conversationId: requestedConversationId(opts.conversationId),
          turnIndex: null,
          startedAt: nowBlocked,
          updatedAt: nowBlocked,
          durationMs: 0,
          session: blockedSession,
          cleanup: { policy: cleanupPolicy, remoteDeleted: false },
          error: domSlotDecision.blockedReason,
        },
        session: blockedSession,
      };
    }

    const jobId = `job_${crypto.randomBytes(6).toString("hex")}`;
    const tabSlot = !reuseActiveTab && this.driver.supportsTabSlots?.() ? jobId : undefined;
    this.cancelIdleTabClose(tabSlot);
    this.activeDomJobIds.add(jobId);

    const now = Date.now();
    let temporaryActive = false;
    const job: InternalJobState = {
      jobId,
      status: "running",
      transport: "dom",
      ...(fastFallbackReason ? { fallbackReason: fastFallbackReason } : {}),
      ...(tabSlot ? { tabSlot } : {}),
      cleanup: { policy: cleanupPolicy, remoteDeleted: false },
      disposable: domDisposable,
      targetConversationId: requestedConversationId(opts.conversationId),
      lastClientActivityAt: now,
      feature,
      isolation,
      temporaryActive: false,
      sessionKey: opts.sessionKey,
      authUser: domSlotDecision.authUser ?? opts.authUser,
      prevUserCount: 0,
      prevResponseCount: 0,
      prevLastResponseHtmlLength: 0,
      turnIndex: null,
      startedAt: now,
      submittedAt: now,
      updatedAt: now,
      cloudDeadline: deadline,
      includeThoughts: Boolean(opts.includeThoughts),
      includeSources: Boolean(opts.includeSources),
      hasFiles,
      researchPlanAction: opts.researchPlanAction ?? "auto_confirm",
      saveToFile: opts.saveToFile,
      overwriteSaveFile: Boolean(opts.overwriteSaveFile),
      downloadImagesDir: opts.downloadImagesDir,
      includeImagesInline: Boolean(opts.includeImagesInline),
      maxResponseChars: resolveDefaultMaxResponseChars(opts),
      session: {
        status: "disconnected",
        url: "",
        conversationId: null,
        title: null,
        currentModel: null,
        connectionMode: "extension",
        temporaryActive: false,
      },
      stopController: new AbortController(),
      stopPromise: null,
      pollTail: Promise.resolve(),
      submitted: false,
      activeWaiters: 0,
      consecutiveErrors: 0,
      lastObservedHash: "",
      lastObservedLength: 0,
      stableSince: null,
      startedStreaming: false,
      lastBanner: null,
      bannerSince: null,
    };
    this.jobs.set(jobId, job);

    const releasePreSubmit = () => {
      if (!job.submitted && !job.stopPromise && job.status !== "stopped") {
        this.jobs.delete(jobId);
      }
      this.releaseLease(jobId);
    };
    const checkCancelledBeforeSubmit = (): { ok: false; job: JobSnapshot } | null => {
      if (job.stopPromise || job.status === "stopped" || job.stopController.signal.aborted) {
        job.status = "stopped";
        job.updatedAt = Date.now();
        this.releaseLease(jobId);
        return { ok: false, job: this.formatSnapshot(job) };
      }
      return null;
    };

    try {
      const domAuthUser = job.authUser ?? opts.authUser;
      return await this.runInJobSlot(tabSlot, async () => {
        await this.driver.ensureReady({
          navigateIfNeeded: true,
          bringToFront: false,
          authUser: domAuthUser,
        });

        let preSession = await this.driver.inspectSession({ ensureOpen: false });
        if (preSession.status === "error") {
          for (let i = 0; i < 4 && preSession.status === "error"; i++) {
            await delay(500);
            preSession = await this.driver.inspectSession({ ensureOpen: false });
          }
          if (preSession.status === "error") {
            await this.driver
              .ensureReady({
                navigateIfNeeded: true,
                bringToFront: false,
                authUser: domAuthUser,
                forceReload: true,
              })
              .catch(() => {});
            for (let i = 0; i < 6 && preSession.status === "error"; i++) {
              await delay(500);
              preSession = await this.driver.inspectSession({ ensureOpen: false });
            }
          }
        }
        job.session = preSession;
        job.previousConversationId = requestedConversationId(preSession.conversationId ?? undefined);
        if (isGatedSession(preSession) || preSession.status === "error") {
          releasePreSubmit();
          return { ok: false, session: preSession };
        }
        const cancelledAfterReady = checkCancelledBeforeSubmit();
        if (cancelledAfterReady) return cancelledAfterReady;

        const willLeaveCurrentPage =
          isolation === "temporary" ||
          forceFreshSessionChat ||
          Boolean(opts.conversationId) ||
          Boolean(opts.sessionKey);
        if (preSession.status === "generating" && !willLeaveCurrentPage) {
          releasePreSubmit();
          return {
            ok: false,
            busy: true,
            session: {
              ...preSession,
              actionRequired:
                "Gemini is already generating in the managed tab. Call gemini_stop_generation or gemini_wait_for_ready first.",
            },
          };
        }

        // Resolve target conversation / isolation
        if (isolation === "temporary") {
          if (opts.model) {
            if (preSession.temporaryActive || preSession.conversationId) {
              const fresh = await this.driver.startNewChat({
                temporary: false,
                authUser: domAuthUser,
              });
              if (fresh.gateSnapshot) {
                releasePreSubmit();
                return { ok: false, session: fresh.gateSnapshot };
              }
            }
            let switched;
            try {
              switched = await this.driver.selectModel(opts.model);
            } catch (selectErr) {
              this.slotRouter.recordModelUnavailable(domAuthUser, opts.model);
              throw selectErr;
            }
            if (switched.gateSnapshot) {
              releasePreSubmit();
              return { ok: false, session: switched.gateSnapshot };
            }
          }
          const res = await this.driver.startNewChat({
            temporary: true,
            authUser: domAuthUser,
          });
          if (res.gateSnapshot) {
            releasePreSubmit();
            return { ok: false, session: res.gateSnapshot };
          }
          if (!res.temporaryActive) {
            throw new Error(
              "TEMP_CHAT_UNAVAILABLE: Temporary Chat mode could not be confirmed active. Refusing to send into saved history; retry with isolation='session' if intended.",
            );
          }
          temporaryActive = true;
        } else if (
          forceFreshSessionChat ||
          (preSession.temporaryActive && !opts.conversationId && !opts.sessionKey)
        ) {
          const res = await this.driver.startNewChat({
            temporary: false,
            authUser: domAuthUser,
          });
          if (res.gateSnapshot) {
            releasePreSubmit();
            return { ok: false, session: res.gateSnapshot };
          }
        } else if (opts.conversationId) {
          const res = await this.driver.openConversation(opts.conversationId, {
            authUser: domAuthUser,
          });
          if (res.gateSnapshot) {
            releasePreSubmit();
            return { ok: false, session: res.gateSnapshot };
          }
        } else if (opts.sessionKey) {
          const existing = await this.sessionStore.get(opts.sessionKey);
          let needFreshSession = !existing;
          if (existing) {
            try {
              const res = await this.driver.openConversation(existing.conversationId, {
                authUser: domAuthUser ?? existing.authUser,
              });
              if (res.gateSnapshot) {
                releasePreSubmit();
                return { ok: false, session: res.gateSnapshot };
              }
            } catch (openErr) {
              const openMsg = openErr instanceof Error ? openErr.message : String(openErr);
              if (openMsg.includes("CONVERSATION_NOT_FOUND:")) {
                // Auto-heal stale sessionKey pointing to a deleted chat on Gemini Web
                await this.sessionStore.delete(opts.sessionKey).catch(() => {});
                needFreshSession = true;
              } else {
                throw openErr;
              }
            }
          }
          if (needFreshSession) {
            const res = await this.driver.startNewChat({
              temporary: false,
              authUser: domAuthUser,
            });
            if (res.gateSnapshot) {
              releasePreSubmit();
              return { ok: false, session: res.gateSnapshot };
            }
          }
        }

        if (opts.model && isolation !== "temporary") {
          let res;
          try {
            res = await this.driver.selectModel(opts.model);
          } catch (selectErr) {
            this.slotRouter.recordModelUnavailable(domAuthUser, opts.model);
            throw selectErr;
          }
          if (res.gateSnapshot) {
            releasePreSubmit();
            return { ok: false, session: res.gateSnapshot };
          }
        }

        if (feature !== "default") {
          const res = await this.driver.setFeature(feature);
          if (res.gateSnapshot) {
            releasePreSubmit();
            return { ok: false, session: res.gateSnapshot };
          }
        }

        if (preparedFiles.length > 0) {
          const res = await this.driver.uploadFiles(preparedFiles);
          if (res.gateSnapshot) {
            releasePreSubmit();
            return { ok: false, session: res.gateSnapshot };
          }
        }

        const cancelledBeforeSubmit = checkCancelledBeforeSubmit();
        if (cancelledBeforeSubmit) return cancelledBeforeSubmit;

        const submitRes = await this.driver.submitPrompt(opts.prompt);
        if (submitRes.gateSnapshot) {
          releasePreSubmit();
          return { ok: false, session: submitRes.gateSnapshot };
        }

        job.temporaryActive = temporaryActive;
        job.prevUserCount = submitRes.prevUserCount;
        job.prevResponseCount = submitRes.prevResponseCount;
        job.prevLastResponseHtmlLength = submitRes.prevLastResponseHtmlLength;
        job.submittedAt = Date.now();
        job.updatedAt = job.submittedAt;
        job.lastClientActivityAt = job.submittedAt;
        job.submitted = true;

        const postSubmitSession = await this.driver
          .inspectSession({ ensureOpen: false })
          .catch(() => preSession);
        this.observeDomSession(job, postSubmitSession);
        await this.syncSessionStore(job);

        const wait = opts.wait !== false;
        if (!wait) {
          if (
            (job.feature === "deep_research" && job.researchPlanAction === "auto_confirm") ||
            Boolean(job.saveToFile)
          ) {
            this.startBackgroundAutoDriver(job);
          }
          return { ok: true, job: this.formatSnapshot(job) };
        }

        const remainingTimeoutMs = Math.max(5_000, deadline - Date.now());
        const snapshot = await this.pollJob(jobId, {
          action: "poll",
          waitMs: remainingTimeoutMs,
          maxResponseChars: job.maxResponseChars,
          timeoutOnDeadline: true,
        });

        return {
          ok: snapshot.status === "completed" || snapshot.status === "awaiting_research_plan",
          job: snapshot,
        };
      });
    } catch (err) {
      if (job.disposable && !job.submitted) {
        await this.runInJobSlot(tabSlot, async () => {
          const snap = await this.driver.inspectSession({ ensureOpen: false }).catch(() => null);
          const id = requestedConversationId(snap?.conversationId ?? undefined);
          if (id && id !== job.previousConversationId) {
            job.remoteConversationId = id;
            job.authUser = authUserFromUrl(snap?.url ?? "") ?? job.authUser;
            await this.finalizeJobCleanup(job);
          }
        }).catch(() => {});
      }
      releasePreSubmit();
      throw err;
    }
    } finally {
      this.pendingAsks.delete(pendingRef);
    }
  }

  async pollJob(
    requestedJobId: string | undefined,
    opts: {
      action?: "poll" | "confirm_research_plan" | "cancel";
      waitMs?: number;
      maxResponseChars?: number;
      timeoutOnDeadline?: boolean;
      internal?: boolean;
    } = {},
  ): Promise<JobSnapshot> {
    const jobId = requestedJobId ?? this.getActiveJobId() ?? this.getActiveFastJobIds()[0] ?? null;
    if (!jobId) {
      throw new Error("No active jobId found. Specify jobId explicitly or start a new gemini_ask.");
    }
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new Error(`Unknown jobId "${jobId}".`);
    }
    if (!opts.internal) {
      job.lastClientActivityAt = Date.now();
    }

    const action = opts.action ?? "poll";
    if (action === "cancel") {
      return this.stopJob(jobId);
    }

    if (job.transport === "fast_rpc") {
      if (
        action === "confirm_research_plan" &&
        job.status === "awaiting_research_plan" &&
        job.fastResearchPlanCursor &&
        typeof this.driver.fastGenerate === "function"
      ) {
        const cursor = job.fastResearchPlanCursor;
        job.fastResearchPlanCursor = undefined;
        job.status = "running";
        job.updatedAt = Date.now();
        job.session = {
          ...job.session,
          status: "generating",
          actionRequired: undefined,
        };
        const deferTemporaryDelete =
          job.disposable && typeof this.driver.deleteConversations === "function";
        const confirmPromise = (async () => {
          this.activeFastJobIds.add(job.jobId);
          try {
            const res = await this.driver.fastGenerate!({
              jobId: job.jobId,
              prompt: cursor.confirmQuery || "Start research",
              feature: "deep_research",
              confirmResearchPlan: true,
              model: cursor.model,
              ...(cursor.gemId ? { gemId: cursor.gemId } : {}),
              temporary: false,
              ...(deferTemporaryDelete ? { deferTemporaryDelete: true } : {}),
              conversationId: cursor.conversationId,
              responseId: cursor.responseId,
              choiceId: cursor.choiceId,
              authUser: cursor.authUser,
              timeoutMs: Math.max(30_000, cursor.deadline - Date.now()),
              onProgress: (p) => {
                if (isTerminalJobStatus(job.status)) return;
                job.updatedAt = Date.now();
                if (p.stage) job.progressStage = p.stage;
                if (typeof p.textChars === "number") job.progressTextChars = p.textChars;
                if (typeof p.thoughtChars === "number") job.progressThoughtChars = p.thoughtChars;
                cursor.onProgress?.(p);
              },
            });
            if (job.stopController.signal.aborted || (job.status as JobStatus) === "stopped") {
              job.status = "stopped";
              job.updatedAt = Date.now();
              await this.finalizeJobCleanup(job);
              return;
            }
            const markdown = cleanFastMarkdown(res.text);
            const thoughts =
              job.includeThoughts && res.thoughts ? stripGeminiCites(res.thoughts).trim() : undefined;
            const codeBlocks = extractCodeBlocksFromMarkdown(markdown);
            job.extracted = {
              markdown,
              plainText: markdown,
              ...(thoughts ? { thoughts } : {}),
              codeBlocks,
              sources: job.includeSources ? (res.sources ?? []) : [],
              images: res.images ?? [],
            };
            job.session = {
              status: "ready",
              url: res.url,
              conversationId: res.conversationId,
              title: job.session.title,
              currentModel: res.reportedModel,
              temporaryActive: false,
              connectionMode: this.driver.connectionMode,
            };
            await this.materializeArtifactsOnce(job);
            if (job.sessionKey && res.conversationId) {
              const nextCursor =
                res.responseId && res.choiceId
                  ? { rid: res.responseId, rcid: res.choiceId, updatedAt: new Date().toISOString() }
                  : undefined;
              await this.sessionStore.upsert({
                sessionKey: job.sessionKey,
                conversationId: res.conversationId,
                url: res.url,
                title: job.session.title,
                lastModel: res.reportedModel,
                lastFeature: "deep_research",
                authUser: res.authUser ?? job.authUser,
                origin: "mcp",
                ...(nextCursor ? { rpcCursor: nextCursor } : {}),
                touch: true,
              });
            }
            if (job.disposable && job.remoteConversationId) {
              await this.finalizeJobCleanup(job);
            }
            job.status = "completed";
            job.updatedAt = Date.now();
          } catch (err) {
            const msg = errorMessage(err);
            if (msg.includes("FAST_CANCELLED:")) {
              job.status = "stopped";
            } else if (msg.includes("FAST_TIMEOUT:") || /aborted/i.test(msg)) {
              job.status = "timed_out";
              job.error = msg;
            } else if (msg.includes("QUOTA_LIMITED:")) {
              job.status = "quota_limited";
              job.error = msg;
            } else {
              job.status = "failed";
              job.error = msg;
            }
            job.updatedAt = Date.now();
            if (job.disposable && job.remoteConversationId) {
              await this.finalizeJobCleanup(job);
            }
          } finally {
            this.activeFastJobIds.delete(job.jobId);
            this.pruneTerminalJobs();
          }
        })();
        job.fastPromise = confirmPromise;
      }
      const waitMs = Math.max(0, opts.waitMs ?? 0);
      if (waitMs > 0 && job.fastPromise && !isTerminalJobStatus(job.status)) {
        await Promise.race([job.fastPromise, delay(waitMs)]);
      }
      return this.formatSnapshot(job, opts.maxResponseChars);
    }

    const waitMs = Math.max(0, opts.waitMs ?? 0);
    const deadline = Date.now() + waitMs;
    const domResult = await this.runInJobSlot(job.tabSlot, async () => {
      if (waitMs > 0) {
        job.activeWaiters += 1;
      }
      try {
        if (action === "confirm_research_plan") {
          const result = await this.withPollLock(job, async () => {
            if (job.stopPromise) return job.stopPromise;
            if (job.stopController.signal.aborted || isTerminalJobStatus(job.status)) {
              return this.formatSnapshot(job, opts.maxResponseChars);
            }
            let res = await this.driver.confirmResearchPlan();
            if (job.stopPromise) return job.stopPromise;
            if (res.gateSnapshot) {
              job.session = res.gateSnapshot;
              job.status = "gated";
              job.updatedAt = Date.now();
              await this.finishDomJob(job);
              return this.formatSnapshot(job, opts.maxResponseChars);
            }
            if (!res.confirmed && job.feature === "deep_research" && job.status === "awaiting_research_plan") {
              const confirmMsg = job.drConfirmQuery || "Start research";
              const submitRes = await this.driver.submitPrompt(confirmMsg).catch(() => null);
              if (submitRes?.gateSnapshot) {
                job.session = submitRes.gateSnapshot;
                job.status = "gated";
                job.updatedAt = Date.now();
                await this.finishDomJob(job);
                return this.formatSnapshot(job, opts.maxResponseChars);
              }
              if (submitRes) {
                res = { confirmed: true };
              }
            }
            if (res.confirmed) {
              job.status = "running";
              job.stableSince = null;
              job.drPlanConfirmed = true;
              job.drConfirmedAt = Date.now();
              job.updatedAt = Date.now();
              if (waitMs === 0) {
                this.startBackgroundAutoDriver(job);
              }
            }
          });
          if (result) return result;
        }

        while (true) {
          const currentSignal = job.stopController.signal;
          const result = await this.withPollLock(job, () =>
            this.pollJobTick(
              job,
              action,
              deadline,
              waitMs,
              opts.maxResponseChars,
              Boolean(opts.timeoutOnDeadline),
            ));
          if (result) return result;
          if (job.drCloudDetached) {
            return this.formatSnapshot(job, opts.maxResponseChars);
          }

          const age = Date.now() - job.submittedAt;
          const pollIntervalMs =
            job.feature === "deep_research"
              ? (age < 15_000 ? 600 : 1_800)
              : (age < 10_000 ? 300 : age < 45_000 ? 600 : 1_200);
          const delayMs = Math.min(pollIntervalMs, Math.max(0, deadline - Date.now()));
          await sleepForPoll(delayMs, currentSignal);
        }
      } finally {
        if (waitMs > 0) {
          job.activeWaiters = Math.max(0, job.activeWaiters - 1);
        }
      }
    });

    if (job.drCloudDetached && !isTerminalJobStatus(job.status)) {
      const remainingWait = Math.max(0, deadline - Date.now());
      if (remainingWait > 0 && job.fastPromise) {
        await Promise.race([job.fastPromise, delay(remainingWait)]);
      }
      return this.formatSnapshot(job, opts.maxResponseChars);
    }
    return domResult;
  }

  private async tryDetachDeepResearchToCloud(job: InternalJobState): Promise<boolean> {
    if (
      job.feature !== "deep_research" ||
      !job.drPlanConfirmed ||
      job.drCloudDetached ||
      job.stopPromise ||
      job.stopController.signal.aborted
    ) {
      return false;
    }
    if (
      typeof this.driver.fastGetConversation !== "function" ||
      !this.driver.config?.appUrl?.startsWith("https://gemini.google.com")
    ) {
      return false;
    }
    const now = Date.now();
    if (job.drConfirmedAt && now - job.drConfirmedAt < 1_500) {
      return false;
    }
    if (job.drLastDetachCheckAt && now - job.drLastDetachCheckAt < 2_000) {
      return false;
    }
    job.drLastDetachCheckAt = now;

    const cid = job.remoteConversationId || job.session.conversationId;
    if (!cid) return false;

    const conv = await this.driver
      .fastGetConversation({
        conversationId: cid,
        lastNTurns: 10,
        authUser: job.authUser,
        includeThoughts: job.includeThoughts,
      })
      .catch(() => null);
    if (!conv || job.stopPromise || job.stopController.signal.aborted) {
      return false;
    }

    const latestTurn = conv.turns.length > 0 ? conv.turns[conv.turns.length - 1] : null;
    const latestText = (latestTurn?.assistantMarkdown || "").trim();
    const hasTurn2Started =
      conv.turns.length >= 2 ||
      Boolean(conv.inProgress) ||
      latestText.length >= 400;
    if (!hasTurn2Started) {
      return false;
    }

    // Confirmed running on Google's cloud! Close Chrome tab immediately & hand off to zero-tab fast_rpc poller.
    job.drCloudDetached = true;
    job.transport = "fast_rpc";
    job.remoteConversationId = cid;
    job.session = {
      ...job.session,
      status: "generating",
      conversationId: cid,
      url: conv.url || job.session.url,
      isolatedTabId: undefined,
    };
    job.updatedAt = Date.now();

    if (job.autoDriverTimer) {
      clearInterval(job.autoDriverTimer);
      job.autoDriverTimer = undefined;
    }
    this.activeDomJobIds.delete(job.jobId);
    this.activeFastJobIds.add(job.jobId);

    // Close the background tab immediately so 0 Chrome tabs stay open during the 5-15 min cloud research!
    if (job.tabSlot && typeof this.driver.closeTabSlot === "function") {
      this.cancelIdleTabClose(job.tabSlot);
      await this.driver.closeTabSlot(job.tabSlot).catch(() => {});
    } else if (this.activeDomJobIds.size === 0 && typeof this.driver.closeManagedTab === "function") {
      this.cancelIdleTabClose();
      await this.driver.closeManagedTab().catch(() => {});
    }

    job.fastPromise = this.runDetachedDeepResearchCloudPoller(job, cid);
    return true;
  }

  private async runDetachedDeepResearchCloudPoller(job: InternalJobState, cid: string): Promise<void> {
    const placeholderRe =
      /great,\s*i'm on it|ok,\s*starting now|putting your report together|feel free to leave|you can leave this chat|take up to (?:an hour|60 minutes)|as soon as it's ready|starting research|i'll let you know when the research is finished|开始研究|正在研究/i;
    const hardDeadline = Math.max(
      job.cloudDeadline ?? Date.now() + 2_700_000,
      Date.now() + 2_700_000,
    );
    let lastReportLen = 0;
    let stablePolls = 0;
    let pollIdx = 0;

    try {
      while (!this.disposed && Date.now() < hardDeadline) {
        if (job.stopController.signal.aborted || isTerminalJobStatus(job.status)) {
          break;
        }
        const conv = await this.driver
          .fastGetConversation?.({
            conversationId: cid,
            lastNTurns: 10,
            authUser: job.authUser,
            includeThoughts: job.includeThoughts,
          })
          .catch(() => null);

        if (job.stopController.signal.aborted || isTerminalJobStatus(job.status)) {
          break;
        }

        if (conv && Array.isArray(conv.turns) && conv.turns.length > 0) {
          const latestTurn = conv.turns[conv.turns.length - 1];
          const rawText = (latestTurn?.assistantMarkdown || "").trim();
          const isPlaceholder = placeholderRe.test(rawText);
          const isSubstantial = rawText.length >= 400 && !isPlaceholder;

          if (isSubstantial) {
            if (rawText.length === lastReportLen) {
              stablePolls += 1;
            } else {
              lastReportLen = rawText.length;
              stablePolls = 1;
            }
            if (stablePolls >= 2 || (!conv.inProgress && rawText.length >= 800)) {
              const markdown = cleanFastMarkdown(rawText);
              const thoughts =
                job.includeThoughts && latestTurn.thoughts
                  ? stripGeminiCites(latestTurn.thoughts).trim()
                  : undefined;
              const codeBlocks = extractCodeBlocksFromMarkdown(markdown);
              job.extracted = {
                markdown,
                plainText: markdown,
                ...(thoughts ? { thoughts } : {}),
                codeBlocks,
                sources: job.includeSources ? (latestTurn.sources ?? []) : [],
                images: [],
              };
              job.session = {
                ...job.session,
                status: "ready",
                conversationId: cid,
                url: conv.url || job.session.url,
                title: conv.title ?? job.session.title,
              };
              await this.materializeArtifactsOnce(job);
              await this.syncSessionStore(job, true);
              if (job.stopController.signal.aborted) break;
              if (job.disposable) {
                await this.finalizeJobCleanup(job);
              }
              job.status = "completed";
              job.updatedAt = Date.now();
              return;
            }
          }
          job.updatedAt = Date.now();
        }

        pollIdx += 1;
        const sleepMs = pollIdx < 6 ? 8_000 : pollIdx < 20 ? 12_000 : 15_000;
        await sleepForPoll(Math.min(sleepMs, Math.max(0, hardDeadline - Date.now())), job.stopController.signal);
      }

      if (job.stopController.signal.aborted) {
        job.status = "stopped";
        job.updatedAt = Date.now();
        if (job.disposable) {
          await this.finalizeJobCleanup(job);
        }
        return;
      }
      if (!isTerminalJobStatus(job.status)) {
        job.status = "timed_out";
        job.error = "Deep Research cloud polling timed out before the report finished.";
        job.updatedAt = Date.now();
        if (job.disposable) {
          await this.finalizeJobCleanup(job);
        }
      }
    } catch (err) {
      if (!isTerminalJobStatus(job.status)) {
        job.status = job.stopController.signal.aborted ? "stopped" : "failed";
        if (job.status === "failed") {
          job.error = errorMessage(err);
        }
        job.updatedAt = Date.now();
        if (job.disposable) {
          await this.finalizeJobCleanup(job);
        }
      }
    } finally {
      this.activeFastJobIds.delete(job.jobId);
      this.pruneTerminalJobs();
    }
  }

  private withPollLock<T>(job: InternalJobState, operation: () => Promise<T>): Promise<T> {
    const next = job.pollTail.then(operation);
    job.pollTail = next.then(() => {}, () => {});
    return next;
  }

  private async pollJobTick(
    job: InternalJobState,
    action: "poll" | "confirm_research_plan",
    deadline: number,
    waitMs: number,
    maxResponseChars?: number,
    timeoutOnDeadline = false,
  ): Promise<JobSnapshot | undefined> {
    if (job.stopPromise) return job.stopPromise;
    if (job.stopController.signal.aborted || isTerminalJobStatus(job.status)) {
      return this.formatSnapshot(job, maxResponseChars);
    }
    if (!job.submitted) {
      if (Date.now() >= deadline) {
        return this.formatSnapshot(job, maxResponseChars);
      }
      return undefined;
    }
    const quiescenceMs = this.driver.config.quiescenceMs;
    const { session, probe } = await this.driver.pollTurnState();
    if (job.stopPromise) return job.stopPromise;
    if (job.stopController.signal.aborted) return this.formatSnapshot(job, maxResponseChars);
    this.observeDomSession(job, session);
    job.updatedAt = Date.now();

    if (isGatedSession(session)) {
      job.status = "gated";
      await this.finishDomJob(job);
      return this.formatSnapshot(job, maxResponseChars);
    }
    if (session.status === "error" || !probe) {
      job.consecutiveErrors += 1;
      if (job.consecutiveErrors >= 2 || waitMs === 0) {
        job.status = "failed";
        job.error =
          session.errorDetail ||
          session.actionRequired ||
          "Gemini web frontend failed to load or stopped responding.";
        await this.finishDomJob(job);
        return this.formatSnapshot(job, maxResponseChars);
      }
      return undefined;
    }
    job.consecutiveErrors = 0;
    const now = Date.now();

    if (
      job.startedStreaming &&
      !probe.stopVisible &&
      !probe.busyVisible &&
      session.status === "ready" &&
      !session.conversationId &&
      probe.userCount === 0 &&
      probe.responseCount === 0
    ) {
      job.status = "failed";
      job.error = "Managed Gemini tab was reset or closed before the response completed.";
      await this.finishDomJob(job);
      return this.formatSnapshot(job, maxResponseChars);
    }

    if (probe.bannerText) {
      if (job.lastBanner !== probe.bannerText) {
        job.lastBanner = probe.bannerText;
        job.bannerSince = now;
      }
    } else {
      job.lastBanner = null;
      job.bannerSince = null;
    }

    // Handle Deep Research plan checkpoint
    if (probe.researchPlanVisible) {
      const targetIdx = resolveTurnIndex(
        probe,
        job.prevUserCount,
        job.prevResponseCount,
        job.prevLastResponseHtmlLength,
      );
      job.turnIndex = targetIdx;
      if (targetIdx !== null) {
        const raw = await this.driver.extractRawTurn(targetIdx, {
          includeThoughts: job.includeThoughts,
          extractImages: false,
        });
        if (job.stopPromise) return job.stopPromise;
        job.extracted = finalizeExtraction(raw, job.includeThoughts, job.includeSources);
      }
      await this.syncSessionStore(job);

      if (job.researchPlanAction === "auto_confirm" && action === "poll") {
        const confirmed = await this.driver.confirmResearchPlan();
        if (job.stopPromise) return job.stopPromise;
        if (confirmed.confirmed) {
          job.status = "running";
          job.stableSince = null;
          job.startedStreaming = true;
          job.drPlanConfirmed = true;
          job.drConfirmedAt = Date.now();
          if (now < deadline) return;
          return this.formatSnapshot(job, maxResponseChars);
        }
      }

      job.status = "awaiting_research_plan";
      return this.formatSnapshot(job, maxResponseChars);
    }

    // Server-side hNvQHb safety net for Deep Research Turn 1 -> Turn 2 transition:
    // If Gemini 4 renders the Research Plan card in a layout DOM selectors miss, detect
    // the plan directly from hNvQHb and auto-confirm via button or composer ("Start research"),
    // then immediately detach to zero-tab cloud polling!
    if (
      job.feature === "deep_research" &&
      !job.drPlanConfirmed &&
      !job.drCloudDetached &&
      !probe.stopVisible &&
      !probe.busyVisible &&
      now - job.submittedAt >= 6_000 &&
      (!job.drLastPlanCheckAt || now - job.drLastPlanCheckAt >= 3_000) &&
      typeof this.driver.fastGetConversation === "function" &&
      this.driver.config?.appUrl?.startsWith("https://gemini.google.com")
    ) {
      const cid = job.remoteConversationId || job.session.conversationId;
      if (cid) {
        job.drLastPlanCheckAt = now;
        const conv = await this.driver
          .fastGetConversation({
            conversationId: cid,
            lastNTurns: 6,
            authUser: job.authUser,
            includeThoughts: job.includeThoughts,
          })
          .catch(() => null);
        if (conv && !job.stopPromise && !job.stopController.signal.aborted) {
          if (conv.turns.length >= 2) {
            job.drPlanConfirmed = true;
            job.drConfirmedAt = now - 2_000;
          } else if (conv.turns.length === 1) {
            const t0 = conv.turns[0];
            const t0Text = (t0.assistantMarkdown || "").trim();
            const hasServerPlan =
              Boolean(t0.researchPlan) ||
              (t0Text.length > 0 &&
                t0Text.length < 300 &&
                /research plan|plan to tackle|if you need to update it|make changes|研究计划/i.test(t0Text));
            if (hasServerPlan) {
              const confirmQuery = t0.researchPlan?.confirmQuery || "Start research";
              job.drConfirmQuery = confirmQuery;
              const planLines: string[] = [];
              if (t0.researchPlan?.title) planLines.push(`## ${t0.researchPlan.title}`);
              if (t0.researchPlan?.steps?.length) {
                t0.researchPlan.steps.forEach((s, idx) => {
                  planLines.push(`${idx + 1}. **${s.displayName || `Step ${idx + 1}`}**${s.description ? `: ${s.description}` : ""}`);
                });
              }
              const planMd = planLines.join("\n").trim() || t0Text;
              job.extracted = {
                markdown: planMd,
                plainText: planMd,
                ...(job.includeThoughts && t0.thoughts ? { thoughts: t0.thoughts } : {}),
                codeBlocks: [],
                sources: [],
                images: [],
              };
              await this.syncSessionStore(job);
              if (job.researchPlanAction === "auto_confirm" && action === "poll") {
                let confirmed = (await this.driver.confirmResearchPlan().catch(() => ({ confirmed: false }))).confirmed;
                if (!confirmed) {
                  const submitRes = await this.driver.submitPrompt(confirmQuery).catch(() => null);
                  if (submitRes && !submitRes.gateSnapshot) {
                    confirmed = true;
                  }
                }
                if (job.stopPromise) return job.stopPromise;
                if (confirmed) {
                  job.status = "running";
                  job.stableSince = null;
                  job.startedStreaming = true;
                  job.drPlanConfirmed = true;
                  job.drConfirmedAt = Date.now();
                  // Give Turn 2 ~1.5s to land on Google's backend and immediately try cloud detach!
                  await sleepForPoll(1_500, job.stopController.signal);
                  job.drLastDetachCheckAt = 0;
                  const detachedNow = await this.tryDetachDeepResearchToCloud(job);
                  if (detachedNow) return undefined;
                  if (now < deadline) return;
                  return this.formatSnapshot(job, maxResponseChars);
                }
              }
              job.status = "awaiting_research_plan";
              return this.formatSnapshot(job, maxResponseChars);
            }
          }
        }
      }
    }

    // Once Deep Research Turn 2 ("Start research") is confirmed, verify on Google's cloud via hNvQHb
    // and immediately detach: close the Chrome tab, free the DOM slot, and continue zero-tab polling!
    if (job.feature === "deep_research" && job.drPlanConfirmed && !job.drCloudDetached) {
      const detached = await this.tryDetachDeepResearchToCloud(job);
      if (detached) {
        return undefined;
      }
    }

    const targetIdx = resolveTurnIndex(
      probe,
      job.prevUserCount,
      job.prevResponseCount,
      job.prevLastResponseHtmlLength,
    );
    if (targetIdx !== null) {
      job.turnIndex = targetIdx;
    }

    if (!job.startedStreaming) {
      if (targetIdx !== null || probe.stopVisible || probe.busyVisible) {
        job.startedStreaming = true;
        if (targetIdx !== null) {
          job.lastObservedHash = probe.lastHtmlHash;
          job.lastObservedLength = probe.lastHtmlLength;
        }
      } else if (
        job.lastBanner &&
        job.bannerSince !== null &&
        now - job.bannerSince >= 500
      ) {
        job.uiBanner = job.lastBanner;
        job.status = probe.quotaLimited ? "quota_limited" : "failed";
        await this.finishDomJob(job);
        return this.formatSnapshot(job, maxResponseChars);
      }
    }

    if (job.startedStreaming) {
      const isBusy = probe.stopVisible || probe.busyVisible;
      if (targetIdx === null) {
        job.stableSince = null;
        if (
          !isBusy &&
          job.lastBanner &&
          job.bannerSince !== null &&
          now - job.bannerSince >= 600
        ) {
          job.uiBanner = job.lastBanner;
          job.status = probe.quotaLimited ? "quota_limited" : "failed";
          await this.finishDomJob(job);
          return this.formatSnapshot(job, maxResponseChars);
        }
      } else {
        const hasContentOrActions = probe.lastHtmlNonEmpty || probe.actionBarVisible;
        if (isBusy || probe.lastHtmlHash !== job.lastObservedHash || probe.lastHtmlLength !== job.lastObservedLength) {
          job.lastObservedHash = probe.lastHtmlHash;
          job.lastObservedLength = probe.lastHtmlLength;
          job.stableSince = null;
        } else if (hasContentOrActions) {
          if (job.stableSince === null) {
            job.stableSince = now;
          }
          const nodeQuietMs = now - job.stableSince;
          const domQuietOk =
            probe.quietElapsedMs === undefined || probe.quietElapsedMs >= quiescenceMs * 0.7;

          if (nodeQuietMs >= quiescenceMs && domQuietOk) {
            if (job.stopPromise) return job.stopPromise;
            const wantImages = Boolean(
              job.downloadImagesDir ||
                job.includeImagesInline ||
                job.feature === "create_image",
            );
            const raw = await this.driver.extractRawTurn(targetIdx, {
              includeThoughts: job.includeThoughts,
              extractImages: wantImages,
            });
            if (job.stopPromise) return job.stopPromise;
            job.extracted = finalizeExtraction(raw, job.includeThoughts, job.includeSources);
            job.uiBanner = job.lastBanner ?? undefined;
            if (job.stopPromise || job.stopController.signal.aborted) {
              return job.stopPromise ?? this.formatSnapshot(job, maxResponseChars);
            }

            // Guard against falsely completing on Deep Research Turn 2's async cloud acknowledgement
            // ("Great, I'm on it... You can leave this chat in the meantime.") — immediately detach!
            if (
              job.feature === "deep_research" &&
              job.drPlanConfirmed &&
              !job.drCloudDetached &&
              job.extracted.markdown.length < 400 &&
              /great,\s*i'm on it|ok,\s*starting now|putting your report together|feel free to leave|you can leave this chat|take up to (?:an hour|60 minutes)|as soon as it's ready|starting research|i'll let you know when the research is finished|开始研究|正在研究/i.test(
                job.extracted.markdown,
              )
            ) {
              job.drLastDetachCheckAt = 0;
              job.drConfirmedAt = Math.min(job.drConfirmedAt ?? now, now - 2_000);
              const detached = await this.tryDetachDeepResearchToCloud(job);
              if (detached) {
                return undefined;
              }
              job.stableSince = null;
              return undefined;
            }

            if (job.disposable && !job.remoteConversationId) {
              const latest = await this.driver.inspectSession({ ensureOpen: false }).catch(() => null);
              if (latest) this.observeDomSession(job, latest);
            }

            // Materialize artifacts BEFORE publishing terminal "completed" state & deleting remote chat
            await this.materializeArtifactsOnce(job);
            await this.syncSessionStore(job, true);

            if (job.stopPromise || job.stopController.signal.aborted) {
              return job.stopPromise ?? this.formatSnapshot(job, maxResponseChars);
            }
            job.status = "completed";
            job.updatedAt = Date.now();
            await this.finishDomJob(job);
            return this.formatSnapshot(job, maxResponseChars);
          }
        }
      }
    }

    await this.syncSessionStore(job);
    const phase1StallMs = job.feature === "deep_research" || job.hasFiles ? 90_000 : 45_000;
    const stalledPhase1 = waitMs > 0 && !job.startedStreaming && now >= job.submittedAt + phase1StallMs;
    const cloudTimedOut = Boolean(job.cloudDeadline && now >= job.cloudDeadline);
    if (now >= deadline || stalledPhase1 || cloudTimedOut) {
      if (job.stopPromise || job.stopController.signal.aborted) {
        return job.stopPromise ?? this.formatSnapshot(job, maxResponseChars);
      }
      // Non-blocking or bounded gemini_poll window returns running when streaming;
      // synchronous submitAsk deadline, cloudDeadline expiry, or stalled pre-stream phase1 marks timed_out.
      if (waitMs > 0 || cloudTimedOut) {
        if (targetIdx !== null) {
          const raw = await this.driver.extractRawTurn(targetIdx, {
            includeThoughts: job.includeThoughts,
            extractImages: false,
          });
          if (job.stopPromise || job.stopController.signal.aborted) {
            return job.stopPromise ?? this.formatSnapshot(job, maxResponseChars);
          }
          job.extracted = finalizeExtraction(raw, job.includeThoughts, job.includeSources);
        }
        job.status = timeoutOnDeadline || stalledPhase1 || cloudTimedOut ? "timed_out" : "running";
        if (job.status === "timed_out") {
          if (job.disposable && (probe.stopVisible || probe.busyVisible)) {
            await this.driver.stopGeneration().catch(() => {});
            await this.finishDomJob(job);
          } else if (job.disposable || (!probe.stopVisible && !probe.busyVisible)) {
            await this.finishDomJob(job);
          }
        }
      }
      job.updatedAt = Date.now();
      return this.formatSnapshot(job, maxResponseChars);
    }
  }

  async pollJobs(
    jobIds: readonly string[],
    opts: { waitMs?: number; maxResponseChars?: number } = {},
  ): Promise<JobSnapshot[]> {
    const uniqueIds = Array.from(new Set(jobIds.map((id) => id.trim()).filter(Boolean)));
    const waitMs = Math.max(0, opts.waitMs ?? 0);
    if (waitMs > 0) {
      const pendingFastPromises: Promise<unknown>[] = [];
      for (const id of uniqueIds) {
        const job = this.jobs.get(id);
        if (job?.transport === "fast_rpc" && job.fastPromise && !isTerminalJobStatus(job.status) && job.status !== "timed_out") {
          pendingFastPromises.push(job.fastPromise);
        }
      }
      if (pendingFastPromises.length > 0) {
        await Promise.race([...pendingFastPromises, delay(waitMs)]);
      }
    }
    const results: JobSnapshot[] = [];
    for (const id of uniqueIds) {
      results.push(await this.pollJob(id, { action: "poll", waitMs: 0, maxResponseChars: opts.maxResponseChars }));
    }
    return results;
  }

  async stopJob(requestedJobId?: string): Promise<JobSnapshot> {
    const jobId = requestedJobId ?? this.getActiveJobId() ?? this.getActiveFastJobIds()[0] ?? null;
    if (!jobId) {
      // No tracked job: still attempt direct stop on the page if generating
      const stopRes = await this.driver.stopGeneration();
      const session = await this.driver.inspectSession({ ensureOpen: false });
      const now = Date.now();
      return {
        jobId: "adhoc_stop",
        status: "stopped",
        transport: "dom",
        feature: "default",
        isolation: "session",
        temporaryActive: false,
        conversationId: session.conversationId,
        turnIndex: null,
        startedAt: now,
        updatedAt: now,
        durationMs: 0,
        session,
        response: {
          markdown: "",
          truncated: false,
          totalChars: 0,
          codeBlocks: [],
          sources: [],
          stoppedEarly: stopRes.stopped,
          timedOut: false,
        },
      };
    }

    const job = this.jobs.get(jobId);
    if (!job) {
      throw new Error(`Unknown jobId "${jobId}".`);
    }

    if (job.transport === "fast_rpc") {
      job.stopController.abort();
      await this.driver.cancelFastGenerate?.(job.jobId).catch(() => false);
      if (job.fastPromise) {
        await Promise.race([job.fastPromise, delay(6_000)]);
      }
      if (job.artifactsPromise) {
        await job.artifactsPromise.catch(() => {});
      }
      if (!isTerminalJobStatus(job.status) && job.status !== "timed_out") {
        job.status = "stopped";
        job.updatedAt = Date.now();
      }
      if (job.disposable) {
        await this.finalizeJobCleanup(job);
      } else if (job.sessionKey && job.remoteConversationId && !job.session.conversationId && !job.cleanup.remoteDeleted) {
        // Turn-1 of a brand-new sessionKey cancelled before upsert: clean up remote orphan so it does not leak.
        const rec = await this.cleanupQueue
          .enqueue({
            conversationId: job.remoteConversationId,
            authUser: job.authUser ?? this.driver.config.authUser,
            reason: "session_turn1_stopped",
            ownerType: "job",
            ownerId: job.jobId,
          })
          .catch(() => null);
        if (rec) {
          const out = (await this.drainCleanupQueue(new Set([rec.key])).catch(() => new Map())).get(rec.key);
          if (out) job.cleanup = { policy: job.cleanup.policy, ...out };
        }
      }
      this.activeFastJobIds.delete(job.jobId);
      this.pruneTerminalJobs();
      return this.formatSnapshot(job);
    }

    if (job.stopPromise) {
      return job.stopPromise;
    }

    const prevController = job.stopController;
    job.stopController = new AbortController();
    prevController.abort();
    job.stopPromise = this.runInJobSlot(job.tabSlot, async () => {
      try {
        if (!job.submitted) {
          job.status = "stopped";
          job.updatedAt = Date.now();
          this.releaseLease(job.jobId);
          return this.formatSnapshot(job);
        }
        if (!isTerminalJobStatus(job.status)) {
          const stopRes = await this.driver.stopGeneration();
          if (stopRes.gateSnapshot) {
            job.session = stopRes.gateSnapshot;
            job.status = "gated";
            job.updatedAt = Date.now();
            await this.finishDomJob(job);
            return this.formatSnapshot(job);
          }

          const probe = await this.driver.probeStream().catch(() => null);
          const targetIdx = probe
            ? resolveTurnIndex(
                probe,
                job.prevUserCount,
                job.prevResponseCount,
                job.prevLastResponseHtmlLength,
              )
            : null;
          job.turnIndex = targetIdx;
          if (targetIdx !== null) {
            const raw = await this.driver.extractRawTurn(targetIdx, {
              includeThoughts: job.includeThoughts,
              extractImages: false,
            });
            job.extracted = finalizeExtraction(raw, job.includeThoughts, job.includeSources);
          }

          let postSession = await this.driver.inspectSession({ ensureOpen: false });
          if (stopRes.stopped && postSession.status === "generating") {
            for (let i = 0; i < 3 && postSession.status === "generating"; i++) {
              await delay(350);
              postSession = await this.driver.inspectSession({ ensureOpen: false });
            }
          }
          this.observeDomSession(job, postSession);
          job.updatedAt = Date.now();

          if (isGatedSession(postSession)) {
            job.status = "gated";
            await this.finishDomJob(job);
            return this.formatSnapshot(job);
          }
          if (postSession.status === "generating") {
            if (!stopRes.stopped) {
              job.status = "stopped";
              job.error =
                "No local stop button available (cloud generation may continue in conversation); tab lease released.";
              await this.syncSessionStore(job, true);
              await this.finishDomJob(job);
              return this.formatSnapshot(job);
            }
            // Stop button was clicked, still transitioning — keep lease briefly, pollable via fresh AbortController
            job.error =
              "Stop button was clicked, but Gemini still reports generating. Retry gemini_stop_generation or wait for idle.";
            return this.formatSnapshot(job);
          }

          job.error = undefined;
          job.status = "stopped";
          await this.syncSessionStore(job, true);
          await this.finishDomJob(job);
        }
        this.releaseLease(job.jobId);
        return this.formatSnapshot(job);
      } finally {
        job.stopPromise = null;
      }
    });

    return job.stopPromise;
  }
}
