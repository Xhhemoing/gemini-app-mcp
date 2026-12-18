import { spawn } from "node:child_process";
import { mkdir, open, readFile, stat, unlink } from "node:fs/promises";
import { Agent, request } from "node:http";
import { createConnection } from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { AppConfig } from "./types.js";

const START_LOCK_STALE_MS = 15_000;
const RETRY_DELAYS_MS = [250, 500, 800];

function probeLoopbackPort(port: number, timeoutMs = 250): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = createConnection({ host: "127.0.0.1", port });
    const done = (ok: boolean) => {
      sock.removeAllListeners();
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
  });
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

async function readBridgeToken(
  config: AppConfig,
  maxWaitMs = 0,
): Promise<string | undefined> {
  if (config.extensionToken) return config.extensionToken;
  const deadline = Date.now() + maxWaitMs;
  for (;;) {
    try {
      const stored = JSON.parse(await readFile(config.bridgeConfigPath, "utf8"));
      if (typeof stored?.token === "string" && stored.token.trim().length >= 32) {
        return stored.token.trim();
      }
    } catch {
      // Wait briefly if daemon just bound port before bridge.json flush completes.
    }
    if (Date.now() >= deadline) return undefined;
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function tryAcquireStartLock(lockPath: string): Promise<boolean> {
  await mkdir(path.dirname(lockPath), { recursive: true }).catch(() => {});
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fh = await open(lockPath, "wx");
      await fh.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }), "utf8");
      await fh.close();
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") return false;
      const info = await stat(lockPath).catch(() => null);
      if (info && Date.now() - info.mtimeMs > START_LOCK_STALE_MS) {
        let holderAlive = false;
        try {
          const parsed = JSON.parse(await readFile(lockPath, "utf8")) as { pid?: number };
          if (typeof parsed?.pid === "number") {
            holderAlive = isPidAlive(parsed.pid);
          }
        } catch {
          holderAlive = false;
        }
        if (!holderAlive) {
          await unlink(lockPath).catch(() => {});
          continue;
        }
      }
      return false;
    }
  }
  return false;
}

async function ensureDefaultDaemonListening(config: AppConfig): Promise<void> {
  if (process.env.GEMINI_NO_AUTO_SERVE === "1") {
    return;
  }
  if (await probeLoopbackPort(config.extensionPort)) return;

  const lockSuffix = config.extensionPort === 17_321 ? "" : `-${config.extensionPort}`;
  const lockPath = path.join(path.dirname(config.bridgeConfigPath), `daemon-start${lockSuffix}.lock`);
  const acquired = await tryAcquireStartLock(lockPath);
  try {
    if (acquired && !(await probeLoopbackPort(config.extensionPort))) {
      const entryPath = fileURLToPath(new URL("./index.js", import.meta.url));
      const serveArgs = [entryPath, "--serve", "--extension-port", String(config.extensionPort)];
      if (config.authUser) {
        serveArgs.push("--auth-user", config.authUser);
      }
      if (config.authUserPool && config.authUserPool.length > 0) {
        serveArgs.push("--auth-user-pool", config.authUserPool.join(","));
      }
      const child = spawn(process.execPath, serveArgs, {
        detached: true,
        windowsHide: true,
        stdio: "ignore",
      });
      child.unref();
    }

    for (let i = 0; i < 24; i++) {
      await new Promise((r) => setTimeout(r, 150));
      if (await probeLoopbackPort(config.extensionPort)) return;
    }
  } finally {
    if (acquired) {
      await unlink(lockPath).catch(() => {});
    }
  }
}

export async function connectToBackground(config: AppConfig): Promise<void> {
  const [, preReadToken] = await Promise.all([
    ensureDefaultDaemonListening(config),
    readBridgeToken(config, 0),
  ]);
  let token = preReadToken ?? (await readBridgeToken(config, 2_250));
  if (!token) throw new Error("Start Gemini App MCP background service first.");

  const agent = new Agent({
    keepAlive: true,
    keepAliveMsecs: 30_000,
    maxSockets: 16,
    scheduling: "fifo",
  });
  const controlAgent = new Agent({
    keepAlive: true,
    keepAliveMsecs: 30_000,
    maxSockets: 4,
    scheduling: "fifo",
  });
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
  let shuttingDown = false;
  let protocolVersion: string | undefined;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const exit = () => process.exit(0);
    setTimeout(exit, 150).unref();
    input.close();
    process.stdin.pause();
    agent.destroy();
    controlAgent.destroy();
    process.stdout.write("", exit);
  };
  for (const event of ["end", "close", "error"] as const) {
    process.stdin.once(event, shutdown);
  }
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  process.stdout.once("error", shutdown);
  input.on("error", shutdown);
  input.on("line", (line) => {
    if (shuttingDown) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!message || message.jsonrpc !== "2.0") return;

    let failed = false;
    const fail = (detail?: string) => {
      if (shuttingDown || failed || message.id === undefined) return;
      failed = true;
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: message.id,
        error: {
          code: -32603,
          message: detail
            ? `Gemini App MCP background service request failed (${detail}).`
            : "Gemini App MCP background service request failed.",
        },
      }) + "\n");
    };
    const wantsProgressStream =
      message?.params &&
      typeof message.params === "object" &&
      message.params._meta &&
      typeof message.params._meta === "object" &&
      message.params._meta.progressToken !== undefined;
    const isFastControl =
      message.method === "initialize" ||
      message.method === "ping" ||
      (typeof message.method === "string" &&
        (message.method.startsWith("notifications/") || message.method.endsWith("/list")));
    const sendUpstream = (attempt: number) => {
      // Leave headroom inside Codex's 30s startup budget when the daemon is busy.
      const startup = message.method === "initialize" || message.method === "tools/list";
      const upstreamTimeoutMs = startup ? 25_000 : isFastControl ? 8_000 : 660_000;
      let totalDeadline: ReturnType<typeof setTimeout> | undefined;
      const clearDeadline = () => {
        if (totalDeadline !== undefined) {
          clearTimeout(totalDeadline);
          totalDeadline = undefined;
        }
      };
      const upstream = request({
        hostname: "127.0.0.1",
        port: config.extensionPort,
        path: "/mcp",
        method: "POST",
        agent: isFastControl ? controlAgent : agent,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(line),
          ...(protocolVersion ? { "MCP-Protocol-Version": protocolVersion } : {}),
          ...(wantsProgressStream ? { "X-Gemini-Stream-Progress": "1" } : {}),
        },
      }, (response) => {
        if (response.statusCode === 401 && attempt === 0 && !shuttingDown && !config.extensionToken) {
          clearDeadline();
          response.resume();
          void readBridgeToken(config, 1_000)
            .then((refreshed) => {
              if (refreshed && refreshed !== token && !shuttingDown) {
                token = refreshed;
                sendUpstream(attempt + 1);
              } else {
                fail("HTTP 401");
              }
            })
            .catch(() => fail("HTTP 401"));
          return;
        }
        if (response.statusCode !== 200) {
          clearDeadline();
          response.resume();
          if (response.statusCode !== 202) fail(`HTTP ${response.statusCode ?? "unknown"}`);
          return;
        }
        const contentType = String(response.headers["content-type"] ?? "").toLowerCase();
        response.setEncoding("utf8");
        response.once("error", (err) => {
          clearDeadline();
          fail(err.message);
        });
        response.once("close", clearDeadline);
        if (contentType.includes("text/event-stream")) {
          let sseBuffer = "";
          let deliveredResult = false;
          const emitEventBlock = (block: string) => {
            if (shuttingDown) return;
            const dataLines: string[] = [];
            for (const rawLine of block.split(/\r?\n/)) {
              if (rawLine.startsWith("data:")) {
                dataLines.push(rawLine.slice(5).trimStart());
              }
            }
            if (dataLines.length === 0) return;
            const payload = dataLines.join("\n").trim();
            if (!payload) return;
            try {
              const parsed = JSON.parse(payload);
              if (message.method === "initialize" && typeof parsed?.result?.protocolVersion === "string") {
                protocolVersion = parsed.result.protocolVersion;
              }
              if (parsed?.id !== undefined && parsed.id === message.id) {
                deliveredResult = true;
              }
              process.stdout.write(JSON.stringify(parsed) + "\n");
            } catch {
              // ignore non-JSON SSE keepalives
            }
          };
          response.on("data", (chunk: string) => {
            sseBuffer += chunk;
            let sep;
            while ((sep = sseBuffer.search(/\r?\n\r?\n/)) !== -1) {
              const block = sseBuffer.slice(0, sep);
              sseBuffer = sseBuffer.slice(sep).replace(/^\r?\n\r?\n/, "");
              emitEventBlock(block);
            }
          });
          response.once("end", () => {
            clearDeadline();
            if (shuttingDown) return;
            if (sseBuffer.trim()) emitEventBlock(sseBuffer);
            if (!deliveredResult && message.id !== undefined) {
              fail("SSE stream ended without JSON-RPC response");
            }
          });
          return;
        }
        let body = "";
        response.on("data", (chunk: string) => { body += chunk; });
        response.once("end", () => {
          clearDeadline();
          if (shuttingDown) return;
          try {
            const reply = JSON.parse(body);
            if (message.method === "initialize" && typeof reply?.result?.protocolVersion === "string") {
              protocolVersion = reply.result.protocolVersion;
            }
            process.stdout.write(JSON.stringify(reply) + "\n");
          } catch {
            fail("invalid JSON response");
          }
        });
      });
      upstream.setNoDelay(true);
      upstream.setTimeout(upstreamTimeoutMs, () => {
        clearDeadline();
        upstream.destroy(new Error(`upstream timeout after ${upstreamTimeoutMs}ms`));
      });
      totalDeadline = setTimeout(() => {
        upstream.destroy(new Error(`upstream deadline exceeded after ${upstreamTimeoutMs + 15_000}ms`));
      }, upstreamTimeoutMs + 15_000);
      totalDeadline.unref();
      const isIdempotentMethod =
        isFastControl ||
        message.method === "resources/read" ||
        message.method === "prompts/get";
      let requestFlushed = false;
      upstream.once("close", clearDeadline);
      upstream.once("error", (err: NodeJS.ErrnoException) => {
        clearDeadline();
        const canRetryCode =
          err?.code === "ECONNREFUSED" ||
          (err?.code === "ECONNRESET" && (isIdempotentMethod || !requestFlushed));
        if (
          attempt < RETRY_DELAYS_MS.length &&
          !shuttingDown &&
          canRetryCode &&
          process.env.GEMINI_NO_AUTO_SERVE !== "1"
        ) {
          const waitMs = RETRY_DELAYS_MS[attempt];
          void new Promise((r) => setTimeout(r, waitMs))
            .then(() => ensureDefaultDaemonListening(config))
            .then(async () => {
              const refreshed = await readBridgeToken(config, 1_500);
              if (refreshed) token = refreshed;
              if (!shuttingDown) sendUpstream(attempt + 1);
            })
            .catch(() => fail(err.message));
          return;
        }
        fail(err?.code || err?.message);
      });
      upstream.end(line, () => {
        requestFlushed = true;
      });
    };
    sendUpstream(0);
  });
}
