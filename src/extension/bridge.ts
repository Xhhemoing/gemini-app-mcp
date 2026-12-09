import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import type { Logger } from "../logger.js";

import type { RpcProgressEvent } from "../types.js";

const BRIDGE_PATH = "/gemini-mcp";
const MAX_PAYLOAD_BYTES = 16 * 1024 * 1024; // 16 MiB
const MAX_UNAUTH_SOCKETS = 4;
const AUTH_TIMEOUT_MS = 5_000;
const HEARTBEAT_INTERVAL_MS = 20_000;
const HEARTBEAT_TIMEOUT_MS = 60_000;
const SHUTDOWN_GRACE_MS = 1_000;

export interface BridgeConfig {
  port: number;
  token?: string;
  extensionId?: string;
  allowedTestOrigin?: string;
  bridgeConfigPath: string;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  authTimeoutMs?: number;
}

interface PendingRpc {
  generation: number;
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  idleTimeoutMs: number;
  hardDeadlineMs: number;
  onProgress?: (progress: RpcProgressEvent) => void;
  onTimeout?: () => void;
}

function hmacHex(secret: string, message: string): string {
  return crypto.createHmac("sha256", secret).update(message, "utf8").digest("hex");
}

function timingSafeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
  } catch {
    return false;
  }
}

interface StoredBridgeConfig {
  port: number;
  token: string;
  authUser: string;
  authUserPool: string[] | string;
  createdAt: string;
  note: string;
}

async function readBridgeConfig(configPath: string): Promise<Partial<StoredBridgeConfig> | null> {
  try {
    const config = JSON.parse(await fs.readFile(configPath, "utf8"));
    return config && typeof config === "object" && !Array.isArray(config) ? config : {};
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    if (err instanceof SyntaxError) return {};
    throw err;
  }
}

export async function loadOrCreateBridgeConfig(
  configPath: string,
  opts: { port?: number; authUser?: string; authUserPool?: string[] } = {},
): Promise<{ config: StoredBridgeConfig; configPath: string; created: boolean }> {
  for (;;) {
    const existing = await readBridgeConfig(configPath);
    const token = typeof existing?.token === "string" ? existing.token.trim() : "";
    const created = token.length < 32;
    const savedPort = existing?.port;
    const config: StoredBridgeConfig = {
      ...existing,
      port: opts.port ?? (savedPort !== undefined && Number.isInteger(savedPort) &&
        savedPort >= 1024 && savedPort <= 65535 ? savedPort : 17_321),
      token: created ? crypto.randomBytes(32).toString("hex") : token,
      authUser: opts.authUser ?? existing?.authUser ?? "",
      authUserPool: opts.authUserPool ?? existing?.authUserPool ?? [],
      createdAt: existing?.createdAt ?? new Date().toISOString(),
      note: existing?.note ?? "Import this file in the Gemini App MCP Bridge Chrome extension popup.",
    };
    const payload = JSON.stringify(config, null, 2);
    if (JSON.stringify(existing, null, 2) === payload) return { config, configPath, created };

    await fs.mkdir(path.dirname(configPath), { recursive: true, mode: 0o700 });
    const tmpPath = `${configPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    try {
      await fs.writeFile(tmpPath, payload + "\n", { encoding: "utf8", mode: 0o600 });
      if (existing === null) {
        try {
          await fs.link(tmpPath, configPath);
          return { config, configPath, created };
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === "EEXIST") continue;
          if (code !== "EPERM" && code !== "EXDEV" && code !== "ENOTSUP") throw err;
        }
      }
      await fs.rename(tmpPath, configPath);
      return { config, configPath, created };
    } finally {
      await fs.unlink(tmpPath).catch(() => {});
    }
  }
}

export async function loadOrCreateBridgeToken(
  bridgeConfigPath: string,
  explicitToken?: string,
  port?: number,
): Promise<{ token: string; configPath: string; created: boolean }> {
  if (explicitToken?.trim()) {
    return { token: explicitToken.trim(), configPath: bridgeConfigPath, created: false };
  }
  const { config, configPath, created } = await loadOrCreateBridgeConfig(bridgeConfigPath, { port });
  return { token: config.token, configPath, created };
}

export class ExtensionBridgeServer {
  private httpServer: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private secretToken = "";
  private activeSocket: WebSocket | null = null;
  private activeGeneration = 0;
  private activeExtensionVersion: string | null = null;
  private lastPongAt = 0;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private readonly unauthSockets = new Set<WebSocket>();
  private readonly connectedListeners = new Set<() => void>();
  private readonly pendingRpcs = new Map<string, PendingRpc>();
  private started = false;
  private boundPort = 0;

  constructor(
    private readonly config: BridgeConfig,
    private readonly logger: Logger,
  ) {}

  get port(): number {
    return this.boundPort || this.config.port;
  }

  get tokenConfigPath(): string {
    return this.config.bridgeConfigPath;
  }

  get extensionVersion(): string | null {
    return this.activeExtensionVersion;
  }

  get connectionGeneration(): number {
    return this.activeGeneration;
  }

  isClientConnected(): boolean {
    return this.activeSocket !== null && this.activeSocket.readyState === WebSocket.OPEN;
  }

  onClientConnected(listener: () => void): () => void {
    this.connectedListeners.add(listener);
    return () => { this.connectedListeners.delete(listener); };
  }

  async start(handleMcp?: http.RequestListener): Promise<void> {
    if (this.started) return;

    const tokenInfo = await loadOrCreateBridgeToken(
      this.config.bridgeConfigPath,
      this.config.token,
      this.config.port || 17_321,
    );
    this.secretToken = tokenInfo.token;

    const httpServer = http.createServer((req, res) => {
      const urlPath = (req.url || "").split("?")[0];
      const isMcp = req.url === "/mcp";
      const isOpenAiModels = urlPath === "/v1/models";
      const isOpenAiChat = urlPath === "/v1/chat/completions";
      const isOpenAiImages = urlPath === "/v1/images/generations";
      const isJobsWait = urlPath === "/v1/jobs/wait";
      if (handleMcp && (isMcp || isOpenAiModels || isOpenAiChat || isOpenAiImages || isJobsWait)) {
        req.socket?.setNoDelay?.(true);
        if (!this.hasLocalHost(req) || req.headers.origin !== undefined) {
          res.writeHead(403).end();
        } else if (!timingSafeHexEqual(req.headers.authorization || "", `Bearer ${this.secretToken}`)) {
          res.writeHead(401).end();
        } else if (isMcp) {
          if (req.method === "POST") {
            handleMcp(req, res);
          } else if (req.method === "DELETE") {
            res.writeHead(204).end();
          } else {
            res.writeHead(405, { Allow: "POST, DELETE" }).end();
          }
        } else if (isOpenAiModels || isJobsWait) {
          if (req.method === "GET") {
            handleMcp(req, res);
          } else {
            res.writeHead(405, { Allow: "GET" }).end();
          }
        } else if (req.method === "POST") {
          handleMcp(req, res);
        } else {
          res.writeHead(405, { Allow: "POST" }).end();
        }
        return;
      }
      res.writeHead(426, { "Content-Type": "text/plain" });
      res.end("WebSocket upgrade required");
    });
    httpServer.keepAliveTimeout = 60_000;
    httpServer.headersTimeout = 65_000;
    httpServer.requestTimeout = 0;

    const wss = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_PAYLOAD_BYTES,
      perMessageDeflate: false,
    });

    httpServer.on("upgrade", (req, socket, head) => {
      if (!this.validateUpgradeRequest(req)) {
        this.logger.warn("Rejected WebSocket upgrade request", {
          path: req.url?.split("?")[0],
          host: req.headers.host,
          origin: req.headers.origin,
        });
        socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }

      if (this.unauthSockets.size >= MAX_UNAUTH_SOCKETS) {
        socket.write("HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        this.handleConnection(ws);
      });
    });

    await new Promise<void>((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(this.config.port, "127.0.0.1", () => {
        httpServer.removeListener("error", reject);
        resolve();
      });
    });

    const addr = httpServer.address();
    this.boundPort = typeof addr === "object" && addr ? addr.port : this.config.port;
    this.httpServer = httpServer;
    this.wss = wss;
    this.started = true;

    this.logger.info("Extension WebSocket bridge listening on loopback", {
      endpoint: `ws://127.0.0.1:${this.boundPort}${BRIDGE_PATH}`,
      tokenFile: tokenInfo.configPath,
      tokenCreated: tokenInfo.created,
    });
  }

  private validateUpgradeRequest(req: http.IncomingMessage): boolean {
    // 1. Exact path check (no query string tokens permitted)
    const rawUrl = req.url || "";
    if (rawUrl !== BRIDGE_PATH) {
      return false;
    }

    // 2. Loopback Host header check (prevents DNS rebinding)
    if (!this.hasLocalHost(req)) {
      return false;
    }

    // 3. Strict Origin header check (prevents CSWSH from arbitrary websites)
    const origin = req.headers.origin;
    if (!origin) return false;

    if (this.config.allowedTestOrigin && origin === this.config.allowedTestOrigin) {
      return true;
    }
    if (this.config.extensionId) {
      return origin === `chrome-extension://${this.config.extensionId}`;
    }
    return /^chrome-extension:\/\/[a-p]{32}$/.test(origin);
  }

  private hasLocalHost(req: http.IncomingMessage): boolean {
    const host = (req.headers.host || "").toLowerCase();
    const port = this.port;
    return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
  }

  private handleConnection(ws: WebSocket): void {
    this.unauthSockets.add(ws);
    const serverNonce = crypto.randomBytes(24).toString("hex");
    let authenticated = false;
    let myGeneration = 0;

    const rejectUnauth = (code: number, reason: string) => {
      clearTimeout(authTimer);
      this.unauthSockets.delete(ws);
      try {
        ws.close(code, reason);
      } catch {
        // ignore
      }
      setTimeout(() => {
        if (ws.readyState !== WebSocket.CLOSED) {
          try {
            ws.terminate();
          } catch {
            // ignore
          }
        }
      }, 1_000).unref?.();
    };

    const authDeadline = this.config.authTimeoutMs ?? AUTH_TIMEOUT_MS;
    const authTimer = setTimeout(() => {
      if (!authenticated) {
        rejectUnauth(4001, "Authentication timeout");
      }
    }, authDeadline);

    try {
      ws.send(JSON.stringify({ type: "challenge", serverNonce }));
    } catch {
      rejectUnauth(4002, "Challenge send failed");
      return;
    }

    ws.on("message", (raw: RawData) => {
      if (ws.readyState !== WebSocket.OPEN) {
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw.toString("utf8"));
      } catch {
        rejectUnauth(4002, "Malformed JSON");
        return;
      }

      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        rejectUnauth(4002, "Message envelope must be a JSON object");
        return;
      }
      const msg = parsed as Record<string, unknown>;

      if (!authenticated) {
        if (
          msg.type !== "auth" ||
          typeof msg.clientNonce !== "string" ||
          msg.clientNonce.length < 16 ||
          typeof msg.proof !== "string"
        ) {
          rejectUnauth(4003, "Invalid auth payload");
          return;
        }

        const expectedClientProof = hmacHex(
          this.secretToken,
          `client-auth:${serverNonce}:${msg.clientNonce}`,
        );
        if (!timingSafeHexEqual(msg.proof, expectedClientProof)) {
          rejectUnauth(4003, "Invalid auth proof");
          return;
        }

        clearTimeout(authTimer);

        // Enforce single authenticated extension client; evict if existing socket is CLOSING or stale
        if (
          this.activeSocket &&
          (this.activeSocket.readyState === WebSocket.OPEN ||
            this.activeSocket.readyState === WebSocket.CLOSING)
        ) {
          const hbTimeout = this.config.heartbeatTimeoutMs ?? HEARTBEAT_TIMEOUT_MS;
          const isClosing = this.activeSocket.readyState === WebSocket.CLOSING;
          const staleExisting =
            isClosing || (this.lastPongAt > 0 && Date.now() - this.lastPongAt > hbTimeout);
          if (!staleExisting) {
            rejectUnauth(4009, "Another extension client is already connected");
            return;
          }
          const staleSock = this.activeSocket;
          this.stopHeartbeat();
          this.activeSocket = null;
          this.activeExtensionVersion = null;
          this.rejectPendingRpcs(this.activeGeneration, "Replaced stale extension client connection.");
          if (!isClosing) {
            try {
              staleSock.close(4008, "Replaced by reconnected extension client");
            } catch {
              // ignore
            }
          }
        }

        if (ws.readyState !== WebSocket.OPEN) {
          this.unauthSockets.delete(ws);
          return;
        }

        this.unauthSockets.delete(ws);
        authenticated = true;
        this.activeGeneration += 1;
        myGeneration = this.activeGeneration;
        this.activeSocket = ws;
        this.activeExtensionVersion =
          typeof msg.extensionVersion === "string" ? msg.extensionVersion : null;
        this.lastPongAt = Date.now();

        const serverProof = hmacHex(
          this.secretToken,
          `server-auth:${serverNonce}:${msg.clientNonce}`,
        );
        try {
          ws.send(JSON.stringify({ type: "auth_ok", proof: serverProof }));
        } catch (err) {
          this.logger.warn("Failed to send auth_ok on closing extension socket", {
            generation: myGeneration,
            error: String(err),
          });
          if (this.activeSocket === ws) {
            this.activeSocket = null;
            this.activeExtensionVersion = null;
          }
          return;
        }

        this.startHeartbeat(ws, myGeneration);
        this.logger.info("Chrome extension authenticated", {
          generation: myGeneration,
          extensionVersion: this.activeExtensionVersion,
        });
        for (const listener of this.connectedListeners) {
          try {
            listener();
          } catch (err) {
            this.logger.warn("Extension connection listener failed", { error: String(err) });
          }
        }
        return;
      }

      // Discard frames from stale generations
      if (this.activeSocket !== ws || myGeneration !== this.activeGeneration) {
        return;
      }

      if (msg.type === "pong") {
        this.lastPongAt = Date.now();
        return;
      }

      if (msg.type === "rpc_progress" && typeof msg.id === "string") {
        const pending = this.pendingRpcs.get(msg.id);
        if (!pending || pending.generation !== myGeneration) return;
        const progressObj =
          msg.progress && typeof msg.progress === "object" && !Array.isArray(msg.progress)
            ? (msg.progress as Record<string, unknown>)
            : null;
        const isKeepalive = progressObj?.keepalive === true;
        const remainingHard = pending.hardDeadlineMs - Date.now();
        if (!isKeepalive && remainingHard > 0) {
          clearTimeout(pending.timer);
          const nextWait = Math.min(pending.idleTimeoutMs, remainingHard);
          pending.timer = setTimeout(() => {
            this.pendingRpcs.delete(msg.id as string);
            pending.onTimeout?.();
            pending.reject(
              new Error(`Extension RPC "${pending.method}" timed out after ${pending.idleTimeoutMs}ms idle.`),
            );
          }, nextWait);
        }
        if (pending.onProgress && progressObj) {
          try {
            pending.onProgress(progressObj as unknown as RpcProgressEvent);
          } catch {
            // ignore listener errors
          }
        }
        return;
      }

      if (msg.type === "rpc_result" && typeof msg.id === "string") {
        const pending = this.pendingRpcs.get(msg.id);
        if (!pending || pending.generation !== myGeneration) {
          return;
        }
        this.pendingRpcs.delete(msg.id);
        clearTimeout(pending.timer);
        if (msg.ok === true) {
          pending.resolve(msg.result);
        } else {
          pending.reject(
            new Error(typeof msg.error === "string" ? msg.error : "Extension RPC failed"),
          );
        }
      }
    });

    ws.on("close", () => {
      clearTimeout(authTimer);
      this.unauthSockets.delete(ws);
      if (this.activeSocket === ws) {
        this.stopHeartbeat();
        this.activeSocket = null;
        this.activeExtensionVersion = null;
        this.rejectPendingRpcs(myGeneration, "Chrome extension disconnected before RPC completed.");
        this.logger.warn("Chrome extension disconnected", { generation: myGeneration });
      }
    });

    ws.on("error", () => {
      clearTimeout(authTimer);
      this.unauthSockets.delete(ws);
    });
  }

  private startHeartbeat(ws: WebSocket, generation: number): void {
    this.stopHeartbeat();
    const intervalMs = this.config.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
    const timeoutMs = this.config.heartbeatTimeoutMs ?? HEARTBEAT_TIMEOUT_MS;

    this.heartbeatTimer = setInterval(() => {
      if (this.activeSocket !== ws || this.activeGeneration !== generation) {
        this.stopHeartbeat();
        return;
      }
      if (Date.now() - this.lastPongAt > timeoutMs) {
        this.logger.warn("Extension heartbeat timed out; closing stale connection.");
        this.stopHeartbeat();
        this.activeSocket = null;
        this.activeExtensionVersion = null;
        this.rejectPendingRpcs(generation, "Chrome extension heartbeat timed out.");
        try {
          ws.close(4008, "Heartbeat timeout");
        } catch {
          // ignore
        }
        return;
      }
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: "ping", ts: Date.now() }));
        } catch {
          // socket transitioned to closing/closed
        }
      }
    }, intervalMs);
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private rejectPendingRpcs(generation: number, reason: string): void {
    for (const [id, pending] of this.pendingRpcs.entries()) {
      if (pending.generation === generation) {
        clearTimeout(pending.timer);
        this.pendingRpcs.delete(id);
        pending.reject(new Error(reason));
      }
    }
  }

  async callRpc<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 30_000,
    opts?: {
      onProgress?: (progress: RpcProgressEvent) => void;
      hardTimeoutMs?: number;
    },
  ): Promise<T> {
    if (!this.activeSocket || this.activeSocket.readyState !== WebSocket.OPEN) {
      throw new Error(
        `Chrome extension is not connected to ws://127.0.0.1:${this.port}${BRIDGE_PATH} (Google Chrome may be closed). ` +
          `Ensure Google Chrome is open so the extension auto-connects silently in the background; if newly installed, load extension/ in chrome://extensions.`,
      );
    }

    const id = crypto.randomUUID();
    const generation = this.activeGeneration;
    const serialized = JSON.stringify({ type: "rpc", id, method, params });

    if (Buffer.byteLength(serialized, "utf8") > MAX_PAYLOAD_BYTES) {
      throw new Error(`Outbound RPC payload for "${method}" exceeds ${MAX_PAYLOAD_BYTES} bytes.`);
    }

    const ws = this.activeSocket;
    const hardTimeoutMs = opts?.hardTimeoutMs ?? timeoutMs;
    const hardDeadlineMs = Date.now() + hardTimeoutMs;
    const initialWaitMs = Math.min(timeoutMs, hardTimeoutMs);
    const cancelJobId =
      method === "fast_generate" && typeof params.jobId === "string" ? params.jobId : null;
    const sendBestEffortCancel = () => {
      if (!cancelJobId) return;
      if (this.activeSocket && this.activeSocket.readyState === WebSocket.OPEN) {
        try {
          this.activeSocket.send(
            JSON.stringify({
              type: "rpc",
              id: `cancel-${crypto.randomUUID()}`,
              method: "cancel_fast_generate",
              params: { jobId: cancelJobId },
            }),
          );
        } catch {
          // ignore
        }
      }
    };
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        sendBestEffortCancel();
        reject(new Error(`Extension RPC "${method}" timed out after ${initialWaitMs}ms.`));
      }, initialWaitMs);

      this.pendingRpcs.set(id, {
        generation,
        method,
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
        idleTimeoutMs: timeoutMs,
        hardDeadlineMs,
        onProgress: opts?.onProgress,
        onTimeout: sendBestEffortCancel,
      });

      ws.send(serialized, (err) => {
        if (err) {
          const pending = this.pendingRpcs.get(id);
          if (pending) {
            clearTimeout(pending.timer);
            this.pendingRpcs.delete(id);
            reject(err);
          }
        }
      });
    });
  }

  async stop(): Promise<void> {
    this.stopHeartbeat();
    for (const [id, pending] of this.pendingRpcs.entries()) {
      clearTimeout(pending.timer);
      this.pendingRpcs.delete(id);
      pending.reject(new Error("Extension bridge server shutting down."));
    }
    for (const sock of this.unauthSockets) {
      try {
        sock.close(1001, "Server shutting down");
      } catch {
        // ignore
      }
    }
    this.unauthSockets.clear();
    if (this.activeSocket) {
      try {
        this.activeSocket.close(1001, "Server shutting down");
      } catch {
        // ignore
      }
      this.activeSocket = null;
    }
    const { wss, httpServer } = this;
    const timeout = setTimeout(() => {
      httpServer?.closeAllConnections?.();
      for (const client of wss?.clients ?? []) client.terminate();
    }, SHUTDOWN_GRACE_MS);
    try {
      await Promise.all([
        wss && new Promise<void>((resolve) => wss.close(() => resolve())),
        httpServer && new Promise<void>((resolve) => {
          httpServer.close(() => resolve());
          httpServer.closeIdleConnections?.();
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
    this.wss = null;
    this.httpServer = null;
    this.started = false;
  }
}
