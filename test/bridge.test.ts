import crypto from "node:crypto";
import fs from "node:fs/promises";
import { once } from "node:events";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { loadConfig } from "../src/config.js";
import { ExtensionBridgeServer, loadOrCreateBridgeConfig, loadOrCreateBridgeToken } from "../src/extension/bridge.js";
import { createLogger } from "../src/logger.js";

function hmacHex(secret: string, msg: string): string {
  return crypto.createHmac("sha256", secret).update(msg, "utf8").digest("hex");
}

async function connectAuthenticatedClient(
  port: number,
  token: string,
  origin: string,
): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/gemini-mcp`, {
    headers: { Origin: origin },
  });

  await new Promise<void>((resolve, reject) => {
    let serverNonce = "";
    let clientNonce = "";

    ws.once("error", reject);
    ws.once("close", (code, reason) => {
      reject(new Error(`Closed before auth_ok: ${code} ${reason.toString()}`));
    });
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      if (msg.type === "challenge" && typeof msg.serverNonce === "string") {
        serverNonce = msg.serverNonce;
        clientNonce = crypto.randomBytes(24).toString("hex");
        ws.send(
          JSON.stringify({
            type: "auth",
            clientNonce,
            proof: hmacHex(token, `client-auth:${serverNonce}:${clientNonce}`),
            extensionVersion: "2.0.0",
          }),
        );
      } else if (msg.type === "auth_ok" && typeof msg.proof === "string") {
        const expected = hmacHex(token, `server-auth:${serverNonce}:${clientNonce}`);
        if (msg.proof !== expected) {
          reject(new Error("Invalid server proof"));
          return;
        }
        resolve();
      }
    });
  });

  return ws;
}

describe("ExtensionBridgeServer security & lifecycle", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn().catch(() => {});
    }
  });

  it("persists setup fields together and reads the saved port unless overridden", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-bridge-config-test-"));
    cleanups.push(() => fs.rm(tempDir, { recursive: true, force: true }));
    const configPath = path.join(tempDir, "bridge.json");
    const [initial, startup] = await Promise.all([
      loadOrCreateBridgeConfig(configPath, { port: 17_322, authUser: "1", authUserPool: ["1", "2"] }),
      loadOrCreateBridgeToken(configPath),
    ]);
    expect(startup.token).toBe(initial.config.token);
    expect([initial.created, startup.created].filter(Boolean)).toHaveLength(1);

    const updated = await loadOrCreateBridgeToken(configPath, undefined, 17_323);
    expect(updated).toMatchObject({ token: initial.config.token, created: false });
    const saved = JSON.parse(await fs.readFile(configPath, "utf8"));
    expect(saved).toEqual({ ...initial.config, port: 17_323 });
    expect(saved).toMatchObject({ port: 17_323, authUser: "1", authUserPool: ["1", "2"] });

    const env = { GEMINI_BRIDGE_CONFIG_PATH: configPath };
    expect(loadConfig([], env)).toMatchObject({
      extensionPort: 17_323,
      authUser: "1",
      authUserPool: ["1", "2"],
    });
    expect(loadConfig([], { ...env, GEMINI_EXTENSION_PORT: "17324" }).extensionPort).toBe(17_324);
    expect(loadConfig(["--extension-port", "17325"], env).extensionPort).toBe(17_325);
    expect(await fs.readdir(tempDir)).toEqual(["bridge.json"]);
  });

  it("enforces Origin/path checks, mutual HMAC auth, single client, RPC roundtrip, and disconnect cleanup", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-bridge-test-"));
    cleanups.push(() => fs.rm(tempDir, { recursive: true, force: true }));

    const token = crypto.randomBytes(32).toString("hex");
    const extOrigin = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const bridge = new ExtensionBridgeServer(
      {
        port: 0,
        token,
        extensionId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        bridgeConfigPath: path.join(tempDir, "bridge.json"),
        heartbeatIntervalMs: 500,
        heartbeatTimeoutMs: 1_500,
        authTimeoutMs: 500,
      },
      createLogger(false),
    );
    await bridge.start((req, res) => res.writeHead(200).end(req.method));
    cleanups.push(() => bridge.stop());

    const endpoint = `http://127.0.0.1:${bridge.port}/mcp`;
    const headers = { Authorization: `Bearer ${token}` };
    const get = await fetch(endpoint, { headers });
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toBe("POST, DELETE");
    expect((await fetch(endpoint, { method: "DELETE" })).status).toBe(401);
    expect((await fetch(endpoint, {
      method: "DELETE", headers: { ...headers, Origin: "https://evil.example.com" },
    })).status).toBe(403);
    const deleted = await fetch(endpoint, { method: "DELETE", headers });
    expect(deleted.status).toBe(204);
    expect(await deleted.text()).toBe("");
    const posted = await fetch(endpoint, { method: "POST", headers });
    expect(posted.status).toBe(200);
    expect(await posted.text()).toBe("POST");

    // 1. Reject arbitrary web Origin (CSWSH protection)
    await expect(
      new Promise<void>((resolve, reject) => {
        const badWs = new WebSocket(`ws://127.0.0.1:${bridge.port}/gemini-mcp`, {
          headers: { Origin: "https://evil.example.com" },
        });
        badWs.once("open", () => resolve());
        badWs.once("error", reject);
      }),
    ).rejects.toThrow(/403/);

    // 2. Reject wrong path (e.g. token in query string)
    await expect(
      new Promise<void>((resolve, reject) => {
        const badPath = new WebSocket(`ws://127.0.0.1:${bridge.port}/gemini-mcp?token=${token}`, {
          headers: { Origin: extOrigin },
        });
        badPath.once("open", () => resolve());
        badPath.once("error", reject);
      }),
    ).rejects.toThrow(/403/);

    // 3a. Reject non-object JSON envelopes (e.g. null) cleanly with 4002 without crashing
    const nullEnvelopeCode = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}/gemini-mcp`, {
        headers: { Origin: extOrigin },
      });
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as { type: string };
        if (msg.type === "challenge") {
          ws.send("null");
        }
      });
      ws.once("close", (code) => resolve(code));
    });
    expect(nullEnvelopeCode).toBe(4002);

    // 3b. Reject wrong HMAC proof
    const badProofCode = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}/gemini-mcp`, {
        headers: { Origin: extOrigin },
      });
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as { type: string };
        if (msg.type === "challenge") {
          ws.send(
            JSON.stringify({
              type: "auth",
              clientNonce: "0123456789abcdef0123456789abcdef",
              proof: "deadbeef",
            }),
          );
        }
      });
      ws.once("close", (code) => resolve(code));
    });
    expect(badProofCode).toBe(4003);

    // 4. Valid mutual HMAC auth succeeds
    const client1 = await connectAuthenticatedClient(bridge.port, token, extOrigin);
    cleanups.push(async () => client1.close());
    expect(bridge.isClientConnected()).toBe(true);
    expect(bridge.extensionVersion).toBe("2.0.0");

    // 5. Reject duplicate authenticated client with code 4009
    await expect(connectAuthenticatedClient(bridge.port, token, extOrigin)).rejects.toThrow(
      /4009/,
    );

    // 6. RPC roundtrip + heartbeat pong
    client1.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as {
        type: string;
        id?: string;
        method?: string;
        params?: { x?: number };
      };
      if (msg.type === "ping") {
        client1.send(JSON.stringify({ type: "pong" }));
      } else if (msg.type === "rpc" && msg.method === "echo") {
        client1.send(
          JSON.stringify({
            type: "rpc_result",
            id: msg.id,
            ok: true,
            result: { doubled: (msg.params?.x ?? 0) * 2 },
          }),
        );
      }
    });

    const rpcRes = await bridge.callRpc<{ doubled: number }>("echo", { x: 21 });
    expect(rpcRes.doubled).toBe(42);

    // 7. Disconnect rejects pending RPC cleanly without replay
    const inflight = bridge.callRpc("never_answers", {}, 5_000);
    client1.close();
    await expect(inflight).rejects.toThrow(/disconnected/i);
    expect(bridge.isClientConnected()).toBe(false);
  });

  it("cancels a silent generation at its hard deadline when it precedes the idle timeout", async () => {
    const token = crypto.randomBytes(32).toString("hex");
    const extensionId = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const bridge = new ExtensionBridgeServer(
      { port: 0, token, extensionId, bridgeConfigPath: "unused" },
      createLogger(false),
    );
    await bridge.start();
    cleanups.push(() => bridge.stop());
    const client = await connectAuthenticatedClient(bridge.port, token, `chrome-extension://${extensionId}`);
    cleanups.push(async () => client.close());

    const cancellation = new Promise<unknown>((resolve) => {
      client.on("message", (raw) => {
        const message = JSON.parse(raw.toString());
        if (message.method === "cancel_fast_generate") resolve(message);
      });
    });
    await expect(
      bridge.callRpc("fast_generate", { jobId: "silent-job" }, 1_000, { hardTimeoutMs: 50 }),
    ).rejects.toThrow(/timed out after 50ms/);
    await expect(cancellation).resolves.toMatchObject({
      method: "cancel_fast_generate",
      params: { jobId: "silent-job" },
    });
  });

  it("releases the port with an idle HTTP connection and an open SSE response", async () => {
    const token = crypto.randomBytes(32).toString("hex");
    const bridge = new ExtensionBridgeServer(
      { port: 0, token, bridgeConfigPath: "unused" },
      createLogger(false),
    );
    await bridge.start((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.flushHeaders();
    });
    cleanups.push(() => bridge.stop());
    const port = bridge.port;
    const endpoint = `http://127.0.0.1:${port}/mcp`;
    const agent = new http.Agent({ keepAlive: true });
    cleanups.push(async () => agent.destroy());
    const headers = { Authorization: `Bearer ${token}` };

    const idleRequest = http.get(endpoint, { agent, headers });
    const [idle] = await once(idleRequest, "response") as [http.IncomingMessage];
    const idleClosed = once(idle.socket, "close");
    const idleReady = once(agent, "free");
    idle.resume();
    await idleReady;

    const streamRequest = http.request(endpoint, { method: "POST", headers });
    streamRequest.end();
    const [stream] = await once(streamRequest, "response") as [http.IncomingMessage];
    stream.on("error", () => {});
    const streamClosed = new Promise<void>((resolve) => stream.once("close", resolve));
    cleanups.push(async () => { stream.destroy(); });

    const stopped = bridge.stop();
    try {
      await expect(Promise.race([
        Promise.all([stopped, idleClosed, streamClosed]).then(() => "closed"),
        setTimeout(2_500, "timed out", { ref: false }),
      ])).resolves.toBe("closed");
      expect(stream.aborted).toBe(true);
    } finally {
      stream.destroy();
      await stopped;
    }

    const replacement = http.createServer();
    replacement.listen(port, "127.0.0.1");
    try {
      await once(replacement, "listening");
    } finally {
      replacement.close();
    }
  });

  it("closes silent client on heartbeat timeout (4008)", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-hb-test-"));
    cleanups.push(() => fs.rm(tempDir, { recursive: true, force: true }));

    const token = crypto.randomBytes(32).toString("hex");
    const extOrigin = "chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const bridge = new ExtensionBridgeServer(
      {
        port: 0,
        token,
        extensionId: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        bridgeConfigPath: path.join(tempDir, "bridge.json"),
        heartbeatIntervalMs: 120,
        heartbeatTimeoutMs: 320,
      },
      createLogger(false),
    );
    await bridge.start();
    cleanups.push(() => bridge.stop());

    const ws = await connectAuthenticatedClient(bridge.port, token, extOrigin);
    const pendingRpcErr = bridge.callRpc("stalled_rpc", {}, 5_000).catch((err: Error) => err);
    const closedCode = await new Promise<number>((resolve) => {
      ws.once("close", (code) => resolve(code));
    });
    expect(closedCode).toBe(4008);
    const rpcErr = await pendingRpcErr;
    expect(rpcErr).toBeInstanceOf(Error);
    expect((rpcErr as Error).message).toMatch(/heartbeat|disconnected/i);
    // Reconnect immediately after 4008 must succeed without 4009 lock
    const ws2 = await connectAuthenticatedClient(bridge.port, token, extOrigin);
    cleanups.push(async () => ws2.close());
    expect(bridge.isClientConnected()).toBe(true);
  });

  it("serializes concurrent start() and stop() without leaking an active listener", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-race-test-"));
    cleanups.push(() => fs.rm(tempDir, { recursive: true, force: true }));

    const bridge = new ExtensionBridgeServer(
      {
        port: 0,
        bridgeConfigPath: path.join(tempDir, "bridge.json"),
      },
      createLogger(false),
    );
    const s1 = bridge.start();
    const s2 = bridge.start();
    const stopPromise = bridge.stop();
    await Promise.all([s1, s2, stopPromise]);
    expect(bridge.isClientConnected()).toBe(false);
    // Subsequent start after clean stop must work cleanly
    await bridge.start();
    cleanups.push(() => bridge.stop());
    expect(bridge.port).toBeGreaterThan(0);
  });

  it("serves staged binary upload blobs over authenticated loopback HTTP with strict CORS and release cleanup", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-blob-test-"));
    cleanups.push(() => fs.rm(tempDir, { recursive: true, force: true }));

    const filePath = path.join(tempDir, "sample.mp4");
    const payload = crypto.randomBytes(64 * 1024);
    await fs.writeFile(filePath, payload);

    const token = crypto.randomBytes(32).toString("hex");
    const extId = "cccccccccccccccccccccccccccccccc";
    const extOrigin = `chrome-extension://${extId}`;
    const bridge = new ExtensionBridgeServer(
      {
        port: 0,
        token,
        extensionId: extId,
        bridgeConfigPath: path.join(tempDir, "bridge.json"),
      },
      createLogger(false),
    );
    await bridge.start();
    cleanups.push(() => bridge.stop());

    const blobId = bridge.stageUploadFile({
      filePath,
      bytes: payload.byteLength,
      mimeType: "video/mp4",
      name: "sample.mp4",
    });
    expect(blobId).toMatch(/^[a-f0-9]{48}$/);

    const baseUrl = `http://127.0.0.1:${bridge.port}/v1/upload-blob/${blobId}`;
    const httpReq = (opts: { method: string; headers?: Record<string, string> }) =>
      new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
        const req = http.request(baseUrl, opts, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) }));
        });
        req.on("error", reject);
        req.end();
      });

    // OPTIONS preflight allowed for extension origin
    const preflight = await httpReq({ method: "OPTIONS", headers: { Origin: extOrigin } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers["access-control-allow-origin"]).toBe(extOrigin);
    expect(preflight.headers["access-control-allow-headers"]).toBe("Authorization");

    // Wrong Origin rejected with 403
    const badOrigin = await httpReq({
      method: "GET",
      headers: { Origin: "https://evil.example.com", Authorization: `Bearer ${token}` },
    });
    expect(badOrigin.status).toBe(403);

    // Wrong Token rejected with 401
    const badToken = await httpReq({
      method: "GET",
      headers: { Origin: extOrigin, Authorization: "Bearer wrong" },
    });
    expect(badToken.status).toBe(401);

    // Valid GET streams exact bytes and keeps entry until released
    const ok1 = await httpReq({
      method: "GET",
      headers: { Origin: extOrigin, Authorization: `Bearer ${token}` },
    });
    expect(ok1.status).toBe(200);
    expect(ok1.headers["content-type"]).toBe("application/octet-stream");
    expect(ok1.headers["cache-control"]).toBe("no-store");
    expect(ok1.body.equals(payload)).toBe(true);

    // Release clears staged entry -> 404
    bridge.releaseUploadBlobs([blobId]);
    const afterRelease = await httpReq({
      method: "GET",
      headers: { Origin: extOrigin, Authorization: `Bearer ${token}` },
    });
    expect(afterRelease.status).toBe(404);
  });
});
