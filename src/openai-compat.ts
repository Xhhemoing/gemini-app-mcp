import crypto from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { JobManager, JobSnapshot } from "./core/job-manager.js";
import { applyAskPreset, isAskPreset, type AskPreset } from "./core/presets.js";
import type { ExtensionDriver } from "./drivers/extension-driver.js";
import type { RpcProgressEvent } from "./types.js";

const MAX_BODY_BYTES = 20 * 1024 * 1024; // 20 MiB (supports multi-screenshot Base64 vision requests)
const MAX_INLINE_IMAGES = 10;
const BODY_READ_TIMEOUT_MS = 15_000;
const STREAM_KEEPALIVE_MS = 10_000;
const STREAM_CHUNK_CHARS = 1200;

export interface OpenAiModelSpec {
  id: string;
  model?: string;
  crossReview: boolean;
  briefMode?: boolean;
  preset?: AskPreset;
  notebookIds?: string[];
  authUser?: string;
  defaultTimeoutMs: number;
  description: string;
}

export const STATIC_OPENAI_MODELS: readonly OpenAiModelSpec[] = [
  {
    id: "gemini-fast",
    model: "Neon",
    crossReview: false,
    defaultTimeoutMs: 180_000,
    description: "Single-pass Gemini Neon High (fast daily lookup preset, target <60s).",
  },
  {
    id: "gemini-neon",
    model: "Neon",
    crossReview: false,
    defaultTimeoutMs: 180_000,
    description: "Alias for single-pass Gemini Neon High.",
  },
  {
    id: "gemini-carbon",
    model: "Carbon",
    crossReview: false,
    defaultTimeoutMs: 420_000,
    description: "Single-pass Gemini Carbon High (deep reasoning).",
  },
  {
    id: "gemini-council",
    model: undefined,
    crossReview: true,
    defaultTimeoutMs: 420_000,
    description: "Built-in Dual-Model Cross-Review (Carbon High || Neon High blind parallel -> mutual critique).",
  },
  {
    id: "gemini-council-brief",
    model: undefined,
    crossReview: true,
    briefMode: true,
    defaultTimeoutMs: 420_000,
    description: "Dual-Model Cross-Review returning a compact executive verdict (anti-context-bloat; pair with save_to_file for full report).",
  },
  {
    id: "gemini-imagen",
    model: "Neon",
    crossReview: false,
    defaultTimeoutMs: 180_000,
    description: "Zero-tab Gemini image generation model (use with POST /v1/images/generations).",
  },
  {
    id: "gemini-preset:vision_audit",
    model: "Neon",
    crossReview: false,
    preset: "vision_audit",
    defaultTimeoutMs: 180_000,
    description: "Fast single-pass Neon multimodal visual defect audit preset (supports Base64 image_url).",
  },
  {
    id: "gemini-preset:security_audit",
    model: undefined,
    crossReview: true,
    preset: "security_audit",
    defaultTimeoutMs: 420_000,
    description: "Dual-Model Carbon+Neon P0/P1 security & concurrency red-team audit preset.",
  },
  {
    id: "gemini-preset:arch_decision",
    model: undefined,
    crossReview: true,
    preset: "arch_decision",
    defaultTimeoutMs: 420_000,
    description: "Dual-Model Carbon+Neon executive verdict, tradeoff matrix & No-Gos architecture preset.",
  },
];

export function resolveOpenAiModelSpec(rawModel?: string): OpenAiModelSpec {
  const name = (rawModel || "gemini-fast").trim();
  const lower = name.toLowerCase();

  if (lower.startsWith("gemini-preset:")) {
    const presetName = lower.slice("gemini-preset:".length).trim();
    if (isAskPreset(presetName)) {
      const matched = STATIC_OPENAI_MODELS.find((m) => m.preset === presetName);
      if (matched) return matched;
    }
    throw Object.assign(
      new Error(`Unknown gemini preset "${presetName}". Supported: vision_audit, security_audit, arch_decision.`),
      { statusCode: 400 },
    );
  }

  if (lower.startsWith("gemini-notebook:")) {
    let rest = name.slice("gemini-notebook:".length);
    let pinnedAuthUser: string | undefined;
    const slotMatch = rest.match(/^u(\d+):(.+)$/i);
    if (slotMatch) {
      pinnedAuthUser = slotMatch[1];
      rest = slotMatch[2];
    }
    const ids = rest
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 5);
    return {
      id: name,
      model: "Carbon",
      crossReview: false,
      ...(ids.length > 0 ? { notebookIds: ids } : {}),
      ...(pinnedAuthUser ? { authUser: pinnedAuthUser } : {}),
      defaultTimeoutMs: 420_000,
      description: "NotebookLM grounded Gemini Carbon session.",
    };
  }

  if (lower === "gemini-fast" || lower === "fast" || lower === "gemini-neon" || lower === "neon") {
    return STATIC_OPENAI_MODELS[0];
  }
  if (lower === "gemini-carbon" || lower === "carbon" || lower === "gemini-pro") {
    return STATIC_OPENAI_MODELS[2];
  }
  if (lower === "gemini-council-brief" || lower === "council-brief") {
    return STATIC_OPENAI_MODELS[4];
  }
  if (lower === "gemini-council" || lower === "council" || lower === "auto" || lower === "gemini-auto" || lower === "dual") {
    return STATIC_OPENAI_MODELS[3];
  }
  if (lower === "gemini-imagen" || lower === "imagen") {
    return STATIC_OPENAI_MODELS[5];
  }
  // Pass through any explicit Gemini model label safely without silently breaking custom labels.
  return {
    id: name,
    model: name,
    crossReview: false,
    defaultTimeoutMs: 240_000,
    description: `Custom Gemini model route (${name}).`,
  };
}

export interface OpenAiChatMessage {
  role?: string;
  content?: unknown;
}

export function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      parts.push(part);
    } else if (part && typeof part === "object") {
      const rec = part as Record<string, unknown>;
      if (rec.type === "text" && typeof rec.text === "string") {
        parts.push(rec.text);
      } else if (typeof rec.input_text === "string") {
        parts.push(rec.input_text);
      }
    }
  }
  return parts.join("\n");
}

export function formatOpenAiMessagesToPrompt(messages: readonly OpenAiChatMessage[]): string {
  const systemBlocks: string[] = [];
  const turns: Array<{ role: string; text: string }> = [];

  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    if (msg.role !== undefined && typeof msg.role !== "string") {
      throw Object.assign(new Error("Each message `role` must be a string."), { statusCode: 400 });
    }
    const role = (msg.role || "user").trim().toLowerCase();
    const text = extractMessageText(msg.content).trim();
    if (!text) continue;
    if (role === "system" || role === "developer") {
      systemBlocks.push(text);
    } else {
      turns.push({ role, text });
    }
  }

  if (turns.length === 0) {
    return systemBlocks.join("\n\n").trim();
  }

  // Single user message with optional system prompt: keep prompt natural and clean.
  if (turns.length === 1 && turns[0].role === "user") {
    return systemBlocks.length > 0
      ? `[System Instructions]\n${systemBlocks.join("\n\n")}\n\n[User]\n${turns[0].text}`
      : turns[0].text;
  }

  const sections: string[] = [];
  if (systemBlocks.length > 0) {
    sections.push(`[System Instructions]\n${systemBlocks.join("\n\n")}`);
  }
  for (const turn of turns) {
    const label = turn.role === "assistant" ? "Assistant" : turn.role === "tool" ? "Tool" : "User";
    sections.push(`[${label}]\n${turn.text}`);
  }
  return sections.join("\n\n");
}

export interface ExtractedInlineImage {
  mimeType: string;
  ext: string;
  data: Buffer;
}

const DATA_IMAGE_URI_RE = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]+)$/i;

export function extractMultimodalPayload(messages: readonly OpenAiChatMessage[]): {
  prompt: string;
  images: ExtractedInlineImage[];
} {
  const prompt = formatOpenAiMessagesToPrompt(messages);
  const images: ExtractedInlineImage[] = [];

  for (const msg of messages) {
    if (!msg || typeof msg !== "object" || !Array.isArray(msg.content)) continue;
    for (const part of msg.content) {
      if (!part || typeof part !== "object") continue;
      const rec = part as Record<string, unknown>;
      if (rec.type !== "image_url" && rec.type !== "input_image") continue;
      const rawUrl =
        typeof rec.image_url === "string"
          ? rec.image_url
          : rec.image_url && typeof rec.image_url === "object" && typeof (rec.image_url as Record<string, unknown>).url === "string"
            ? ((rec.image_url as Record<string, unknown>).url as string)
            : typeof rec.url === "string"
              ? rec.url
              : "";
      const trimmed = rawUrl.trim();
      if (!trimmed) {
        throw Object.assign(new Error("Empty `image_url` in multimodal message."), { statusCode: 400 });
      }
      if (/^file:/i.test(trimmed)) {
        throw Object.assign(
          new Error("Local `file://` URLs are rejected on the HTTP gateway for security. Encode images as `data:image/<type>;base64,...`."),
          { statusCode: 400 },
        );
      }
      if (/^https?:/i.test(trimmed)) {
        throw Object.assign(
          new Error("Remote `http(s)://` image URLs are rejected to prevent SSRF. Encode images as `data:image/<type>;base64,...`."),
          { statusCode: 400 },
        );
      }
      const match = trimmed.match(DATA_IMAGE_URI_RE);
      if (!match) {
        throw Object.assign(
          new Error("Unsupported `image_url` format. Only `data:image/(png|jpeg|webp);base64,...` is allowed."),
          { statusCode: 400 },
        );
      }
      if (images.length >= MAX_INLINE_IMAGES) {
        throw Object.assign(
          new Error(`Too many inline images (max ${MAX_INLINE_IMAGES}).`),
          { statusCode: 400 },
        );
      }
      const subtype = match[1].toLowerCase();
      const mimeType = subtype === "jpg" ? "image/jpeg" : `image/${subtype}`;
      const ext = subtype === "jpeg" ? "jpg" : subtype;
      const b64Clean = match[2].replace(/\s+/g, "");
      const data = Buffer.from(b64Clean, "base64");
      if (data.length === 0) {
        throw Object.assign(new Error("Decoded base64 image payload is empty."), { statusCode: 400 });
      }
      images.push({ mimeType, ext, data });
    }
  }

  return { prompt, images };
}

export function closeUnbalancedCodeFence(text: string): string {
  const matches = text.match(/^```/gm);
  if (matches && matches.length % 2 === 1) {
    return `${text}\n\`\`\``;
  }
  return text;
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

function safeWriteSse(res: ServerResponse, chunk: string): boolean {
  if (res.writableEnded || res.destroyed) return false;
  res.write(chunk);
  return true;
}

function safeEndSse(res: ServerResponse): void {
  if (!res.writableEnded && !res.destroyed) {
    res.end();
  }
}

function sendOpenAiError(
  res: ServerResponse,
  status: number,
  message: string,
  type = "invalid_request_error",
  code: string | null = null,
): void {
  sendJson(res, status, {
    error: { message, type, param: null, code },
  });
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    req.destroy(new Error("Request body read timed out."));
  }, BODY_READ_TIMEOUT_MS);
  try {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_BODY_BYTES) {
        throw Object.assign(new Error(`Request body exceeds ${MAX_BODY_BYTES} bytes.`), { statusCode: 413 });
      }
      chunks.push(buf);
    }
  } catch (err) {
    if (timedOut) {
      throw Object.assign(new Error(`Request body read timed out after ${BODY_READ_TIMEOUT_MS}ms.`), { statusCode: 408 });
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) {
    throw Object.assign(new Error("Empty JSON request body."), { statusCode: 400 });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw Object.assign(new Error("Malformed JSON request body."), { statusCode: 400 });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw Object.assign(new Error("JSON request body must be an object."), { statusCode: 400 });
  }
  return parsed as Record<string, unknown>;
}

function isTerminalJobStatus(status?: JobSnapshot["status"]): boolean {
  return (
    status === "completed" ||
    status === "stopped" ||
    status === "timed_out" ||
    status === "quota_limited" ||
    status === "gated" ||
    status === "failed"
  );
}

function mapJobFailureStatus(job?: JobSnapshot): { status: number; type: string; code: string; message: string } {
  const status = job?.status;
  const detail = job?.error || job?.session?.errorDetail || `Gemini job ended with status "${status ?? "unknown"}".`;
  if (status === "quota_limited") {
    return { status: 429, type: "rate_limit_error", code: "rate_limit_exceeded", message: detail };
  }
  if (status === "timed_out") {
    return { status: 504, type: "timeout_error", code: "timeout", message: detail };
  }
  if (status === "gated" || /not connected|disconnected/i.test(detail)) {
    return { status: 503, type: "service_unavailable", code: "extension_unavailable", message: detail };
  }
  return { status: 500, type: "server_error", code: "internal_error", message: detail };
}

export function createOpenAiCompatHandler(
  driver: ExtensionDriver,
  jobManager: JobManager,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const urlObj = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = urlObj.pathname;

    if (pathname === "/v1/jobs/wait") {
      if (req.method !== "GET") {
        res.writeHead(405, { Allow: "GET" }).end();
        return;
      }
      const rawIds = (urlObj.searchParams.get("ids") || urlObj.searchParams.get("id") || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (rawIds.length === 0 || rawIds.length > 32) {
        sendOpenAiError(res, 400, "Query parameter 'ids' must contain 1 to 32 jobIds.", "invalid_request_error", "invalid_ids");
        return;
      }
      const rawTimeout = Number(urlObj.searchParams.get("timeoutMs") || "480000");
      const timeoutMs = Number.isFinite(rawTimeout)
        ? Math.max(1_000, Math.min(7_200_000, Math.floor(rawTimeout)))
        : 480_000;
      const rawMaxChars = urlObj.searchParams.get("maxResponseChars");
      const maxResponseChars =
        rawMaxChars !== null && Number.isFinite(Number(rawMaxChars))
          ? Math.max(200, Math.min(500_000, Math.floor(Number(rawMaxChars))))
          : undefined;
      const waitAbort = new AbortController();
      let closed = false;
      res.once("close", () => {
        if (!res.writableEnded) {
          closed = true;
          waitAbort.abort();
        }
      });
      try {
        const outcome = await jobManager.waitForJobs(rawIds, {
          timeoutMs,
          ...(maxResponseChars !== undefined ? { maxResponseChars } : {}),
          signal: waitAbort.signal,
        });
        if (closed || res.destroyed) return;
        const allOk = outcome.jobs.every(
          (j) => j.status === "completed" || j.status === "awaiting_research_plan",
        );
        sendJson(res, 200, {
          ok: outcome.allSettled && allOk,
          allSettled: outcome.allSettled,
          jobs: outcome.jobs,
        });
      } catch (err) {
        if (closed || res.destroyed) return;
        const msg = err instanceof Error ? err.message : String(err);
        const status = /unknown jobid/i.test(msg) ? 404 : 400;
        sendOpenAiError(res, status, msg, "invalid_request_error", status === 404 ? "job_not_found" : "wait_failed");
      }
      return;
    }

    if (pathname === "/v1/models") {
      if (req.method !== "GET") {
        res.writeHead(405, { Allow: "GET" }).end();
        return;
      }
      const created = Math.floor(Date.now() / 1000);
      const items = STATIC_OPENAI_MODELS.map((m) => ({
        id: m.id,
        object: "model",
        created,
        owned_by: "gemini-app-mcp",
        description: m.description,
      }));
      const includeNotebooks =
        urlObj.searchParams.get("include_notebooks") === "1" ||
        urlObj.searchParams.get("include_notebooks") === "true";
      if (
        includeNotebooks &&
        typeof driver.listNotebooks === "function" &&
        (typeof driver.getDiagnostics !== "function" || driver.getDiagnostics().extensionConnected !== false)
      ) {
        const queryAuthUser = urlObj.searchParams.get("auth_user") || undefined;
        const resolvedAuthUser =
          queryAuthUser && /^\d+$/.test(queryAuthUser)
            ? queryAuthUser
            : typeof driver.config?.authUser === "string" && /^\d+$/.test(driver.config.authUser)
              ? driver.config.authUser
              : undefined;
        try {
          const nbRes = await driver.listNotebooks({
            ...(resolvedAuthUser ? { authUser: resolvedAuthUser } : {}),
          });
          for (const nb of nbRes.notebooks ?? []) {
            if (!nb?.id) continue;
            const modelId = resolvedAuthUser
              ? `gemini-notebook:u${resolvedAuthUser}:${nb.id}`
              : `gemini-notebook:${nb.id}`;
            items.push({
              id: modelId,
              object: "model",
              created,
              owned_by: "notebooklm",
              description: `NotebookLM grounded model: ${nb.displayName || nb.id}`,
            });
          }
        } catch {
          // Non-fatal: still return static models if notebook discovery fails.
        }
      }
      sendJson(res, 200, { object: "list", data: items });
      return;
    }

    if (pathname === "/v1/images/generations") {
      if (req.method !== "POST") {
        res.writeHead(405, { Allow: "POST" }).end();
        return;
      }
      let imgBody: Record<string, unknown>;
      try {
        imgBody = await readJsonBody(req);
      } catch (err) {
        const status = (err as { statusCode?: number })?.statusCode ?? 400;
        sendOpenAiError(res, status, err instanceof Error ? err.message : String(err));
        return;
      }
      const imgPrompt = typeof imgBody.prompt === "string" ? imgBody.prompt.trim() : "";
      if (!imgPrompt) {
        sendOpenAiError(res, 400, "`prompt` must be a non-empty string.");
        return;
      }
      if (typeof driver.getDiagnostics === "function" && driver.getDiagnostics().extensionConnected === false) {
        sendOpenAiError(
          res,
          503,
          "Chrome extension is not connected to gemini-app-mcp. Keep Google Chrome open with the bridge extension active.",
          "service_unavailable",
          "extension_disconnected",
        );
        return;
      }
      const imgAuthUser =
        typeof imgBody.auth_user === "string" && /^\d+$/.test(imgBody.auth_user.trim())
          ? imgBody.auth_user.trim()
          : undefined;
      const imgTimeoutMs =
        typeof imgBody.timeout_ms === "number" && Number.isFinite(imgBody.timeout_ms)
          ? Math.max(10_000, Math.min(300_000, Math.floor(imgBody.timeout_ms)))
          : 180_000;
      const imgAbort = new AbortController();
      let imgClosed = false;
      let imgJobId: string | null = null;
      const cancelImgJob = () => {
        if (!imgJobId) return;
        const target = imgJobId;
        imgJobId = null;
        if (typeof jobManager.pollJob === "function") {
          void jobManager.pollJob(target, { action: "cancel", waitMs: 0 }).catch(() => {});
        }
      };
      res.once("close", () => {
        if (!res.writableEnded) {
          imgClosed = true;
          imgAbort.abort();
          cancelImgJob();
        }
      });
      try {
        const sub = await jobManager.submitAsk({
          prompt: imgPrompt,
          feature: "create_image",
          model: "Neon",
          crossReview: false,
          includeImagesInline: true,
          ...(imgAuthUser ? { authUser: imgAuthUser } : {}),
          timeoutMs: imgTimeoutMs,
          wait: false,
        });
        let job = sub.job;
        if (job && !isTerminalJobStatus(job.status)) {
          imgJobId = job.jobId;
          if (imgClosed || res.destroyed) {
            cancelImgJob();
            return;
          }
        }
        const deadline = Date.now() + imgTimeoutMs + 15_000;
        while (job && !isTerminalJobStatus(job.status) && !imgClosed && Date.now() < deadline) {
          const [nextSnap] = await jobManager.pollJobs([job.jobId], {
            waitMs: 20_000,
            signal: imgAbort.signal,
          });
          if (!nextSnap) break;
          job = nextSnap;
        }
        if (job && isTerminalJobStatus(job.status)) {
          imgJobId = null;
        } else {
          cancelImgJob();
          if (imgClosed || res.destroyed) {
            return;
          }
          if (!job || !isTerminalJobStatus(job.status)) {
            sendOpenAiError(
              res,
              504,
              `Gemini image generation timed out after ${imgTimeoutMs}ms.`,
              "timeout_error",
              "timeout",
            );
            return;
          }
        }
        if (imgClosed || res.destroyed) return;
        const inlineImages = job?.response?.inlineImages ?? [];
        if (!job || job.status !== "completed" || inlineImages.length === 0) {
          const fail = mapJobFailureStatus(job);
          const firstImgErr = job?.response?.failedImages?.[0]?.reason;
          sendOpenAiError(
            res,
            inlineImages.length === 0 && job?.status === "completed" ? 502 : fail.status,
            inlineImages.length === 0 && job?.status === "completed"
              ? `Gemini completed without returning an image payload${firstImgErr ? ` (${firstImgErr})` : ""}.`
              : fail.message,
            fail.type,
            fail.code,
          );
          return;
        }
        sendJson(res, 200, {
          created: Math.floor(Date.now() / 1000),
          data: inlineImages.map((img) => ({
            b64_json: img.base64,
            mime_type: img.mimeType,
            revised_prompt: imgPrompt,
          })),
        });
      } catch (err) {
        if (!imgClosed && !res.destroyed) {
          sendOpenAiError(res, 500, err instanceof Error ? err.message : String(err), "server_error", "internal_error");
        }
      } finally {
        cancelImgJob();
      }
      return;
    }

    if (pathname !== "/v1/chat/completions") {
      sendOpenAiError(res, 404, `Unknown OpenAI-compatible path: ${pathname}`);
      return;
    }

    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST" }).end();
      return;
    }

    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      const status = (err as { statusCode?: number })?.statusCode ?? 400;
      sendOpenAiError(res, status, err instanceof Error ? err.message : String(err));
      return;
    }

    const messages = Array.isArray(body.messages) ? (body.messages as OpenAiChatMessage[]) : [];
    let rawPrompt: string;
    let inlineImages: ExtractedInlineImage[];
    try {
      const extracted = extractMultimodalPayload(messages);
      rawPrompt = extracted.prompt;
      inlineImages = extracted.images;
    } catch (err) {
      const status = (err as { statusCode?: number })?.statusCode ?? 400;
      sendOpenAiError(res, status, err instanceof Error ? err.message : String(err));
      return;
    }
    if (!rawPrompt && inlineImages.length === 0) {
      sendOpenAiError(res, 400, "`messages` must contain at least one non-empty text message or image.");
      return;
    }

    const explicitModel = typeof body.model === "string" && body.model.trim() ? body.model.trim() : undefined;
    const requestedModelName = explicitModel ?? "gemini-fast";
    let spec: OpenAiModelSpec;
    try {
      spec = resolveOpenAiModelSpec(requestedModelName);
    } catch (err) {
      const status = (err as { statusCode?: number })?.statusCode ?? 400;
      sendOpenAiError(res, status, err instanceof Error ? err.message : String(err));
      return;
    }
    let effectivePreset = spec.preset;
    if (body.preset !== undefined) {
      if (!isAskPreset(body.preset)) {
        sendOpenAiError(res, 400, "Invalid `preset`. Supported: vision_audit, security_audit, arch_decision.");
        return;
      }
      if (spec.preset && spec.preset !== body.preset) {
        sendOpenAiError(
          res,
          400,
          `Conflicting preset: model "${requestedModelName}" binds preset "${spec.preset}" and cannot be combined with preset "${body.preset}".`,
        );
        return;
      }
      effectivePreset = body.preset;
      if (!explicitModel) {
        const presetSpec = STATIC_OPENAI_MODELS.find((m) => m.preset === body.preset);
        if (presetSpec) spec = presetSpec;
      }
    }
    const presetApplied = applyAskPreset({
      preset: effectivePreset,
      prompt: rawPrompt || "Inspect the attached image(s).",
      model: explicitModel ? spec.model : (spec.preset === effectivePreset ? spec.model : undefined),
      crossReview: spec.preset === effectivePreset ? spec.crossReview : undefined,
    });
    const prompt = presetApplied.prompt;
    const effectiveModel = presetApplied.model;
    const effectiveCrossReview = effectivePreset ? (presetApplied.crossReview ?? spec.crossReview) : spec.crossReview;
    const stream = body.stream === true;
    const extraNotebooks = Array.isArray(body.notebook_ids)
      ? body.notebook_ids.filter((v): v is string => typeof v === "string" && v.trim().length > 0).slice(0, 5)
      : [];
    const notebookIds = Array.from(new Set([...(spec.notebookIds ?? []), ...extraNotebooks])).slice(0, 5);
    const gemId = typeof body.gem_id === "string" && body.gem_id.trim() ? body.gem_id.trim() : undefined;
    const authUser =
      typeof body.auth_user === "string" && /^\d+$/.test(body.auth_user.trim())
        ? body.auth_user.trim()
        : spec.authUser;
    const saveToFile =
      typeof body.save_to_file === "string" && body.save_to_file.trim() ? body.save_to_file.trim() : undefined;
    const overwriteSaveFile = body.overwrite_save_file === true;
    const includeThoughts = body.include_thoughts === true;
    const timeoutMs =
      typeof body.timeout_ms === "number" && Number.isFinite(body.timeout_ms)
        ? Math.max(5_000, Math.min(7_200_000, Math.floor(body.timeout_ms)))
        : spec.defaultTimeoutMs;

    if (typeof driver.getDiagnostics === "function" && driver.getDiagnostics().extensionConnected === false) {
      sendOpenAiError(
        res,
        503,
        "Chrome extension is not connected to gemini-app-mcp. Keep Google Chrome open with the bridge extension active.",
        "service_unavailable",
        "extension_disconnected",
      );
      return;
    }

    const abort = new AbortController();
    let clientClosed = false;
    let activeJobId: string | null = null;
    const cancelActiveJob = () => {
      if (!activeJobId) return;
      const targetId = activeJobId;
      activeJobId = null;
      if (typeof jobManager.pollJob === "function") {
        void jobManager.pollJob(targetId, { action: "cancel", waitMs: 0 }).catch(() => {});
      }
    };
    res.once("close", () => {
      if (!res.writableEnded) {
        clientClosed = true;
        abort.abort();
        cancelActiveJob();
      }
    });

    const completionId = `chatcmpl-${crypto.randomBytes(12).toString("hex")}`;
    const created = Math.floor(Date.now() / 1000);
    let keepaliveTimer: NodeJS.Timeout | undefined;
    let tempImageDir: string | null = null;
    const tempImageFiles: string[] = [];
    const cleanupTempImageFiles = async () => {
      const dirToRemove = tempImageDir;
      tempImageDir = null;
      const toRemove = tempImageFiles.splice(0, tempImageFiles.length);
      if (dirToRemove) {
        await rm(dirToRemove, { recursive: true, force: true }).catch(() => {});
      } else if (toRemove.length > 0) {
        await Promise.allSettled(toRemove.map((f) => rm(f, { force: true })));
      }
    };
    let streamedText = "";
    let lastStageHeartbeat = "";

    const writeChunk = (delta: Record<string, unknown>, reason: string | null = null) => {
      const frame = {
        id: completionId,
        object: "chat.completion.chunk",
        created,
        model: requestedModelName,
        choices: [{ index: 0, delta, finish_reason: reason }],
      };
      safeWriteSse(res, `data: ${JSON.stringify(frame)}\n\n`);
    };

    if (stream && !res.writableEnded && !res.destroyed) {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      });
      safeWriteSse(res, `: gemini-app-mcp accepted model=${spec.id}\n\n`);
      writeChunk({ role: "assistant" });
      keepaliveTimer = setInterval(() => {
        safeWriteSse(res, `: keepalive\n\n`);
      }, STREAM_KEEPALIVE_MS);
    }

    const onProgress: ((p: RpcProgressEvent) => void) | undefined = stream
      ? (p) => {
          if (clientClosed || res.destroyed || res.writableEnded) return;
          if (!effectiveCrossReview && !spec.briefMode) {
            if (typeof p.textDelta === "string" && p.textDelta.length > 0) {
              streamedText += p.textDelta;
              writeChunk({ content: p.textDelta });
              return;
            }
            if (typeof p.text === "string" && p.text.length > streamedText.length && p.text.startsWith(streamedText)) {
              const delta = p.text.slice(streamedText.length);
              streamedText = p.text;
              writeChunk({ content: delta });
              return;
            }
          } else if (effectiveCrossReview && includeThoughts && p.stage && p.stage !== lastStageHeartbeat) {
            lastStageHeartbeat = p.stage;
            writeChunk({ reasoning_content: `[${p.stage}]\n` });
          }
        }
      : undefined;

    try {
      if (inlineImages.length > 0) {
        tempImageDir = await mkdtemp(path.join(os.tmpdir(), "gask-mm-"));
        for (const img of inlineImages) {
          const tmpPath = path.join(tempImageDir, `${crypto.randomUUID()}.${img.ext}`);
          await writeFile(tmpPath, img.data, { mode: 0o600, flag: "wx" });
          tempImageFiles.push(tmpPath);
        }
      }

      const submitResult = await jobManager.submitAsk({
        prompt,
        feature: "default",
        ...(tempImageFiles.length > 0 ? { files: [...tempImageFiles] } : {}),
        ...(effectiveModel ? { model: effectiveModel } : {}),
        crossReview: effectiveCrossReview,
        ...(spec.briefMode ? { compactCrossReview: true } : {}),
        ...(notebookIds.length > 0 ? { notebookIds } : {}),
        ...(gemId ? { gemId } : {}),
        ...(authUser ? { authUser } : {}),
        ...(saveToFile ? { saveToFile, overwriteSaveFile } : {}),
        includeThoughts,
        includeSources: false,
        maxResponseChars: 500_000,
        skipAutoCache: spec.briefMode && !saveToFile ? false : true,
        timeoutMs,
        wait: false,
        ...(onProgress ? { onProgress } : {}),
      });

      let job = submitResult.job;
      if (job && !isTerminalJobStatus(job.status)) {
        activeJobId = job.jobId;
        if (clientClosed || res.destroyed) {
          cancelActiveJob();
          return;
        }
      }
      const deadline = Date.now() + timeoutMs + 15_000;
      while (job && !isTerminalJobStatus(job.status) && !clientClosed && Date.now() < deadline) {
        const [nextSnap] = await jobManager.pollJobs([job.jobId], {
          waitMs: 20_000,
          maxResponseChars: 500_000,
          signal: abort.signal,
        });
        if (!nextSnap) break;
        job = nextSnap;
      }
      let timedOutOnDeadline = false;
      if (job && isTerminalJobStatus(job.status)) {
        activeJobId = null;
      } else {
        timedOutOnDeadline = !clientClosed && !res.destroyed;
        cancelActiveJob();
        if (clientClosed || res.destroyed) {
          return;
        }
      }

      if (clientClosed || res.destroyed) return;

      if (saveToFile && job?.response?.savedFileError) {
        const errMsg = `Failed to save report to "${saveToFile}": ${job.response.savedFileError}`;
        if (stream) {
          safeWriteSse(res, `data: ${JSON.stringify({ error: { message: errMsg, type: "server_error", code: "save_file_failed" } })}\n\n`);
          safeWriteSse(res, "data: [DONE]\n\n");
          safeEndSse(res);
        } else {
          sendOpenAiError(res, 500, errMsg, "server_error", "save_file_failed");
        }
        return;
      }

      const rawContent = job?.response?.markdown ?? job?.response?.plainText ?? "";
      const maxBriefChars =
        typeof body.max_brief_chars === "number" && Number.isFinite(body.max_brief_chars)
          ? Math.max(200, Math.min(20_000, Math.floor(body.max_brief_chars)))
          : 1_500;
      const savedPath = job?.response?.savedFile?.path;
      const content =
        spec.briefMode && rawContent.length > maxBriefChars
          ? `${closeUnbalancedCodeFence(rawContent.slice(0, maxBriefChars).trimEnd())}\n\n...[brief view: ${maxBriefChars}/${rawContent.length} chars${savedPath ? `; full report saved to ${savedPath}` : "; pass save_to_file for full report"}]`
          : rawContent;
      const hasUsableContent = content.trim().length > 0;
      if (!job || (job.status !== "completed" && !(job.status === "timed_out" && hasUsableContent))) {
        const fail = timedOutOnDeadline
          ? {
              status: 504,
              type: "timeout_error",
              code: "timeout",
              message: `Gemini request timed out after ${timeoutMs}ms.`,
            }
          : mapJobFailureStatus(job);
        if (stream) {
          safeWriteSse(res, `data: ${JSON.stringify({ error: { message: fail.message, type: fail.type, code: fail.code } })}\n\n`);
          safeWriteSse(res, "data: [DONE]\n\n");
          safeEndSse(res);
        } else {
          sendOpenAiError(res, fail.status, fail.message, fail.type, fail.code);
        }
        return;
      }

      const finishReason = job.status === "timed_out" ? "length" : "stop";
      await cleanupTempImageFiles();
      if (stream) {
        let remaining = "";
        if (streamedText.length === 0) {
          remaining = content;
        } else if (content.startsWith(streamedText)) {
          remaining = content.slice(streamedText.length);
        } else if (content.trim() && content.trim() !== streamedText.trim()) {
          // Streamed prefix diverged from authoritative final markdown; never slice mid-string by old length.
          remaining = `\n\n${content}`;
        }
        for (let offset = 0; offset < remaining.length; offset += STREAM_CHUNK_CHARS) {
          writeChunk({ content: remaining.slice(offset, offset + STREAM_CHUNK_CHARS) });
        }
        writeChunk({}, finishReason);
        safeWriteSse(res, "data: [DONE]\n\n");
        safeEndSse(res);
        return;
      }

      const promptTokens = estimateTokens(prompt);
      const completionTokens = estimateTokens(content);
      sendJson(res, 200, {
        id: completionId,
        object: "chat.completion",
        created,
        model: requestedModelName,
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content,
              ...(includeThoughts && job.response?.thoughts ? { reasoning_content: job.response.thoughts } : {}),
            },
            finish_reason: finishReason,
          },
        ],
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
        },
        gemini_meta: {
          jobId: job.jobId,
          transport: job.transport ?? "fast_rpc",
          requestedModel: job.requestedModel ?? effectiveModel ?? "Carbon + Neon (Cross-Review)",
          crossReview: effectiveCrossReview,
          ...(effectivePreset ? { preset: effectivePreset } : {}),
          ...(savedPath ? { savedFile: savedPath } : {}),
          durationMs: job.durationMs,
        },
      });
    } catch (err) {
      if (clientClosed || res.destroyed) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (stream) {
        safeWriteSse(res, `data: ${JSON.stringify({ error: { message: msg, type: "server_error", code: "internal_error" } })}\n\n`);
        safeWriteSse(res, "data: [DONE]\n\n");
        safeEndSse(res);
      } else {
        sendOpenAiError(res, 500, msg, "server_error", "internal_error");
      }
    } finally {
      if (keepaliveTimer) clearInterval(keepaliveTimer);
      cancelActiveJob();
      await cleanupTempImageFiles();
    }
  };
}
