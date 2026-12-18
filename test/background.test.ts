import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { setTimeout } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { expect, it, vi } from "vitest";
import { createBackgroundMcpHandler } from "../src/background.js";
import type { ExtensionDriver } from "../src/drivers/extension-driver.js";
import type { JobManager } from "../src/core/job-manager.js";
import type { GeminiDriver } from "../src/drivers/types.js";
import { registerStatusTools } from "../src/tools/status.js";

it("opens the managed tab after Chrome connects during wait_for_ready", async () => {
  let inspected = false;
  const driver = {
    connectionMode: "extension",
    inspectSession: async ({ ensureOpen }: { ensureOpen: boolean }) => {
      const ready = inspected && ensureOpen;
      inspected = true;
      return { status: ready ? "ready" : "disconnected" };
    },
  } as GeminiDriver;
  const server = new McpServer({ name: "gemini-ready-test", version: "1" });
  registerStatusTools(server, driver, {} as JobManager);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "gemini-ready-client", version: "1" });
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const response = await client.callTool({
      name: "gemini_wait_for_ready",
      arguments: { timeoutMs: 1500 },
    });
    expect(response.structuredContent).toMatchObject({
      ok: true,
      timedOut: false,
      session: { status: "ready" },
    });
  } finally {
    await client.close();
    await server.close();
  }
});

async function reserveEphemeralPort(): Promise<number> {
  const reservation = createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const address = reservation.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  return address.port;
}

it("closes a disconnected HTTP request once and gives the next request a fresh server", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gemini-request-test-"));
  const connect = vi.spyOn(McpServer.prototype, "connect");
  const close = vi.spyOn(McpServer.prototype, "close");
  let enter!: () => void;
  let finish!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const pending = new Promise<undefined>((resolve) => { finish = () => resolve(undefined); });
  const driver = {
    connectionMode: "extension",
    config: {
      driver: "extension",
      sessionsPath: path.join(dir, "sessions.json"),
      cleanupQueuePath: path.join(dir, "cleanup.json"),
    },
    inspectSession: () => {
      enter();
      return pending;
    },
  } as unknown as ExtensionDriver;
  const handler = createBackgroundMcpHandler(driver);
  const http = createHttpServer(handler);
  const abort = new AbortController();
  try {
    http.listen(0, "127.0.0.1");
    await once(http, "listening");
    const address = http.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");
    const request = (method: string, params?: unknown, signal?: AbortSignal) =>
      fetch(`http://127.0.0.1:${address.port}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal,
      });

    const disconnected = request("tools/call", { name: "gemini_status" }, abort.signal);
    const aborts = expect(disconnected).rejects.toMatchObject({ name: "AbortError" });
    await entered;
    abort.abort();
    await aborts;
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));

    const response = await request("tools/list");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ result: { tools: expect.any(Array) } });
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(2));
    expect(new Set(connect.mock.contexts).size).toBe(2);
    expect(new Set(close.mock.contexts)).toEqual(new Set(connect.mock.contexts));
  } finally {
    abort.abort();
    finish();
    handler.dispose?.();
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
    connect.mockRestore();
    close.mockRestore();
    await rm(dir, { recursive: true, force: true });
  }
});

it("keeps one authenticated bridge available after sequential MCP clients exit", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gemini-background-test-"));
  const env = {
    GEMINI_EXTENSION_PORT: String(await reserveEphemeralPort()),
    GEMINI_LEGACY_DOM_TOOLS: "0",
    GEMINI_BRIDGE_CONFIG_PATH: path.join(dir, "bridge.json"),
    GEMINI_EXTENSION_TOKEN: randomBytes(32).toString("hex"),
  };
  const entry = path.resolve("dist/index.js");
  const service = spawn(process.execPath, [entry, "--serve"], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  service.stderr.setEncoding("utf8").on("data", (data) => { stderr += data; });
  const exited = once(service, "exit");

  try {
    const endpoint = `http://127.0.0.1:${env.GEMINI_EXTENSION_PORT}/mcp`;
    let status: number | undefined;
    for (let attempt = 0; attempt < 60; attempt++) {
      if (service.exitCode !== null) throw new Error(stderr);
      const response = await fetch(endpoint, { signal: AbortSignal.timeout(500) }).catch(() => null);
      if (response) {
        status = response.status;
        await response.body?.cancel();
        break;
      }
      await setTimeout(100);
    }
    expect(status).toBe(401);
    const request = {
      method: "POST",
      headers: { Authorization: `Bearer ${env.GEMINI_EXTENSION_TOKEN}` },
    };
    const forbidden = await fetch(endpoint, {
      ...request,
      headers: { ...request.headers, Origin: "https://example.com" },
    });
    expect(forbidden.status).toBe(403);

    for (const name of ["first-client", "second-client"]) {
      const client = new Client({ name, version: "1.0.0" });
      try {
        await client.connect(new StdioClientTransport({
          command: process.execPath,
          args: [entry, "--connect"],
          env,
        }));
        const { tools } = await client.listTools();
        expect(tools.map((tool) => tool.name).sort()).toEqual([
          "gemini_accounts",
          "gemini_ask",
          "gemini_get_conversation",
          "gemini_list_conversations",
          "gemini_list_gems",
          "gemini_list_notebooks",
          "gemini_poll",
          "gemini_sessions",
          "gemini_status",
          "gemini_tasks",
          "gemini_usage",
        ]);
        const result = await client.callTool({
          name: "gemini_status",
          arguments: { ensureOpen: false },
        });
        expect(result.structuredContent).toMatchObject({
          diagnostics: { extensionConnected: false },
        });
      } finally {
        await client.close();
      }
      expect(service.exitCode).toBeNull();
    }
  } finally {
    service.kill();
    await Promise.race([exited, setTimeout(2_000, undefined, { ref: false })]);
    await rm(dir, { recursive: true, force: true });
  }
});

it("--serve exits once with code 0 when shutdown stalls after repeated signals", async () => {
  const driverUrl = pathToFileURL(path.resolve("dist/drivers/extension-driver.js")).href;
  const preload = `
    import { ExtensionDriver } from ${JSON.stringify(driverUrl)};
    ExtensionDriver.prototype.shutdown = function () {
      process.send("shutdown");
      return new Promise(() => {});
    };
    process.on("message", () => {
      process.emit("SIGTERM");
      process.emit("SIGTERM");
      process.emit("SIGINT");
    });
  `;
  const service = spawn(process.execPath, [
    `--import=data:text/javascript,${encodeURIComponent(preload)}`,
    path.resolve("dist/index.js"),
    "--serve",
  ], {
    env: {
      ...process.env,
      GEMINI_EXTENSION_PORT: String(await reserveEphemeralPort()),
      GEMINI_EXTENSION_TOKEN: randomBytes(32).toString("hex"),
    },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let shutdowns = 0;
  service.on("message", () => { shutdowns += 1; });
  const exited = once(service, "exit");
  try {
    const [ready] = await once(service.stderr, "data", { signal: AbortSignal.timeout(5_000) });
    expect(String(ready)).toContain("bridge listening on loopback");
    service.send("shutdown");
    await expect(Promise.race([
      exited,
      setTimeout(4_500, "timed out", { ref: false }),
    ])).resolves.toEqual([0, null]);
    expect(shutdowns).toBe(1);
  } finally {
    if (service.exitCode === null && service.signalCode === null) service.kill();
    await exited;
  }
});
