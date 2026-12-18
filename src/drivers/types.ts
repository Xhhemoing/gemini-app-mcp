import type {
  AppConfig,
  CanvasArtifact,
  ConnectionMode,
  ConversationSummary,
  ExtractedImageRaw,
  GemSummary,
  GeminiFeature,
  ModelOption,
  PreparedUploadFile,
  RawDomResponseExtraction,
  RpcProgressEvent,
  SessionSnapshot,
  SourceLink,
  StreamProbe,
  UsageSnapshot,
} from "../types.js";

export interface RawConversationTurn {
  index: number;
  userText: string;
  raw: RawDomResponseExtraction;
}

export interface SubmitPromptResult {
  prevUserCount: number;
  prevResponseCount: number;
  prevLastResponseHtmlLength: number;
  gateSnapshot?: SessionSnapshot;
}

export interface FastGenerateParams {
  jobId?: string;
  prompt: string;
  feature?: GeminiFeature;
  model?: string;
  gemId?: string;
  notebookIds?: string[];
  temporary?: boolean;
  researchPlanAction?: "auto_confirm" | "pause";
  confirmResearchPlan?: boolean;
  files?: PreparedUploadFile[];
  fetchImages?: boolean;
  deferTemporaryDelete?: boolean;
  conversationId?: string;
  responseId?: string;
  choiceId?: string;
  authUser?: string;
  timeoutMs?: number;
  onProgress?: (progress: RpcProgressEvent) => void;
}

export interface FastResearchPlan {
  title: string;
  steps: Array<{ type: number; displayName: string; description: string }>;
  timeEstimation?: string;
  confirmLabel: string;
  confirmQuery: string;
}

export interface FastGenerateResult {
  text: string;
  thoughts?: string;
  sources?: SourceLink[];
  canvas?: CanvasArtifact;
  images?: ExtractedImageRaw[];
  awaitingResearchPlan?: boolean;
  researchPlan?: FastResearchPlan;
  confirmQuery?: string;
  requestedModel?: string | null;
  reportedModel: string | null;
  modelDowngraded?: boolean;
  conversationId: string | null;
  remoteConversationId?: string | null;
  authUser?: string;
  accountIdentity?: string;
  temporaryDeleteError?: string;
  orphanConversationIds?: string[];
  responseId?: string | null;
  choiceId?: string | null;
  temporaryActive: boolean;
  partial?: boolean;
  partialTimeoutReason?: string;
  url: string;
}

export interface FastConversationTurn {
  index: number;
  userText: string;
  assistantMarkdown: string;
  assistantPlainText: string;
  thoughts?: string;
  sources?: SourceLink[];
  canvas?: CanvasArtifact;
  researchPlan?: FastResearchPlan;
  rid?: string | null;
  rcid?: string | null;
}

export interface FastGetConversationResult {
  conversationId: string;
  url: string;
  title: string | null;
  inProgress: boolean;
  turns: FastConversationTurn[];
}

export interface DeleteConversationsResult {
  deleted: string[];
  failed: Array<{ id: string; error: string }>;
  notFound?: string[];
  unsupported?: boolean;
}

export interface GeminiNotebookSummary {
  id: string;
  displayName: string;
  updatedAt?: string;
  sourceCount?: number;
}

export interface GeminiScheduledTask {
  id: string;
  title: string;
  prompt: string;
  status: string;
  conversationId?: string;
  modelId?: string;
  createdAt?: string;
  nextRunAt?: string;
  schedule?: {
    times?: string[];
    daysOfWeek?: number[];
    daysOfMonth?: number[];
    repeatCount?: number;
    every?: number;
    unit?: string;
    startDate?: string;
    endDate?: string;
    timeZone?: string;
  };
}

export interface ManageTaskParams {
  action: "list" | "get" | "create" | "update" | "pause" | "resume" | "confirm" | "delete";
  taskId?: string;
  prompt?: string;
  title?: string;
  hour?: number;
  minute?: number;
  every?: number;
  unit?: "day" | "week" | "month" | "year";
  daysOfWeek?: number[];
  repeatCount?: number;
  timeZone?: string;
  model?: string;
  languageCode?: string;
  autoConfirm?: boolean;
  conversationId?: string;
  authUser?: string;
}

export interface GeminiDriver {
  readonly connectionMode: ConnectionMode;
  readonly config: AppConfig;

  start(): Promise<void>;
  isConnected(): boolean;
  withDomLock<T>(fn: () => Promise<T>): Promise<T>;

  ensureReady(opts?: {
    navigateIfNeeded?: boolean;
    bringToFront?: boolean;
    authUser?: string;
    forceReload?: boolean;
  }): Promise<void>;
  inspectSession(opts?: { ensureOpen?: boolean; bringToFront?: boolean }): Promise<SessionSnapshot>;

  startNewChat(opts?: {
    temporary?: boolean;
    authUser?: string;
  }): Promise<{ temporaryActive: boolean; gateSnapshot?: SessionSnapshot }>;
  openConversation(
    idOrUrl: string,
    opts?: { authUser?: string },
  ): Promise<{ id: string; gateSnapshot?: SessionSnapshot }>;
  listConversations(opts: {
    limit: number;
    query?: string;
    authUser?: string;
    fastOnly?: boolean;
  }): Promise<{ conversations: ConversationSummary[]; gateSnapshot?: SessionSnapshot }>;

  listModels(opts?: {
    authUser?: string;
    forceRefresh?: boolean;
    fastOnly?: boolean;
  }): Promise<{
    currentModel: string | null;
    models: ModelOption[];
    gateSnapshot?: SessionSnapshot;
  }>;
  selectModel(model: string): Promise<{
    previousModel: string | null;
    selectedModel: string;
    gateSnapshot?: SessionSnapshot;
  }>;
  setFeature(feature: GeminiFeature): Promise<{ gateSnapshot?: SessionSnapshot }>;

  uploadFiles(files: PreparedUploadFile[]): Promise<{ gateSnapshot?: SessionSnapshot }>;
  submitPrompt(prompt: string): Promise<SubmitPromptResult>;
  confirmResearchPlan(): Promise<{ confirmed: boolean; gateSnapshot?: SessionSnapshot }>;
  stopGeneration(): Promise<{ stopped: boolean; gateSnapshot?: SessionSnapshot }>;

  probeStream(): Promise<StreamProbe>;
  pollTurnState(): Promise<{ session: SessionSnapshot; probe?: StreamProbe }>;
  extractRawTurn(
    index: number,
    opts: { includeThoughts: boolean; extractImages: boolean },
  ): Promise<RawDomResponseExtraction>;
  extractRawConversation(opts: {
    lastNTurns: number;
    includeThoughts: boolean;
  }): Promise<RawConversationTurn[]>;
  captureScreenshot(opts: {
    fullPage?: boolean;
    activateIfNeeded?: boolean;
  }): Promise<Buffer>;

  getDiagnostics(): Record<string, unknown>;
  getUsage?(opts?: { authUser?: string; forceRefresh?: boolean }): Promise<UsageSnapshot>;
  listGems?(opts?: { includeHidden?: boolean; authUser?: string }): Promise<{ gems: GemSummary[] }>;
  listNotebooks?(opts?: { authUser?: string }): Promise<{ notebooks: GeminiNotebookSummary[] }>;
  manageTask?(opts: ManageTaskParams): Promise<{
    ok?: boolean;
    action?: string;
    taskId?: string;
    tasks?: GeminiScheduledTask[];
    maxRunningTasks?: number;
    task?: GeminiScheduledTask | null;
    raw?: unknown;
  }>;
  fastGenerate?(opts: FastGenerateParams): Promise<FastGenerateResult>;
  fastGetConversation?(opts: {
    conversationId: string;
    lastNTurns: number;
    includeThoughts: boolean;
    authUser?: string;
  }): Promise<FastGetConversationResult>;
  cancelFastGenerate?(jobId: string): Promise<boolean>;
  deleteConversations?(conversationIds: string[], opts?: { authUser?: string }): Promise<DeleteConversationsResult>;
  onConnected?(listener: () => void): () => void;
  onAccountPrefs?(listener: (prefs: { primarySlot?: string | null; authUserPool?: string[] }) => void): () => void;
  syncAccountPrefs?(prefs: { primarySlot?: string | null; authUserPool?: string[] }): void;
  supportsTabSlots?(): boolean;
  runInTabSlot?<T>(slot: string, fn: () => Promise<T>): Promise<T>;
  releaseTabSlotMutex?(slot: string): void;
  closeTabSlot?(slot: string): Promise<void>;
  closeManagedTab?(): Promise<void>;
  shutdown(): Promise<void>;
}
