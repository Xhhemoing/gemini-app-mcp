export type SessionStatus =
  | "ready"
  | "generating"
  | "awaiting_research_plan"
  | "quota_limited"
  | "needs_login"
  | "needs_human_verification"
  | "disconnected"
  | "error";

export type ConnectionMode = "extension" | "cdp" | "persistent_profile";

export type DriverKind = "playwright" | "extension";

export type BrowserChannel = "chrome" | "msedge" | "chromium";

export type GeminiFeature = "default" | "deep_research" | "create_image" | "canvas";

export type IsolationMode = "temporary" | "session";

export interface SessionSnapshot {
  status: SessionStatus;
  url: string;
  conversationId: string | null;
  title: string | null;
  currentModel: string | null;
  connectionMode: ConnectionMode;
  temporaryActive?: boolean;
  isolatedTabId?: number;
  actionRequired?: string;
  errorDetail?: string;
}

export interface CodeBlock {
  language: string;
  code: string;
}

export interface SourceLink {
  title: string;
  url: string;
  domain: string;
}

export interface CanvasArtifact {
  title: string;
  content: string;
  language?: string;
}

export interface ExtractedImageRaw {
  url: string;
  alt?: string;
  width: number;
  height: number;
  mimeType?: string;
  base64?: string;
  extractionError?: string;
}

export interface SavedImageArtifact {
  path: string;
  mimeType: string;
  bytes: number;
  width: number;
  height: number;
  alt?: string;
}

export interface FailedImageArtifact {
  url: string;
  reason: string;
}

export interface RawDomResponseExtraction {
  cleanedHtml: string;
  plainText: string;
  thoughts?: string;
  codeBlocks: CodeBlock[];
  sources?: SourceLink[];
  canvas?: CanvasArtifact;
  images?: ExtractedImageRaw[];
}

export interface ExtractedResponse {
  markdown: string;
  plainText: string;
  thoughts?: string;
  codeBlocks: CodeBlock[];
  sources: SourceLink[];
  canvas?: CanvasArtifact;
  images: ExtractedImageRaw[];
}

export interface SendMessageResponse extends ExtractedResponse {
  stoppedEarly: boolean;
  timedOut: boolean;
  durationMs: number;
  uiBanner?: string;
}

export interface ConversationTurn {
  index: number;
  userText: string;
  assistantMarkdown: string;
  assistantPlainText: string;
  thoughts?: string;
  codeBlocks: CodeBlock[];
  sources?: SourceLink[];
}

export interface ConversationSummary {
  id: string;
  title: string;
  url: string;
  pinned: boolean;
  active: boolean;
}

export interface ModelOption {
  label: string;
  description?: string;
  selected: boolean;
  disabled: boolean;
}

export interface GemSummary {
  id: string;
  name: string;
  description?: string;
  prompt?: string | null;
  predefined: boolean;
}

export interface RpcProgressEvent {
  stage: string;
  textChars?: number;
  thoughtChars?: number;
  textDelta?: string;
  text?: string;
  elapsedMs?: number;
  cid?: string;
  authUser?: string;
  keepalive?: boolean;
}

export interface UsageWindowPace {
  actualPercent: number;
  expectedPercent: number | null;
  deltaPercent: number | null;
  paceRatio: number | null;
  elapsedSeconds: number | null;
  remainingSeconds: number | null;
  windowStartAt: string | null;
  windowExpired: boolean;
  safeHourlyBudgetPct: number | null;
  status: "under" | "on_pace" | "ahead" | "critical" | "unknown";
}

export interface UsageWindow {
  name: string;
  poolType: string;
  percentUsed: number;
  percentUsedExact?: number;
  resetsAt?: string;
  spanSeconds: number;
  pace?: UsageWindowPace;
}

export interface UsageSnapshot {
  ok: boolean;
  subscriptionTier?: string | null;
  accountIdentity?: string;
  windows: UsageWindow[];
  overageCreditsRemaining?: number;
  useOverageAiCredits?: boolean;
  fetchedAt: number;
  cached?: boolean;
  error?: string;
}

export interface PreparedUploadFile {
  name: string;
  path: string;
  mimeType: string;
  bytes: number;
  /** Empty string when bytes > INLINE_BASE64_THRESHOLD_BYTES; streamed via bridge HTTP blob endpoint. */
  base64: string;
}

export interface StreamProbe {
  userCount: number;
  responseCount: number;
  stopVisible: boolean;
  busyVisible: boolean;
  actionBarVisible: boolean;
  researchPlanVisible: boolean;
  lastHtmlLength: number;
  lastHtmlHash: string;
  lastHtmlNonEmpty: boolean;
  bannerText: string | null;
  quotaLimited: boolean;
  quietElapsedMs?: number;
}

export interface AppConfig {
  driver: DriverKind;
  legacyDomTools?: boolean;
  appUrl: string;
  authUser?: string;
  authUserPool?: string[];
  primarySlot?: string;
  userDataDir: string;
  cdpUrl?: string;
  browserChannel: BrowserChannel;
  headless: boolean;
  allowLocalUrl: boolean;
  quiescenceMs: number;
  debug: boolean;
  extensionPort: number;
  extensionToken?: string;
  extensionId?: string;
  extensionAllowedTestOrigin?: string;
  bridgeConfigPath: string;
  sessionsPath: string;
  cleanupQueuePath: string;
  sessionTtlMs: number;
  outputRoot?: string;
}
