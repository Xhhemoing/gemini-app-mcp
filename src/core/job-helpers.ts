import { setTimeout as delay } from "node:timers/promises";
import { extractCanonicalConversationId, normalizeConversationId } from "./cleanup-queue.js";
import type { prepareUploadFiles } from "./artifacts.js";
import { stripGeminiCites } from "./markdown.js";
import type { AskOptions, JobStatus } from "./job-manager.js";
import type { CodeBlock, RpcProgressEvent, SessionSnapshot, StreamProbe } from "../types.js";

export const MAX_INLINE_TEXT_FILE_BYTES = 64 * 1024;
export const MAX_INLINE_TEXT_TOTAL_BYTES = 128 * 1024;
export const DEFAULT_INLINE_MAX_RESPONSE_CHARS = 12_000;
export const DEFAULT_SAVED_FILE_PREVIEW_CHARS = 2_500;
export const AUTO_CACHE_THRESHOLD_CHARS = 2_000;

export interface DeepResearchRuntime {
  fastPlanCursor?: {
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
  planConfirmed?: boolean;
  confirmedAt?: number;
  cloudDetached?: boolean;
  lastDetachCheckAt?: number;
  lastPlanCheckAt?: number;
  confirmQuery?: string;
  cloudDeadline?: number;
}

export function isCarbonModelName(model?: string): boolean {
  const trimmed = (model ?? "").trim();
  return /\b(?:carbon|argon|code & complex)\b/i.test(trimmed);
}

export function resolveDefaultMaxResponseChars(
  opts: Pick<AskOptions, "maxResponseChars" | "saveToFile">,
): number {
  if (typeof opts.maxResponseChars === "number") return opts.maxResponseChars;
  return opts.saveToFile ? DEFAULT_SAVED_FILE_PREVIEW_CHARS : DEFAULT_INLINE_MAX_RESPONSE_CHARS;
}

const ASYNC_KICKOFF_PREAMBLE_RE =
  /已解压|启动并行|正在后台|完成后将汇总|稍后将汇总|并行逐模块|正在分析并稍后|i['’]ve unpacked|starting parallel|launched parallel|running in the background|will summarize once|once finished|putting your report together|ok,\s*starting now/i;

const INLINEABLE_TEXT_EXT_RE =
  /\.(?:md|markdown|txt|ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|c|cpp|h|cs|rb|php|swift|kt|sql|vue|svelte|sh|ps1|toml|json|yaml|yml|xml|html|css|log)$/i;

export function isLikelyAsyncKickoffPreamble(markdown: string): boolean {
  const trimmed = markdown.trim();
  if (!trimmed || trimmed.length >= 220) return false;
  return ASYNC_KICKOFF_PREAMBLE_RE.test(trimmed);
}

export function maybeInlineSmallTextFilesForFast(
  prompt: string,
  files: readonly Awaited<ReturnType<typeof prepareUploadFiles>>[number][],
): { prompt: string; remainingFiles: typeof files; inlinedNames: string[] } {
  if (files.length === 0) return { prompt, remainingFiles: files, inlinedNames: [] };
  let totalBytes = 0;
  for (const f of files) {
    if (f.bytes > MAX_INLINE_TEXT_FILE_BYTES) {
      return { prompt, remainingFiles: files, inlinedNames: [] };
    }
    const isCsv =
      /\.csv$|\.tsv$/i.test(f.name) ||
      f.mimeType === "text/csv" ||
      f.mimeType === "text/tab-separated-values";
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

export function requestedConversationId(raw?: string): string | null {
  return extractCanonicalConversationId(raw);
}

export function authUserFromUrl(url: string): string | undefined {
  if (!url.startsWith("https://gemini.google.com/")) return undefined;
  return url.match(/^https:\/\/gemini\.google\.com\/u\/(\d+)\//)?.[1];
}

export function sameAuthUser(a?: string, b?: string): boolean {
  const normA = a && a !== "0" ? a : "0";
  const normB = b && b !== "0" ? b : "0";
  return normA === normB;
}

const ORPHAN_CID_RE = /\s*\[MCP_ORPHAN_CID:([a-zA-Z0-9_-]+)\]/g;
const ORPHAN_AUTH_RE = /\s*\[MCP_ORPHAN_AUTH_USER:(\d+)\]/g;

export function extractOrphanMarkers(rawMessage: string): {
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

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const FAST_CODE_MARKER_RE = /```([a-zA-Z0-9_+#.-]+)\?code_(?:reference|stdout)&code_event_index=\d+/g;
const FENCED_CODE_BLOCK_RE = /```([a-zA-Z0-9_+#.-]*)\n([\s\S]*?)```/g;

export function cleanFastMarkdown(rawText: string): string {
  return stripGeminiCites(rawText.replace(FAST_CODE_MARKER_RE, "```$1")).trim();
}

export function classifyFastFallbackReason(msg: string): string | null {
  if (msg.includes("FAST_PATH_SKIP:")) return "FAST_PATH_SKIP";
  if (msg.includes("FAST_MODEL_UNSUPPORTED:")) return "FAST_MODEL_UNSUPPORTED";
  if (msg.includes("FAST_UPLOAD_FALLBACK:")) return "FAST_UPLOAD_FALLBACK";
  if (msg.includes("FAST_PROTOCOL_MISMATCH:")) return "FAST_PROTOCOL_MISMATCH";
  if (msg.includes("FAST_TRANSPORT_UNAVAILABLE:")) return "FAST_TRANSPORT_UNAVAILABLE";
  if (msg.includes("CURSOR_STALE:")) return "CURSOR_STALE";
  if (/Unknown extension RPC method.*"fast_generate"/i.test(msg)) return "FAST_RPC_UNSUPPORTED";
  return null;
}

export function extractCodeBlocksFromMarkdown(md: string): CodeBlock[] {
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

export function isTerminalJobStatus(status: JobStatus): boolean {
  return (
    status === "completed" ||
    status === "stopped" ||
    status === "quota_limited" ||
    status === "failed"
  );
}

export function isPollReady(status: JobStatus): boolean {
  return (
    isTerminalJobStatus(status) ||
    status === "awaiting_research_plan" ||
    status === "timed_out" ||
    status === "gated"
  );
}

export function isGatedSession(session: SessionSnapshot): boolean {
  return (
    session.status === "needs_login" ||
    session.status === "needs_human_verification" ||
    session.status === "disconnected"
  );
}

export function resolveTurnIndex(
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

export async function sleepForPoll(ms: number, signal: AbortSignal): Promise<void> {
  try {
    await delay(ms, undefined, { signal });
  } catch (err) {
    if (!signal.aborted) throw err;
  }
}

export function isActionCardConfirmationText(markdown: string): boolean {
  const text = (markdown || "").trim();
  if (!text) return false;
  const stripped = text
    .replace(/```[\s\S]*?```/g, "")
    .replace(/`[^`\n]+`/g, "")
    .replace(/^\s*>.*$/gm, "")
    .replace(
      /["'“”](?:this action has been flagged as potentially unsafe|are you sure you want to proceed with this action\??|是否确定要继续执行此操作|此操作已被标记为可能不安全)["'“”]/gi,
      "",
    )
    .trim();
  if (!stripped) return false;
  const tail = stripped.slice(-1200);
  if (/googleusercontent\.com\/action_card_content\//i.test(tail)) return true;
  if (/this action has been flagged as potentially unsafe/i.test(tail)) return true;
  if (
    /are you sure you want to proceed with this action\?/i.test(tail) &&
    /(?:don['’]?t allow|waiting for your input|run command|review risks|potentially unsafe)/i.test(tail)
  ) {
    return true;
  }
  if (/(?:是否确定要继续执行此操作|此操作已被标记为可能不安全)/i.test(tail)) return true;
  return false;
}

export async function waitForFastPoll(
  settled: Promise<unknown>,
  waitMs: number,
  signal?: AbortSignal,
): Promise<void> {
  const timer = new AbortController();
  const cancelTimer = () => timer.abort();
  signal?.addEventListener("abort", cancelTimer, { once: true });
  try {
    if (!signal?.aborted) await Promise.race([settled, sleepForPoll(waitMs, timer.signal)]);
  } finally {
    cancelTimer();
    signal?.removeEventListener("abort", cancelTimer);
  }
}
