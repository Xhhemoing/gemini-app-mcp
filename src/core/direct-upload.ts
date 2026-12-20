import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import type { PreparedUploadFile } from "../types.js";

export const DIRECT_UPLOAD_THRESHOLD_BYTES = 1 * 1024 * 1024;
export const DEFAULT_CONTENT_PUSH_UPLOAD_URL = "https://content-push.googleapis.com/upload/";
export const VALID_CONTRIB_UPLOAD_PATH_RE = /^\/contrib_service\/[A-Za-z0-9_./-]{6,200}$/;

const MAX_STREAM_RETRIES = 2;
const STREAM_HIGH_WATER_MARK = 1024 * 1024;
const PROGRESS_INTERVAL_MS = 5_000;
const START_TIMEOUT_CAP_MS = 10_000;
const QUERY_TIMEOUT_CAP_MS = 8_000;

export interface DirectUploadOptions {
  endpointUrl?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: () => void;
}

export interface DirectUploadResult {
  uploadPath: string;
  bytes: number;
  elapsedMs: number;
}

interface HttpResponseResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function getSingleHeader(headers: http.IncomingHttpHeaders, name: string): string | null {
  const val = headers[name.toLowerCase()];
  if (Array.isArray(val)) return val[0] ?? null;
  return typeof val === "string" ? val : null;
}

function isRetryableStatus(status: number): boolean {
  return status >= 500 && status < 600;
}

function createAbortError(message: string): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function makeDeadlineError(message: string): Error {
  return new Error(`DIRECT_UPLOAD_TIMEOUT: ${message}`);
}

function runHttpRequest(
  urlStr: string,
  opts: {
    method: string;
    headers: Record<string, string>;
    agent: http.Agent | https.Agent;
    timeoutMs: number;
    signal?: AbortSignal;
    bodyBuffer?: Buffer;
    createBodyStream?: () => fs.ReadStream;
  },
): Promise<HttpResponseResult> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const isHttp = parsed.protocol === "http:";
    const transport = isHttp ? http : https;
    let settled = false;
    let activeStream: fs.ReadStream | null = null;
    let timer: NodeJS.Timeout | null = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (opts.signal) {
        opts.signal.removeEventListener("abort", onAbort);
      }
    };

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (activeStream && !activeStream.destroyed) activeStream.destroy();
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const req = transport.request(
      {
        hostname: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : isHttp ? 80 : 443,
        path: parsed.pathname + parsed.search,
        method: opts.method,
        headers: opts.headers,
        agent: opts.agent,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", fail);
        res.on("end", () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );

    const onAbort = () => {
      const reason = opts.signal?.reason;
      const err =
        reason instanceof Error
          ? reason
          : createAbortError("DIRECT_UPLOAD_ABORTED: Upload cancelled by caller.");
      req.destroy(err);
      fail(err);
    };

    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort();
        return;
      }
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    timer = setTimeout(() => {
      const err = makeDeadlineError(`Request to ${parsed.hostname} exceeded ${opts.timeoutMs}ms.`);
      req.destroy(err);
      fail(err);
    }, opts.timeoutMs);

    req.on("error", fail);

    if (opts.createBodyStream) {
      activeStream = opts.createBodyStream();
      activeStream.on("error", (err) => {
        req.destroy(err);
        fail(err);
      });
      activeStream.pipe(req);
    } else {
      if (opts.bodyBuffer && opts.bodyBuffer.byteLength > 0) {
        req.write(opts.bodyBuffer);
      }
      req.end();
    }
  });
}

/**
 * Streams an attachment file directly from disk to Google's content-push Scotty endpoint
 * over Keep-Alive TCP (HTTP/1.1), bypassing Chrome's HTTP/3 (QUIC) path which can collapse
 * over TUN/UDP proxies.
 */
export async function directUploadAttachment(
  file: PreparedUploadFile,
  opts: DirectUploadOptions = {},
): Promise<DirectUploadResult> {
  if (!file.path) {
    throw new Error("DIRECT_UPLOAD_INVALID: Missing file path.");
  }
  const stat = await fsp.lstat(file.path);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error("DIRECT_UPLOAD_INVALID: Target path must be a regular non-symlink file.");
  }
  const totalBytes = stat.size;
  if (totalBytes !== file.bytes) {
    throw new Error(`DIRECT_UPLOAD_INVALID: File size changed (${stat.size} !== ${file.bytes}).`);
  }

  const endpointUrl = opts.endpointUrl ?? DEFAULT_CONTENT_PUSH_UPLOAD_URL;
  const endpointParsed = new URL(endpointUrl);
  if (endpointParsed.protocol !== "https:" && endpointParsed.protocol !== "http:") {
    throw new Error(`DIRECT_UPLOAD_INVALID: Unsupported upload protocol ${endpointParsed.protocol}`);
  }
  const isHttp = endpointParsed.protocol === "http:";
  const agent = isHttp
    ? new http.Agent({ keepAlive: true, maxSockets: 4 })
    : new https.Agent({ keepAlive: true, maxSockets: 4 });

  const startedAt = Date.now();
  const totalTimeoutMs = Math.max(5_000, opts.timeoutMs ?? 120_000);
  const deadline = startedAt + totalTimeoutMs;
  const mimeType = file.mimeType || "application/octet-stream";

  const emitProgress = () => {
    try {
      opts.onProgress?.();
    } catch {
      // ignore caller progress errors
    }
  };

  try {
    if (opts.signal?.aborted) {
      throw opts.signal.reason instanceof Error
        ? opts.signal.reason
        : createAbortError("DIRECT_UPLOAD_ABORTED: Upload cancelled by caller.");
    }

    // Step 1: Start Scotty resumable session (fail fast if endpoint is unreachable)
    const startRemaining = Math.max(1_000, deadline - Date.now());
    const startTimeoutMs = Math.min(START_TIMEOUT_CAP_MS, startRemaining);
    const startBody = Buffer.from(`File name: ${file.name}`, "utf8");
    emitProgress();
    const startRes = await runHttpRequest(endpointUrl, {
      method: "POST",
      headers: {
        "Push-ID": "feeds/mcudyrk2a4khkz",
        "X-Goog-Upload-Protocol": "resumable",
        "X-Goog-Upload-Command": "start",
        "X-Goog-Upload-Header-Content-Length": String(totalBytes),
        "X-Goog-Upload-Header-Content-Type": mimeType,
        "Content-Type": "application/x-www-form-urlencoded;charset=utf-8",
        "Content-Length": String(startBody.byteLength),
      },
      agent,
      timeoutMs: startTimeoutMs,
      signal: opts.signal,
      bodyBuffer: startBody,
    });

    if (startRes.status < 200 || startRes.status >= 300) {
      throw new Error(`DIRECT_UPLOAD_START_FAILED: HTTP ${startRes.status}`);
    }
    const rawUploadUrl = (getSingleHeader(startRes.headers, "x-goog-upload-url") ?? "").trim();
    if (!rawUploadUrl) {
      throw new Error("DIRECT_UPLOAD_START_FAILED: Missing x-goog-upload-url header.");
    }
    let parsedUploadUrl: URL;
    try {
      parsedUploadUrl = new URL(rawUploadUrl);
    } catch {
      throw new Error("DIRECT_UPLOAD_START_FAILED: Invalid x-goog-upload-url header.");
    }
    if (parsedUploadUrl.origin !== endpointParsed.origin) {
      throw new Error(
        `DIRECT_UPLOAD_SSRF_BLOCKED: Upload session origin "${parsedUploadUrl.origin}" does not match "${endpointParsed.origin}".`,
      );
    }
    const uploadUrl = parsedUploadUrl.toString();

    // Step 2: Stream file continuously over Keep-Alive TCP with Scotty query resume
    let offset = 0;
    let retries = 0;
    while (true) {
      if (opts.signal?.aborted) {
        throw opts.signal.reason instanceof Error
          ? opts.signal.reason
          : createAbortError("DIRECT_UPLOAD_ABORTED: Upload cancelled by caller.");
      }
      const remaining = deadline - Date.now();
      if (remaining <= 1_000) {
        throw makeDeadlineError(`Exhausted ${totalTimeoutMs}ms budget at offset ${offset}/${totalBytes}.`);
      }

      const contentLength = Math.max(0, totalBytes - offset);
      const keepAliveTimer = opts.onProgress
        ? setInterval(emitProgress, PROGRESS_INTERVAL_MS)
        : null;

      try {
        const upRes = await runHttpRequest(uploadUrl, {
          method: "POST",
          headers: {
            "X-Goog-Upload-Command": "upload, finalize",
            "X-Goog-Upload-Offset": String(offset),
            "Content-Length": String(contentLength),
          },
          agent,
          timeoutMs: remaining,
          signal: opts.signal,
          createBodyStream: () =>
            contentLength > 0
              ? fs.createReadStream(file.path, {
                  start: offset,
                  highWaterMark: STREAM_HIGH_WATER_MARK,
                })
              : fs.createReadStream(file.path, { start: 0, end: 0 }).on("open", function (this: fs.ReadStream) {
                  this.push(null);
                }),
        });

        if (upRes.status === 401 || upRes.status === 403) {
          throw new Error(`DIRECT_UPLOAD_AUTH_REJECTED: HTTP ${upRes.status}`);
        }
        if (isRetryableStatus(upRes.status)) {
          throw Object.assign(
            new Error(`DIRECT_UPLOAD_HTTP_ERROR: HTTP ${upRes.status} at offset ${offset}.`),
            { retryable: true },
          );
        }
        if (upRes.status < 200 || upRes.status >= 300) {
          throw new Error(`DIRECT_UPLOAD_HTTP_ERROR: HTTP ${upRes.status} at offset ${offset}.`);
        }
        const uploadPath = upRes.body.trim();
        if (!VALID_CONTRIB_UPLOAD_PATH_RE.test(uploadPath)) {
          throw new Error(`DIRECT_UPLOAD_INVALID_RESPONSE: Unexpected upload path "${uploadPath.slice(0, 80)}".`);
        }
        emitProgress();
        return {
          uploadPath,
          bytes: totalBytes,
          elapsedMs: Date.now() - startedAt,
        };
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        const isAuthOrInvalid =
          msg.startsWith("DIRECT_UPLOAD_AUTH_REJECTED:") ||
          msg.startsWith("DIRECT_UPLOAD_INVALID_RESPONSE:") ||
          msg.startsWith("DIRECT_UPLOAD_SSRF_BLOCKED:") ||
          msg.startsWith("DIRECT_UPLOAD_TIMEOUT:");
        const isRetryable =
          !isAuthOrInvalid &&
          (Boolean(err && typeof err === "object" && (err as { retryable?: boolean }).retryable) ||
            /econnreset|socket|epipe|etimedout|eai_again|network|hang up|premature/i.test(msg));

        if (!isRetryable || retries >= MAX_STREAM_RETRIES || deadline - Date.now() <= 3_000) {
          throw err;
        }
        retries++;

        // Query Scotty server for exact bytes already received so we only resend the tail
        try {
          const queryRes = await runHttpRequest(uploadUrl, {
            method: "POST",
            headers: {
              "X-Goog-Upload-Command": "query",
              "Content-Length": "0",
            },
            agent,
            timeoutMs: Math.min(QUERY_TIMEOUT_CAP_MS, Math.max(1_500, deadline - Date.now())),
            signal: opts.signal,
          });
          if (queryRes.status >= 200 && queryRes.status < 300) {
            const receivedRaw = getSingleHeader(queryRes.headers, "x-goog-upload-size-received");
            const received = receivedRaw ? Number.parseInt(receivedRaw, 10) : Number.NaN;
            if (Number.isFinite(received) && received >= 0 && received <= totalBytes) {
              if (received > offset) {
                retries = 0;
              }
              offset = received;
            }
          }
        } catch {
          // Fall back to retrying from current offset
        }
      } finally {
        if (keepAliveTimer) clearInterval(keepAliveTimer);
      }
    }
  } finally {
    agent.destroy();
  }
}
