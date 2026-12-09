import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createBackgroundMcpHandler } from "../src/background.js";
import type { ExtensionDriver } from "../src/drivers/extension-driver.js";
import { ExtensionBridgeServer } from "../src/extension/bridge.js";
import { createLogger } from "../src/logger.js";
import type { JobManager } from "../src/core/job-manager.js";
import type { GeminiDriver } from "../src/drivers/types.js";
import {
  createOpenAiCompatHandler,
  formatOpenAiMessagesToPrompt,
  resolveOpenAiModelSpec,
} from "../src/openai-compat.js";
import { registerStatusTools } from "../src/tools/status.js";

describe("OpenAI-compatible local gateway", () => {
  it("resolves fast, carbon, council, and notebook model aliases", () => {
    expect(resolveOpenAiModelSpec("gemini-fast")).toMatchObject({
      model: "Neon",
      crossReview: false,
    });
    expect(resolveOpenAiModelSpec("gemini-carbon")).toMatchObject({
      model: "Carbon",
      crossReview: false,
    });
    expect(resolveOpenAiModelSpec("gemini-council")).toMatchObject({
      model: undefined,
      crossReview: true,
    });
    expect(resolveOpenAiModelSpec("gemini-notebook:nb-1,nb-2")).toMatchObject({
      model: "Carbon",
      crossReview: false,
      notebookIds: ["nb-1", "nb-2"],
    });
    expect(resolveOpenAiModelSpec("gemini-notebook:u2:notebooks/abc")).toMatchObject({
      model: "Carbon",
      crossReview: false,
      authUser: "2",
      notebookIds: ["notebooks/abc"],
    });
  });

  it("formats system, multi-turn, and multimodal text messages cleanly", () => {
    expect(
      formatOpenAiMessagesToPrompt([
        { role: "system", content: "Be concise." },
        { role: "user", content: [{ type: "text", text: "Hello" }, { type: "text", text: "World" }] },
      ]),
    ).toBe("[System Instructions]\nBe concise.\n\n[User]\nHello\nWorld");

    expect(
      formatOpenAiMessagesToPrompt([
        { role: "user", content: "First" },
        { role: "assistant", content: "Reply" },
        { role: "user", content: "Follow-up" },
      ]),
    ).toBe("[User]\nFirst\n\n[Assistant]\nReply\n\n[User]\nFollow-up");
  });

  it("serves /v1/models and non-streaming + streaming /v1/chat/completions", async () => {
    const submitAsk = vi.fn().mockResolvedValue({
      ok: true,
      job: {
        jobId: "fast_test_1",
        status: "completed",
        transport: "fast_rpc",
        requestedModel: "Neon",
        durationMs: 420,
        feature: "default",
        isolation: "temporary",
        temporaryActive: true,
        conversationId: null,
        turnIndex: 0,
        startedAt: Date.now() - 420,
        updatedAt: Date.now(),
        session: { status: "ready", url: "", conversationId: null, title: null, currentModel: "Neon", connectionMode: "extension" },
        response: {
          markdown: "Fast answer ready.",
          plainText: "Fast answer ready.",
          truncated: false,
          totalChars: 18,
          codeBlocks: [],
        },
      },
    });
    const fakeDriver = {
      getDiagnostics: () => ({ extensionConnected: true }),
    } as unknown as ExtensionDriver;
    const fakeJobManager = { submitAsk, pollJobs: vi.fn() } as unknown as JobManager;
    const handler = createOpenAiCompatHandler(fakeDriver, fakeJobManager);
    const server = createHttpServer((req, res) => {
      void handler(req, res);
    });

    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
      const base = `http://127.0.0.1:${addr.port}`;

      const modelsRes = await fetch(`${base}/v1/models`);
      expect(modelsRes.status).toBe(200);
      const modelsJson = (await modelsRes.json()) as { object: string; data: Array<{ id: string }> };
      expect(modelsJson.object).toBe("list");
      expect(modelsJson.data.map((m) => m.id)).toEqual(
        expect.arrayContaining(["gemini-fast", "gemini-carbon", "gemini-council"]),
      );

      const chatRes = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "gemini-fast",
          messages: [{ role: "user", content: "Ping" }],
        }),
      });
      expect(chatRes.status).toBe(200);
      const chatJson = (await chatRes.json()) as {
        object: string;
        choices: Array<{ message: { content: string }; finish_reason: string }>;
      };
      expect(chatJson.object).toBe("chat.completion");
      expect(chatJson.choices[0].message.content).toBe("Fast answer ready.");
      expect(submitAsk).toHaveBeenCalledWith(
        expect.objectContaining({ model: "Neon", crossReview: false, prompt: "Ping" }),
      );

      const streamRes = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "gemini-council",
          stream: true,
          messages: [{ role: "user", content: "Deep check" }],
        }),
      });
      expect(streamRes.status).toBe(200);
      expect(streamRes.headers.get("content-type")).toContain("text/event-stream");
      const sseText = await streamRes.text();
      expect(sseText).toContain("Fast answer ready.");
      expect(sseText).toContain("data: [DONE]");
      expect(submitAsk).toHaveBeenLastCalledWith(
        expect.objectContaining({ crossReview: true, prompt: "Deep check" }),
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("wires /v1/models through createBackgroundMcpHandler cleanly", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gemini-openai-bg-"));
    const driver = {
      connectionMode: "extension",
      config: {
        driver: "extension",
        sessionsPath: path.join(dir, "sessions.json"),
        cleanupQueuePath: path.join(dir, "cleanup.json"),
      },
      getDiagnostics: () => ({ extensionConnected: true }),
    } as unknown as ExtensionDriver;
    const handler = createBackgroundMcpHandler(driver);
    const server = createHttpServer(handler);
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
      const res = await fetch(`http://127.0.0.1:${addr.port}/v1/models`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { object: string };
      expect(body.object).toBe("list");
    } finally {
      handler.dispose?.();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("enforces Bearer auth, loopback Host, Origin rejection, and method rules on /v1/*", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gemini-openai-auth-"));
    const token = "a".repeat(64);
    const bridge = new ExtensionBridgeServer(
      {
        port: 0,
        token,
        bridgeConfigPath: path.join(dir, "bridge.json"),
      },
      createLogger(false),
    );
    const fakeDriver = {
      connectionMode: "extension",
      config: {
        driver: "extension",
        sessionsPath: path.join(dir, "sessions.json"),
        cleanupQueuePath: path.join(dir, "cleanup.json"),
      },
      getDiagnostics: () => ({ extensionConnected: false }),
    } as unknown as ExtensionDriver;
    const handler = createBackgroundMcpHandler(fakeDriver);
    try {
      await bridge.start(handler);
      const base = `http://127.0.0.1:${bridge.port}`;

      const unauth = await fetch(`${base}/v1/models`);
      expect(unauth.status).toBe(401);

      const badOrigin = await fetch(`${base}/v1/models`, {
        headers: { Authorization: `Bearer ${token}`, Origin: "https://evil.example.com" },
      });
      expect(badOrigin.status).toBe(403);

      const wrongMethod = await fetch(`${base}/v1/models`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(wrongMethod.status).toBe(405);

      const okRes = await fetch(`${base}/v1/models`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(okRes.status).toBe(200);
      const data = (await okRes.json()) as { object: string; data: Array<{ id: string }> };
      expect(data.object).toBe("list");
      expect(data.data.length).toBeGreaterThanOrEqual(4);
    } finally {
      handler.dispose?.();
      await bridge.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("degrades gemini_usage cleanly to passive_cooldown when ViewerRpcs.getUserStatus is removed", async () => {
    const driver = {
      connectionMode: "extension",
      getDiagnostics: () => ({ extensionConnected: true }),
      getUsage: async () => ({
        ok: false,
        windows: [],
        fetchedAt: Date.now(),
        error: "Gemini rejected usage query: field does not exist: ViewerRpcs.getUserStatus",
      }),
    } as unknown as GeminiDriver;
    const jobManager = {
      selectBestUsageSlot: async () => "1",
    } as unknown as JobManager;
    const server = new McpServer({ name: "usage-fallback-test", version: "1" });
    registerStatusTools(server, driver, jobManager, false);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "usage-fallback-client", version: "1" });
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const res = await client.callTool({ name: "gemini_usage", arguments: {} });
      expect(res.structuredContent).toMatchObject({
        ok: true,
        mode: "passive_cooldown",
        usageFallback: true,
      });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("rejects non-string message roles with 400 and preserves non-schema usage errors", async () => {
    const fakeDriver = {
      connectionMode: "extension",
      getDiagnostics: () => ({ extensionConnected: true }),
      getUsage: async () => ({
        ok: false,
        windows: [],
        fetchedAt: Date.now(),
        error: "INVALID_ARGUMENT: transient upstream error",
      }),
    } as unknown as ExtensionDriver;
    const fakeJobManager = {
      submitAsk: vi.fn(),
      pollJobs: vi.fn(),
      selectBestUsageSlot: async () => "1",
    } as unknown as JobManager;
    const handler = createOpenAiCompatHandler(fakeDriver, fakeJobManager);
    const httpServer = createHttpServer((req, res) => {
      void handler(req, res);
    });
    const mcpServer = new McpServer({ name: "usage-err-test", version: "1" });
    registerStatusTools(mcpServer, fakeDriver, fakeJobManager, false);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "usage-err-client", version: "1" });
    try {
      httpServer.listen(0, "127.0.0.1");
      await once(httpServer, "listening");
      const addr = httpServer.address();
      if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
      const badRoleRes = await fetch(`http://127.0.0.1:${addr.port}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "gemini-fast",
          messages: [{ role: { bad: true }, content: "Hello" }],
        }),
      });
      expect(badRoleRes.status).toBe(400);

      await mcpServer.connect(serverTransport);
      await client.connect(clientTransport);
      const usageRes = await client.callTool({ name: "gemini_usage", arguments: {} });
      expect(usageRes.structuredContent).toMatchObject({ ok: false });
    } finally {
      await client.close();
      await mcpServer.close();
      httpServer.closeAllConnections();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  it("supports /v1/models?include_notebooks=1, gemini-council-brief compaction, and /v1/images/generations", async () => {
    const longMarkdown = "A".repeat(2400);
    const submitAsk = vi.fn().mockImplementation(async (args: { feature?: string }) => {
      if (args.feature === "create_image") {
        return {
          ok: true,
          job: {
            jobId: "img_test_1",
            status: "completed",
            feature: "create_image",
            isolation: "temporary",
            temporaryActive: true,
            conversationId: null,
            turnIndex: 0,
            startedAt: Date.now(),
            updatedAt: Date.now(),
            durationMs: 300,
            session: { status: "ready", url: "", conversationId: null, title: null, currentModel: "Neon", connectionMode: "extension" },
            response: {
              markdown: "",
              truncated: false,
              totalChars: 0,
              codeBlocks: [],
              inlineImages: [{ mimeType: "image/png", base64: "iVBORw0KGgo=" }],
            },
          },
        };
      }
      return {
        ok: true,
        job: {
          jobId: "council_brief_1",
          status: "completed",
          feature: "default",
          isolation: "temporary",
          temporaryActive: true,
          conversationId: null,
          turnIndex: 0,
          startedAt: Date.now(),
          updatedAt: Date.now(),
          durationMs: 500,
          session: { status: "ready", url: "", conversationId: null, title: null, currentModel: "Carbon + Neon", connectionMode: "extension" },
          response: {
            markdown: longMarkdown,
            plainText: longMarkdown,
            truncated: false,
            totalChars: longMarkdown.length,
            codeBlocks: [],
            savedFile: { path: "C:/tmp/full-council.md", bytes: 2400 },
          },
        },
      };
    });
    const fakeDriver = {
      config: { authUser: "1" },
      getDiagnostics: () => ({ extensionConnected: true }),
      listNotebooks: async () => ({
        notebooks: [{ id: "nb-math-1", displayName: "Higher Math Notes" }],
      }),
    } as unknown as ExtensionDriver;
    const fakeJobManager = { submitAsk, pollJobs: vi.fn(), pollJob: vi.fn() } as unknown as JobManager;
    const handler = createOpenAiCompatHandler(fakeDriver, fakeJobManager);
    const server = createHttpServer((req, res) => {
      void handler(req, res);
    });
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
      const base = `http://127.0.0.1:${addr.port}`;

      const nbModelsRes = await fetch(`${base}/v1/models?include_notebooks=1`);
      expect(nbModelsRes.status).toBe(200);
      const nbModelsJson = (await nbModelsRes.json()) as { data: Array<{ id: string; owned_by: string }> };
      expect(nbModelsJson.data).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "gemini-notebook:u1:nb-math-1", owned_by: "notebooklm" }),
          expect.objectContaining({ id: "gemini-council-brief" }),
          expect.objectContaining({ id: "gemini-imagen" }),
        ]),
      );

      const briefRes = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "gemini-council-brief",
          max_brief_chars: 400,
          messages: [{ role: "user", content: "Compare architectures" }],
        }),
      });
      expect(briefRes.status).toBe(200);
      const briefJson = (await briefRes.json()) as { choices: Array<{ message: { content: string } }> };
      expect(briefJson.choices[0].message.content).toContain("brief view: 400/2400 chars");
      expect(briefJson.choices[0].message.content).toContain("C:/tmp/full-council.md");

      const imgRes = await fetch(`${base}/v1/images/generations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Minimalist Song dynasty wooden pavilion" }),
      });
      expect(imgRes.status).toBe(200);
      const imgJson = (await imgRes.json()) as { data: Array<{ b64_json: string; mime_type: string }> };
      expect(imgJson.data[0]).toMatchObject({ b64_json: "iVBORw0KGgo=", mime_type: "image/png" });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
