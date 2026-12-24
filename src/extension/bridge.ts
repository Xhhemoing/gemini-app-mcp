import { loadOrCreateBridgeToken } from "./bridge-config.js";
import crypto from "node:crypto";
import http from "node:http";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import type { Logger } from "../logger.js";

import type { RpcProgressEvent } from "../types.js";

const BRIDGE_PATH = "/gemini-mcp";
const MAX_PAYLOAD_BYTES = 16 * 1024 * 1024; // 16 MiB
const MAX_UNAUTH_SOCKETS = 4;
const AUTH_TIMEOUT_MS = 5_000;
const HEARTBEAT_INTERVAL_MS = 12_000;
const HEARTBEAT_TIMEOUT_MS = 60_000;
const RECONNECT_GRACE_MS = 35_000;
const SHUTDOWN_GRACE_MS = 1_000;

export interface BridgeConfig {
  port: number;
  token?: string;
  extensionId?: string;
  allowedTestOrigin?: string;
  bridgeConfigPath: string;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  reconnectGraceMs?: number;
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
  resilientOnDisconnect: boolean;
  waitingReconnect?: boolean;
  disconnectGraceTimer?: NodeJS.Timeout;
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

export { loadOrCreateBridgeConfig, loadOrCreateBridgeToken, updateBridgeAccountConfig } from "./bridge-config.js";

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
  private readonly accountPrefsListeners = new Set<
    (prefs: { primarySlot?: string | null; authUserPool?: string[] }) => void
  >();
  private readonly pendingRpcs = new Map<string, PendingRpc>();
  private started = false;
  private startPromise: Promise<void> | null = null;
  private stopRequested = false;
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

  waitForClientConnected(timeoutMs = 10_000): Promise<boolean> {
    if (this.isClientConnected()) {
      return Promise.resolve(true);
    }
    const waitMs = Math.max(0, Math.floor(timeoutMs));
    if (waitMs === 0) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const cleanup = () => {
        unsubscribe();
        clearTimeout(timer);
      };
      const unsubscribe = this.onClientConnected(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(this.isClientConnected());
      });
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(this.isClientConnected());
      }, waitMs);
      timer.unref?.();
      // Guard against a connection completing right before listener registration.
      if (this.isClientConnected() && !settled) {
        settled = true;
        cleanup();
        resolve(true);
      }
    });
  }

  onAccountPrefs(
    listener: (prefs: { primarySlot?: string | null; authUserPool?: string[] }) => void,
  ): () => void {
    this.accountPrefsListeners.add(listener);
    return () => { this.accountPrefsListeners.delete(listener); };
  }

  sendAccountPrefs(prefs: { primarySlot?: string | null; authUserPool?: string[] }): void {
    if (!this.activeSocket || this.activeSocket.readyState !== WebSocket.OPEN) return;
    try {
      this.activeSocket.send(
        JSON.stringify({
          type: "sync_account_prefs",
          ...(prefs.primarySlot !== undefined ? { primarySlot: prefs.primarySlot ?? "" } : {}),
          ...(prefs.authUserPool !== undefined ? { authUserPool: prefs.authUserPool } : {}),
        }),
      );
    } catch {
      // ignore send errors on closing socket
    }
  }

  async start(handleMcp?: http.RequestListener): Promise<void> {
    if (this.started) return;
    if (this.startPromise) return this.startPromise;
    this.stopRequested = false;
    const p = this.startInternal(handleMcp).finally(() => {
      if (this.startPromise === p) this.startPromise = null;
    });
    this.startPromise = p;
    return p;
  }

  private async startInternal(handleMcp?: http.RequestListener): Promise<void> {
    const tokenInfo = await loadOrCreateBridgeToken(
      this.config.bridgeConfigPath,
      this.config.token,
      this.config.port || 17_321,
    );
    if (this.stopRequested) return;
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

    if (this.stopRequested) {
      await this.closeListeners();
      return;
    }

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

      // Any valid inbound frame on the authenticated socket proves liveness under heavy concurrency.
      this.lastPongAt = Date.now();

      if (msg.type === "pong") {
        return;
      }

      if (msg.type === "sync_inflight") {
        const buffered = Array.isArray(msg.bufferedResults) ? msg.bufferedResults : [];
        for (const rawItem of buffered) {
          if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) continue;
          const item = rawItem as Record<string, unknown>;
          if (typeof item.id !== "string") continue;
          const pending = this.pendingRpcs.get(item.id);
          if (!pending) continue;
          this.pendingRpcs.delete(item.id);
          clearTimeout(pending.timer);
          if (pending.disconnectGraceTimer) {
            clearTimeout(pending.disconnectGraceTimer);
            pending.disconnectGraceTimer = undefined;
          }
          if (item.ok === true) {
            pending.resolve(item.result);
          } else {
            pending.reject(
              new Error(typeof item.error === "string" ? item.error : "Extension RPC failed"),
            );
          }
        }
        const activeIds = Array.isArray(msg.activeIds)
          ? msg.activeIds.filter((id): id is string => typeof id === "string")
          : [];
        const activeSet = new Set(activeIds);
        for (const [id, pending] of this.pendingRpcs.entries()) {
          if (!pending.waitingReconnect) continue;
          if (pending.disconnectGraceTimer) {
            clearTimeout(pending.disconnectGraceTimer);
            pending.disconnectGraceTimer = undefined;
          }
          if (activeSet.has(id)) {
            pending.waitingReconnect = false;
            pending.generation = myGeneration;
          } else {
            this.pendingRpcs.delete(id);
            clearTimeout(pending.timer);
            pending.reject(
              new Error(`BRIDGE_SW_RESTARTED: Extension reconnected without active RPC "${id}".`),
            );
          }
        }
        return;
      }

      if (msg.type === "account_prefs") {
        let primarySlot: string | null | undefined;
        if (msg.primarySlot === null || (typeof msg.primarySlot === "string" && msg.primarySlot.trim() === "")) {
          primarySlot = null;
        } else if (typeof msg.primarySlot === "number" && Number.isInteger(msg.primarySlot) && msg.primarySlot >= 0 && msg.primarySlot <= 999) {
          primarySlot = String(msg.primarySlot);
        } else if (typeof msg.primarySlot === "string" && /^\d{1,3}$/.test(msg.primarySlot.trim())) {
          primarySlot = String(Number(msg.primarySlot.trim()));
        }
        let authUserPool: string[] | undefined;
        if (Array.isArray(msg.authUserPool)) {
          const uniquePool: string[] = [];
          for (const raw of msg.authUserPool.slice(0, 32)) {
            const clean = String(raw ?? "").trim();
            if (/^\d{1,3}$/.test(clean)) {
              const canon = String(Number(clean));
              if (!uniquePool.includes(canon) && uniquePool.length < 16) uniquePool.push(canon);
            }
          }
          authUserPool = uniquePool;
        }
        if (primarySlot === undefined && authUserPool === undefined) return;
        for (const listener of this.accountPrefsListeners) {
          try {
            listener({
              ...(primarySlot !== undefined ? { primarySlot } : {}),
              ...(authUserPool !== undefined ? { authUserPool } : {}),
            });
          } catch (err) {
            this.logger.warn("Account prefs listener failed", { error: String(err) });
          }
        }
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
        if (pending.disconnectGraceTimer) {
          clearTimeout(pending.disconnectGraceTimer);
          pending.disconnectGraceTimer = undefined;
        }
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

  private rejectPendingRpcs(
    generation: number,
    reason: string,
    opts?: { forceAll?: boolean },
  ): void {
    const forceAll = opts?.forceAll === true;
    const graceMs = this.config.reconnectGraceMs ?? RECONNECT_GRACE_MS;
    for (const [id, pending] of this.pendingRpcs.entries()) {
      if (pending.generation !== generation) continue;
      if (!forceAll && pending.resilientOnDisconnect) {
        if (pending.waitingReconnect) continue;
        pending.waitingReconnect = true;
        const remainingHard = Math.max(1_000, pending.hardDeadlineMs - Date.now());
        const waitMs = Math.min(graceMs, remainingHard);
        if (pending.disconnectGraceTimer) {
          clearTimeout(pending.disconnectGraceTimer);
        }
        pending.disconnectGraceTimer = setTimeout(() => {
          pending.disconnectGraceTimer = undefined;
          if (!this.pendingRpcs.has(id) || !pending.waitingReconnect) return;
          this.pendingRpcs.delete(id);
          clearTimeout(pending.timer);
          pending.reject(new Error(reason));
        }, waitMs);
        pending.disconnectGraceTimer.unref?.();
        continue;
      }
      clearTimeout(pending.timer);
      if (pending.disconnectGraceTimer) {
        clearTimeout(pending.disconnectGraceTimer);
        pending.disconnectGraceTimer = undefined;
      }
      this.pendingRpcs.delete(id);
      pending.reject(new Error(reason));
    }
  }

  async callRpc<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 30_000,
    opts?: {
      onProgress?: (progress: RpcProgressEvent) => void;
      hardTimeoutMs?: number;
      resilientOnDisconnect?: boolean;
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
    const payloadBytes = Buffer.byteLength(serialized, "utf8");

    if (payloadBytes > MAX_PAYLOAD_BYTES) {
      throw new Error(`Outbound RPC payload for "${method}" exceeds ${MAX_PAYLOAD_BYTES} bytes.`);
    }

    const ws = this.activeSocket;
    if (this.pendingRpcs.size >= 128) {
      throw new Error(
        `Extension RPC queue saturated (${this.pendingRpcs.size} in-flight requests); retry after active calls settle.`,
      );
    }
    if (ws.bufferedAmount + payloadBytes > 32 * 1024 * 1024) {
      throw new Error(
        `Extension WebSocket outbound buffer saturated (${ws.bufferedAmount} bytes queued); refusing "${method}".`,
      );
    }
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
        resilientOnDisconnect: Boolean(opts?.resilientOnDisconnect),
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
    this.stopRequested = true;
    if (this.startPromise) {
      await this.startPromise.catch(() => {});
    }
    await this.closeListeners();
  }

  private async closeListeners(): Promise<void> {
    this.stopHeartbeat();
    for (const [id, pending] of this.pendingRpcs.entries()) {
      clearTimeout(pending.timer);
      if (pending.disconnectGraceTimer) {
        clearTimeout(pending.disconnectGraceTimer);
        pending.disconnectGraceTimer = undefined;
      }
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
    for (const listener of [...this.connectedListeners]) {
      try {
        listener();
      } catch {
        // ignore
      }
    }
    this.connectedListeners.clear();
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
