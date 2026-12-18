import type { CompiledPrismReceipt } from "./receipt-compiler.js";
import type {
  CanvasArtifact,
  CodeBlock,
  FailedImageArtifact,
  GeminiFeature,
  IsolationMode,
  RpcProgressEvent,
  SavedImageArtifact,
  SessionSnapshot,
  SourceLink,
} from "../types.js";
import type { CrossReviewState } from "./cross-review.js";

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
  skipAutoCache?: boolean;
  timeoutMs?: number;
  syncWaitCapMs?: number;
  crossReview?: boolean;
  explicitCrossReview?: boolean;
  crossReviewPriority?: number;
  compactCrossReview?: boolean;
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

export type CleanupPolicy = "auto_delete" | "keep" | "session_ttl" | "unmanaged";
export interface JobCleanup {
  policy: CleanupPolicy;
  remoteDeleted: boolean;
  queued?: boolean;
  error?: string;
}

export interface SessionDeletion {
  deleted: boolean;
  remoteDeleted: boolean;
  queued?: boolean;
  skippedReason?: "active_job" | "user_bound";
}

export interface ConversationReference {
  sessionKey?: string;
  conversationId?: string | null;
  authUser?: string;
}

export interface JobSnapshot {
  jobId: string;
  recoveryHandle?: string;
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
  actionCardRequired?: { url: string | null; message: string };
  crossReview?: CrossReviewState;
  session: SessionSnapshot;
  cleanup?: JobCleanup;
  response?: {
    markdown: string;
    plainText?: string;
    truncated: boolean;
    totalChars: number;
    outline?: string[];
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
    receipt?: Omit<CompiledPrismReceipt, "text" | "truncated" | "totalChars">;
  };
  error?: string;
}
