import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "../src/config.js";
import { ExtensionDriver } from "../src/drivers/extension-driver.js";
import type { FastGenerateResult } from "../src/drivers/types.js";
import { createLogger } from "../src/logger.js";
import { createGeminiMcpServer } from "../src/server.js";

function renderMockGeminiHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Gemini</title>
  <style>
    body { font-family: sans-serif; margin: 0; padding: 16px; }
    .hidden { display: none !important; }
    .ql-editor { min-height: 48px; border: 1px solid #999; padding: 8px; white-space: pre-wrap; }
    .cdk-overlay-container { position: fixed; top: 48px; left: 16px; background: #fff; border: 1px solid #ccc; padding: 8px; }
    bard-sidenav { display: block; border-right: 1px solid #ddd; padding: 8px; margin-bottom: 12px; }
  </style>
</head>
<body>
  <header>
    <button data-test-id="side-nav-menu-button" aria-label="Main menu">Menu</button>
    <button data-test-id="bard-mode-menu-button" aria-haspopup="menu">Gemini 3 Flash</button>
    <h1 class="conversation-title">New conversation</h1>
    <a aria-label="Google Account: tester@example.com">User</a>
  </header>

  <bard-sidenav id="sidenav" class="hidden">
    <button data-test-id="new-chat-button" aria-label="New chat">New chat</button>
    <conversations-list id="conv-list">
      <a data-test-id="conversation" href="/app/conv_pinned_10">Distractor Prefix Chat 10</a>
      <a data-test-id="conversation" data-pinned="true" href="/app/conv_pinned_1">Pinned Architecture Chat</a>
      <a data-test-id="conversation" href="/app/conv_recent_2">Python Debugging Notes</a>
    </conversations-list>
  </bard-sidenav>

  <div class="cdk-overlay-container hidden" id="model-overlay">
    <div role="menu" class="mat-mdc-menu-panel">
      <button role="menuitemradio" style="display:none" data-model="Hidden Model">Hidden Model</button>
      <button role="menuitemradio" aria-checked="true" data-model="Gemini 3 Flash">
        <span data-test-id="model-name">Gemini 3 Flash</span>
        <span data-test-id="model-description">Fast everyday tasks</span>
      </button>
      <button role="menuitemradio" aria-checked="false" data-model="Gemini 4 Pro">
        <span data-test-id="model-name">Gemini 4 Pro</span>
        <span data-test-id="model-description">Deep reasoning and coding</span>
      </button>
      <button role="menuitemradio" aria-checked="false" aria-disabled="true" disabled data-model="Gemini Ultra Locked">
        <span data-test-id="model-name">Gemini Ultra Locked</span>
        <span data-test-id="model-description">Requires upgrade</span>
      </button>
    </div>
  </div>

  <main id="chat-history"></main>

  <section id="composer-area">
    <input type="file" id="file-input" multiple />
    <div id="file-previews"></div>
    <rich-textarea>
      <div class="ql-editor" contenteditable="true" role="textbox"></div>
    </rich-textarea>
    <div class="send-button-container">
      <button class="send-button" aria-label="Send message" disabled>Send</button>
      <button class="stop-button hidden" aria-label="Stop generating">Stop</button>
    </div>
  </section>

  <script>
    const historyEl = document.getElementById("chat-history");
    const editorEl = document.querySelector(".ql-editor");
    const sendBtn = document.querySelector(".send-button");
    const stopBtn = document.querySelector(".stop-button");
    const modeBtn = document.querySelector('[data-test-id="bard-mode-menu-button"]');
    const modelOverlay = document.getElementById("model-overlay");
    const sidenav = document.getElementById("sidenav");
    const titleEl = document.querySelector(".conversation-title");
    const fileInput = document.getElementById("file-input");
    const filePreviews = document.getElementById("file-previews");

    let activeModel = "Gemini 3 Flash";
    let uploadedNames = [];
    let streamTimer = null;

    const presets = {
      conv_pinned_1: [
        { user: "Summarize the MCP architecture", reply: "The MCP server uses Playwright over stdio." }
      ],
      conv_recent_2: [
        { user: "Fix KeyError in Python", reply: "Use dict.get() to safely access keys." }
      ]
    };

    function syncSendEnabled() {
      const hasText = (editorEl.innerText || "").trim().length > 0;
      sendBtn.disabled = !hasText;
      sendBtn.setAttribute("aria-disabled", String(!hasText));
    }

    function renderTurns(turns) {
      historyEl.innerHTML = "";
      for (const t of turns) {
        const u = document.createElement("user-query");
        u.textContent = t.user;
        const r = document.createElement("model-response");
        r.innerHTML =
          '<message-content><div class="markdown"><p>' +
          t.reply +
          '</p></div></message-content><message-actions><button aria-label="Copy">Copy</button></message-actions>';
        historyEl.appendChild(u);
        historyEl.appendChild(r);
      }
    }

    // Load preset conversation if URL matches /app/<id>
    const pathMatch = location.pathname.match(/\\/app\\/([a-zA-Z0-9_-]+)/);
    if (pathMatch && presets[pathMatch[1]]) {
      titleEl.textContent = pathMatch[1] === "conv_pinned_1" ? "Pinned Architecture Chat" : "Python Debugging Notes";
      renderTurns(presets[pathMatch[1]]);
    }

    editorEl.addEventListener("paste", (ev) => {
      ev.preventDefault();
      const text = ev.clipboardData.getData("text/plain");
      editorEl.innerText = text;
      syncSendEnabled();
    });
    editorEl.addEventListener("input", syncSendEnabled);

    fileInput.addEventListener("change", () => {
      uploadedNames = Array.from(fileInput.files || []).map((f) => f.name);
      filePreviews.innerHTML = uploadedNames
        .map((n) => '<uploader-file-preview>' + n + '</uploader-file-preview>')
        .join("");
    });

    document.querySelector('[data-test-id="side-nav-menu-button"]').addEventListener("click", () => {
      sidenav.classList.toggle("hidden");
    });

    document.querySelector('[data-test-id="new-chat-button"]').addEventListener("click", () => {
      historyEl.innerHTML = "";
      titleEl.textContent = "New conversation";
      history.pushState({}, "", "/app");
    });

    modeBtn.addEventListener("click", () => {
      modelOverlay.classList.toggle("hidden");
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        modelOverlay.classList.add("hidden");
      }
    });

    modelOverlay.querySelectorAll('[role="menuitemradio"]').forEach((btn) => {
      btn.addEventListener("click", () => {
        if (btn.disabled) return;
        modelOverlay.querySelectorAll('[role="menuitemradio"]').forEach((b) =>
          b.setAttribute("aria-checked", "false"),
        );
        btn.setAttribute("aria-checked", "true");
        activeModel = btn.getAttribute("data-model");
        modeBtn.textContent = activeModel;
        modelOverlay.classList.add("hidden");
      });
    });

    stopBtn.addEventListener("click", () => {
      if (streamTimer) {
        clearInterval(streamTimer);
        streamTimer = null;
      }
      stopBtn.classList.add("hidden");
      sendBtn.classList.remove("hidden");
      const progress = historyEl.querySelector("mat-progress-bar");
      if (progress) progress.remove();
    });

    sendBtn.addEventListener("click", () => {
      const prompt = (editorEl.innerText || "").trim();
      if (!prompt) return;
      editorEl.innerText = "";
      syncSendEnabled();

      if (!location.pathname.match(/\\/app\\/[a-zA-Z0-9_-]+/)) {
        history.pushState({}, "", "/app/conv_live_99");
        titleEl.textContent = prompt.slice(0, 30);
      }

      const u = document.createElement("user-query");
      u.textContent = prompt;
      historyEl.appendChild(u);

      const r = document.createElement("model-response");
      r.innerHTML =
        '<model-thoughts>Thinking with ' + activeModel + '</model-thoughts>' +
        '<mat-progress-bar aria-busy="true"></mat-progress-bar>' +
        '<message-content><div class="markdown"></div></message-content>';
      historyEl.appendChild(r);

      const mdContainer = r.querySelector(".markdown");
      const filesSuffix = uploadedNames.length > 0 ? " [files: " + uploadedNames.join(",") + "]" : "";
      uploadedNames = [];
      filePreviews.innerHTML = "";

      sendBtn.classList.add("hidden");
      stopBtn.classList.remove("hidden");

      const isSlow = prompt.includes("SLOW_STREAM");
      const chunks = isSlow
        ? [
            "<p>Part 1 of slow stream...</p>",
            "<p>Part 1 of slow stream... Part 2...</p>",
            "<p>Part 1 of slow stream... Part 2... Part 3...</p>",
            "<p>Done slow stream.</p>",
          ]
        : [
            "<p>Answered by <strong>" + activeModel + "</strong>" + filesSuffix + "</p>",
            "<p>Answered by <strong>" + activeModel + "</strong>" + filesSuffix + "</p>" +
              '<code-block><div class="code-block-decoration"><span>python</span><button>Copy code</button></div><pre><code>print("hello gemini")</code></pre></code-block>',
          ];

      let i = 0;
      const stepMs = isSlow ? 700 : 120;
      streamTimer = setInterval(() => {
        if (i < chunks.length) {
          mdContainer.innerHTML = chunks[i];
          i++;
        } else {
          clearInterval(streamTimer);
          streamTimer = null;
          const bar = r.querySelector("mat-progress-bar");
          if (bar) bar.remove();
          const actions = document.createElement("message-actions");
          actions.innerHTML = '<button aria-label="Copy">Copy</button>';
          r.appendChild(actions);
          stopBtn.classList.add("hidden");
          sendBtn.classList.remove("hidden");
        }
      }, stepMs);
    });
  </script>
</body>
</html>`;
}

function parseStructured<T>(result: { content?: unknown; structuredContent?: unknown }): T {
  if (result.structuredContent) {
    return result.structuredContent as T;
  }
  const content = result.content as Array<{ type: string; text?: string }>;
  const textBlock = content.find((c) => c.type === "text" && typeof c.text === "string");
  return JSON.parse(textBlock!.text!) as T;
}

async function withExtensionMcp(
  test: (ctx: ReturnType<typeof createGeminiMcpServer> & {
    client: Client;
    driver: ExtensionDriver;
  }) => Promise<void>,
): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-extension-tools-"));
  const driver = new ExtensionDriver(loadConfig([], {
    GEMINI_SESSIONS_PATH: path.join(dir, "sessions.json"),
    GEMINI_CLEANUP_QUEUE_PATH: path.join(dir, "cleanup.json"),
    GEMINI_BRIDGE_CONFIG_PATH: path.join(dir, "bridge.json"),
  }), createLogger(false));
  const mcp = createGeminiMcpServer(driver);
  const client = new Client({ name: "gemini-extension-tools", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await mcp.server.connect(serverTransport);
    await client.connect(clientTransport);
    await test({ ...mcp, client, driver });
  } finally {
    mcp.jobManager.dispose();
    await client.close();
    await mcp.server.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

it("lists and reads conversations zero-tab using explicit and stored account slots", async () => {
  await withExtensionMcp(async ({ client, driver }) => {
    const bridge = driver.getBridge();
    vi.spyOn(bridge, "isClientConnected").mockReturnValue(true);
    vi.spyOn(bridge, "extensionVersion", "get").mockReturnValue("2.11.0");
    const rpc = vi.spyOn(bridge, "callRpc").mockImplementation(async (method) => {
      if (method === "inspect_session") return { status: "disconnected" };
      if (method === "fast_list_conversations") return [{ id: "chat_2", title: "History" }];
      if (method === "fast_get_conversation") {
        return {
          conversationId: "chat_2",
          url: "https://gemini.google.com/u/2/app/chat_2",
          turns: [],
        };
      }
      throw new Error(`Unexpected RPC ${method}`);
    });
    const call = (name: string, args: Record<string, string>) =>
      client.callTool({ name, arguments: args });

    const names = (await client.listTools()).tools.map(({ name }) => name);
    expect(names).toContain("gemini_list_conversations");
    expect(names).not.toContain("gemini_open_conversation");
    const list = await call("gemini_list_conversations", { authUser: "2", query: "History" });
    expect(list.structuredContent).toMatchObject({ ok: true, conversations: [{ id: "chat_2" }] });
    expect(rpc).toHaveBeenCalledWith(
      "fast_list_conversations", { limit: 20, query: "History", authUser: "2" }, expect.any(Number),
    );
    rpc.mockRejectedValueOnce(new Error("History RPC unavailable"));
    expect((await call("gemini_list_conversations", { authUser: "2" })).isError).toBe(true);

    const bound = await call("gemini_sessions", {
      action: "bind", sessionKey: "other-account", conversationId: "chat_1", authUser: "2",
    });
    expect(bound.structuredContent).toMatchObject({ session: { authUser: "2" } });
    const rebound = await call("gemini_sessions", {
      action: "bind", sessionKey: "other-account", conversationId: "chat_2",
    });
    expect(rebound.structuredContent).toMatchObject({
      session: { authUser: "2", url: "https://gemini.google.com/u/2/app/chat_2" },
    });

    for (const [args, authUser] of [
      [{ conversationId: "chat_2" }, "2"],
      [{ conversationId: "chat_2", authUser: "0" }, "0"],
      [{ conversationId: "https://gemini.google.com/u/3/app/chat_2" }, "3"],
    ] as const) {
      expect((await call("gemini_get_conversation", args)).structuredContent).toMatchObject({
        ok: true, transport: "fast_rpc",
      });
      expect(rpc).toHaveBeenLastCalledWith(
        "fast_get_conversation", expect.objectContaining({ conversationId: "chat_2", authUser }), expect.any(Number),
      );
    }
    expect(rpc.mock.calls.map(([method]) => method)).not.toContain("list_conversations");
  });
});

it("reports per-slot usage alongside the legacy status usage snapshot", async () => {
  await withExtensionMcp(async ({ client, driver, jobManager }) => {
    driver.config.authUserPool = ["1", "2"];
    vi.spyOn(jobManager, "getAccountCapabilities").mockResolvedValue([
      { authUser: "2", signedIn: true, supportsAdvancedModels: true },
    ] as Awaited<ReturnType<typeof jobManager.getAccountCapabilities>>);
    const usage = { ok: true, subscriptionTier: "Pro", windows: [], fetchedAt: 100 };
    const getUsage = vi.spyOn(driver, "getUsage").mockImplementation(async (opts) => {
      if (opts?.authUser === "2") return usage;
      throw new Error("Slot unavailable");
    });

    const basic = await client.callTool({ name: "gemini_status", arguments: {} });
    expect(basic.structuredContent).not.toHaveProperty("usage");
    expect(getUsage).not.toHaveBeenCalled();

    const result = await client.callTool({ name: "gemini_status", arguments: { includeUsage: true } });
    expect(result.structuredContent).toMatchObject({
      usage,
      usageByAuthUser: {
        "1": { ok: false, windows: [], error: "Slot unavailable" },
        "2": usage,
      },
    });
    expect(getUsage.mock.calls.map(([opts]) => opts?.authUser).sort()).toEqual(["1", "2"]);
  });
});

it("keeps default polls alive and exits batch waits for a paused plan", async () => {
  await withExtensionMcp(async ({ client, driver, jobManager }) => {
    let releasePlan!: (result: FastGenerateResult) => void;
    let releasePending!: (result: FastGenerateResult) => void;
    const plan = new Promise<FastGenerateResult>((resolve) => { releasePlan = resolve; });
    const pending = new Promise<FastGenerateResult>((resolve) => { releasePending = resolve; });
    vi.spyOn(driver, "fastGenerate").mockImplementation(({ prompt }) => prompt === "plan" ? plan : pending);
    const result = {
      text: "Research plan",
      url: "https://gemini.google.com/app/chat",
      conversationId: "chat",
      reportedModel: "Carbon",
      responseId: "r1",
      choiceId: "rc1",
      temporaryActive: false,
    };
    const planJob = (await jobManager.submitAsk({
      prompt: "plan", wait: false, researchPlanAction: "pause", keepInHistory: true,
    })).job!;
    const pendingJob = (await jobManager.submitAsk({ prompt: "pending", wait: false, keepInHistory: true })).job!;
    const poll = vi.spyOn(jobManager, "pollJobs");
    const onprogress = vi.fn();
    const jobIds = [pendingJob.jobId, planJob.jobId];
    const immediate = await client.callTool({ name: "gemini_poll", arguments: { jobIds, waitMs: 0 } });
    expect(immediate.structuredContent).toMatchObject({ jobs: [{ status: "running" }, { status: "running" }] });
    poll.mockClear();

    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const waiting = client.callTool(
        { name: "gemini_poll", arguments: { jobIds } }, undefined, { onprogress },
      );
      void waiting.catch(() => {});
      await vi.waitFor(() => expect(poll).toHaveBeenCalledWith(jobIds, expect.objectContaining({ waitMs: 25_000 })));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onprogress.mock.calls.map(([event]) => event.progress)).toEqual([1, 2]);
      releasePlan({ ...result, awaitingResearchPlan: true });
      expect((await waiting).structuredContent).toMatchObject({
        jobs: [{ status: "running" }, { status: "awaiting_research_plan" }],
      });

      await vi.advanceTimersByTimeAsync(10_000);
      expect(onprogress).toHaveBeenCalledTimes(2);

      const single = await client.callTool({
        name: "gemini_poll", arguments: { jobId: pendingJob.jobId, waitMs: 20 },
      }, undefined, { timeout: 500 });
      expect(single.structuredContent).toMatchObject({ job: { status: "running" } });

      const paused = await client.callTool(
        { name: "gemini_poll", arguments: { jobIds, waitMs: 1_000 } }, undefined, { timeout: 500 },
      );
      expect(paused.structuredContent).toMatchObject({
        jobs: [{ status: "running" }, { status: "awaiting_research_plan" }],
      });
    } finally {
      vi.useRealTimers();
      releasePlan({ ...result, awaitingResearchPlan: true });
      releasePending({ ...result, conversationId: null });
      await jobManager.pollJob(pendingJob.jobId, { waitMs: 1_000 });
    }
  });
});

describe("end-to-end MCP stdio server + Playwright integration", () => {
  let server: http.Server;
  let baseUrl: string;
  let tempDir: string;
  let client: Client;
  let transport: StdioClientTransport;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-mcp-test-"));

    server = http.createServer((req, res) => {
      if (req.url?.includes("/challenge")) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!DOCTYPE html><html><body>
          <div id="captcha-form"><iframe src="about:blank#recaptcha" title="reCAPTCHA" width="300" height="80"></iframe></div>
          <rich-textarea><div class="ql-editor" contenteditable="true"></div></rich-textarea>
          <button class="send-button" aria-label="Send message">Send</button>
        </body></html>`);
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(renderMockGeminiHtml());
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed binding mock server");
    baseUrl = `http://127.0.0.1:${addr.port}/app`;

    const distEntry = path.resolve(process.cwd(), "dist", "index.js");
    transport = new StdioClientTransport({
      command: process.execPath,
      args: [distEntry],
      env: {
        ...process.env,
        GEMINI_DRIVER: "playwright",
        GEMINI_APP_URL: baseUrl,
        GEMINI_ALLOW_LOCAL_URL: "true",
        GEMINI_HEADLESS: "true",
        GEMINI_BROWSER_CHANNEL: "chrome",
        GEMINI_USER_DATA_DIR: path.join(tempDir, "profile"),
        GEMINI_QUIESCENCE_MS: "300",
      },
    });

    client = new Client({ name: "gemini-mcp-integration-test", version: "1.0.0" });
    await client.connect(transport);
  });

  afterAll(async () => {
    await client?.close().catch(() => {});
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  it("exposes all 19 Gemini App MCP tools", async () => {
    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "gemini_accounts",
      "gemini_ask",
      "gemini_get_conversation",
      "gemini_list_conversations",
      "gemini_list_gems",
      "gemini_list_models",
      "gemini_list_notebooks",
      "gemini_new_chat",
      "gemini_open_conversation",
      "gemini_poll",
      "gemini_screenshot",
      "gemini_select_model",
      "gemini_send_message",
      "gemini_sessions",
      "gemini_status",
      "gemini_stop_generation",
      "gemini_tasks",
      "gemini_usage",
      "gemini_wait_for_ready",
    ]);
  });

  it("checks status, switches model, sends multiline message with file upload, and reads turns", async () => {
    const statusRes = parseStructured<{ ok: boolean; session: { status: string } }>(
      await client.callTool({ name: "gemini_status", arguments: { ensureOpen: true } }),
    );
    expect(statusRes.ok).toBe(true);
    expect(statusRes.session.status).toBe("ready");

    const modelsRes = parseStructured<{
      ok: boolean;
      currentModel: string;
      models: Array<{ label: string; selected: boolean; disabled: boolean }>;
    }>(await client.callTool({ name: "gemini_list_models", arguments: {} }));
    expect(modelsRes.ok).toBe(true);
    expect(modelsRes.currentModel).toBe("Gemini 3 Flash");
    expect(modelsRes.models).toHaveLength(3);

    const selectRes = parseStructured<{ ok: boolean; selectedModel: string }>(
      await client.callTool({
        name: "gemini_select_model",
        arguments: { model: "Gemini 4 Pro" },
      }),
    );
    expect(selectRes.ok).toBe(true);
    expect(selectRes.selectedModel).toBe("Gemini 4 Pro");

    // Disabled model must return an error
    const lockedRes = await client.callTool({
      name: "gemini_select_model",
      arguments: { model: "Gemini Ultra Locked" },
    });
    expect(lockedRes.isError).toBe(true);

    // Upload a real temp file along with a multiline prompt
    const sampleFile = path.join(tempDir, "notes.txt");
    await fs.writeFile(sampleFile, "hello attachment", "utf8");

    const sendRes = parseStructured<{
      ok: boolean;
      session: { conversationId: string | null; currentModel: string | null };
      response: {
        markdown: string;
        thoughts?: string;
        codeBlocks: Array<{ language: string; code: string }>;
        stoppedEarly: boolean;
        timedOut: boolean;
      };
    }>(
      await client.callTool({
        name: "gemini_send_message",
        arguments: {
          prompt: "Line 1: Write Python\nLine 2: Include notes.txt",
          files: [sampleFile],
          includeThoughts: true,
        },
      }),
    );

    expect(sendRes.ok).toBe(true);
    expect(sendRes.session.conversationId).toBe("conv_live_99");
    expect(sendRes.response.markdown).toContain("**Gemini 4 Pro**");
    expect(sendRes.response.markdown).toContain("notes.txt");
    expect(sendRes.response.markdown).toContain('```python\nprint("hello gemini")\n```');
    expect(sendRes.response.markdown).not.toContain("Copy code");
    expect(sendRes.response.thoughts).toBe("Thinking with Gemini 4 Pro");
    expect(sendRes.response.codeBlocks).toEqual([
      { language: "python", code: 'print("hello gemini")' },
    ]);

    const convRes = parseStructured<{
      ok: boolean;
      turns: Array<{ userText: string; assistantMarkdown: string }>;
    }>(await client.callTool({ name: "gemini_get_conversation", arguments: { lastNTurns: 5 } }));
    expect(convRes.ok).toBe(true);
    expect(convRes.turns).toHaveLength(1);
    expect(convRes.turns[0].userText).toContain("Line 1: Write Python");
    expect(convRes.turns[0].userText).toContain("Line 2: Include notes.txt");
  });

  it("lists and opens sidebar conversations, starts new chat, stops mid-stream, and captures screenshot", async () => {
    const listRes = parseStructured<{
      ok: boolean;
      conversations: Array<{ id: string; title: string; pinned: boolean }>;
    }>(
      await client.callTool({
        name: "gemini_list_conversations",
        arguments: { query: "architecture" },
      }),
    );
    expect(listRes.ok).toBe(true);
    expect(listRes.conversations).toHaveLength(1);
    expect(listRes.conversations[0].id).toBe("conv_pinned_1");
    expect(listRes.conversations[0].pinned).toBe(true);

    const openRes = parseStructured<{ ok: boolean; turnCount: number; session: { conversationId: string } }>(
      await client.callTool({
        name: "gemini_open_conversation",
        arguments: { conversationId: "conv_pinned_1" },
      }),
    );
    expect(openRes.ok).toBe(true);
    expect(openRes.session.conversationId).toBe("conv_pinned_1");
    expect(openRes.turnCount).toBe(1);

    const newChatRes = parseStructured<{ ok: boolean; session: { conversationId: string | null } }>(
      await client.callTool({ name: "gemini_new_chat", arguments: {} }),
    );
    expect(newChatRes.ok).toBe(true);
    expect(newChatRes.session.conversationId).toBeNull();

    // Start slow stream without waiting, then stop immediately
    await client.callTool({
      name: "gemini_send_message",
      arguments: { prompt: "SLOW_STREAM test", waitForCompletion: false },
    });
    await new Promise((r) => setTimeout(r, 850));

    const stopRes = parseStructured<{
      ok: boolean;
      wasGenerating: boolean;
      partialMarkdown: string | null;
      session: { status: string };
    }>(await client.callTool({ name: "gemini_stop_generation", arguments: {} }));
    expect(stopRes.ok).toBe(true);
    expect(stopRes.wasGenerating).toBe(true);
    expect(stopRes.partialMarkdown).toContain("Part 1 of slow stream");
    expect(stopRes.session.status).toBe("ready");

    // Screenshot inline + file output + refuse overwrite + enforce .png
    const shotPath = path.join(tempDir, "shot.png");
    const shotRaw = await client.callTool({
      name: "gemini_screenshot",
      arguments: { outputPath: shotPath, includeImage: true },
    });
    const contentBlocks = shotRaw.content as Array<{ type: string; mimeType?: string; data?: string }>;
    const imgBlock = contentBlocks.find((c) => c.type === "image");
    expect(imgBlock?.mimeType).toBe("image/png");
    expect((imgBlock?.data?.length ?? 0) > 100).toBe(true);
    const stat = await fs.stat(shotPath);
    expect(stat.size).toBeGreaterThan(100);

    const overwriteRes = await client.callTool({
      name: "gemini_screenshot",
      arguments: { outputPath: shotPath, includeImage: false },
    });
    expect(overwriteRes.isError).toBe(true);

    const badExtRes = await client.callTool({
      name: "gemini_screenshot",
      arguments: { outputPath: path.join(tempDir, "shot.jpg"), includeImage: false },
    });
    expect(badExtRes.isError).toBe(true);

    // Concurrent waitForCompletion=true interrupted by gemini_stop_generation without deadlock
    const pendingSend = client.callTool({
      name: "gemini_send_message",
      arguments: { prompt: "SLOW_STREAM concurrent abort", waitForCompletion: true, timeoutMs: 20_000 },
    });
    await new Promise((r) => setTimeout(r, 900));
    const concurrentStop = parseStructured<{ ok: boolean; wasGenerating: boolean }>(
      await client.callTool({ name: "gemini_stop_generation", arguments: {} }),
    );
    const abortedSend = parseStructured<{
      ok: boolean;
      response: { stoppedEarly: boolean; markdown: string };
    }>(await pendingSend);

    expect(concurrentStop.ok).toBe(true);
    expect(abortedSend.ok).toBe(false);
    expect(abortedSend.response.stoppedEarly).toBe(true);
    expect(abortedSend.response.markdown).toContain("Part 1 of slow stream");
  });

  it("halts gemini_send_message cleanly on human verification page without interacting", async () => {
    const challengeTempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-mcp-gate-"));
    const distEntry = path.resolve(process.cwd(), "dist", "index.js");
    const challengeUrl = baseUrl.replace("/app", "/challenge/verify");
    const gateTransport = new StdioClientTransport({
      command: process.execPath,
      args: [distEntry],
      env: {
        ...process.env,
        GEMINI_DRIVER: "playwright",
        GEMINI_APP_URL: challengeUrl,
        GEMINI_ALLOW_LOCAL_URL: "true",
        GEMINI_HEADLESS: "true",
        GEMINI_BROWSER_CHANNEL: "chrome",
        GEMINI_USER_DATA_DIR: path.join(challengeTempDir, "profile"),
      },
    });
    const gateClient = new Client({ name: "gemini-mcp-gate-test", version: "1.0.0" });
    try {
      await gateClient.connect(gateTransport);
      const sendRes = parseStructured<{
        ok: boolean;
        session: { status: string; url: string; actionRequired?: string };
      }>(
        await gateClient.callTool({
          name: "gemini_send_message",
          arguments: { prompt: "Should not be typed on CAPTCHA" },
        }),
      );
      expect(sendRes.ok).toBe(false);
      expect(sendRes.session.status).toBe("needs_human_verification");
      expect(sendRes.session.url).toContain("/challenge/verify");
      expect(sendRes.session.actionRequired).toMatch(/manual/i);
    } finally {
      await gateClient.close().catch(() => {});
      await fs.rm(challengeTempDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});
