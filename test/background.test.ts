import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { setTimeout } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { expect, it } from "vitest";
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

it("keeps one authenticated bridge available after sequential MCP clients exit", async () => {
  const reservation = createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const address = reservation.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  await new Promise<void>((resolve) => reservation.close(() => resolve()));

  const dir = await mkdtemp(path.join(os.tmpdir(), "gemini-background-test-"));
  const env = {
    GEMINI_DRIVER: "extension",
    GEMINI_EXTENSION_PORT: String(address.port),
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
    const endpoint = `http://127.0.0.1:${address.port}/mcp`;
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
        expect(tools.map((tool) => tool.name)).toContain("gemini_ask");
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
