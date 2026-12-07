import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { chromium, type Browser, type Page } from "playwright";
import WebSocket from "ws";

// Valid 1x1 PNG data URL (rendered inside explicit <generated-image> at 64x64)
const VALID_64PX_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function hmacHex(secret: string, msg: string): string {
  return crypto.createHmac("sha256", secret).update(msg, "utf8").digest("hex");
}

function renderV2GeminiFixtureHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Gemini</title>
  <style>
    body { font-family: sans-serif; padding: 12px; }
    .hidden { display: none !important; }
    .ql-editor { min-height: 40px; border: 1px solid #888; padding: 6px; white-space: pre-wrap; }
    .popover-menu { position: fixed; top: 40px; left: 10px; background: #fff; border: 1px solid #ccc; padding: 6px; }
    .chat-history { min-height: 20px; }
  </style>
</head>
<body>
  <header>
    <button data-test-id="side-nav-menu-button" aria-label="Main menu">Menu</button>
    <button data-test-id="bard-mode-menu-button" aria-haspopup="menu" aria-expanded="false" aria-controls="ng-menu-test">Gemini 4 Pro</button>
    <h1 class="conversation-title">New conversation</h1>
    <a aria-label="Google Account: dev@example.com">User</a>
  </header>

  <bard-sidenav id="sidenav">
    <button data-test-id="new-chat-button" aria-label="New chat">New chat</button>
    <button data-test-id="temp-chat-button" aria-label="Turn on temporary chat">Temp chat</button>
    <conversations-list id="conv-list">
      <a data-test-id="conversation" href="/app/conv_existing_1">Existing Chat</a>
    </conversations-list>
  </bard-sidenav>

  <div class="popover-menu hidden" id="model-overlay">
    <div role="menu" id="ng-menu-test">
      <button role="menuitemradio" aria-checked="true" data-model="Gemini 4 Pro">
        <span data-test-id="model-name">Gemini 4 Pro</span>
      </button>
      <button role="menuitemradio" aria-checked="false" data-model="Gemini 3 Flash">
        <span data-test-id="model-name">Gemini 3 Flash</span>
      </button>
    </div>
  </div>

  <main id="chat-history" class="chat-history"></main>
  <aside id="canvas-panel" class="hidden" data-test-id="canvas-panel">
    <h2 data-test-id="canvas-title">Design Doc</h2>
    <pre><code class="language-ts">export const version = 2;</code></pre>
  </aside>
  <div id="error-banner" data-test-id="error-banner" role="alert" class="hidden"></div>

  <section id="composer-area">
    <toolbox-drawer>
      <button data-feature="deep_research" aria-pressed="false">Deep Research</button>
      <button data-feature="create_image" aria-pressed="false">Create image</button>
      <button data-feature="canvas" aria-pressed="false">Canvas</button>
    </toolbox-drawer>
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
    const tempBtn = document.querySelector('[data-test-id="temp-chat-button"]');
    const canvasPanel = document.getElementById("canvas-panel");
    const errorBanner = document.getElementById("error-banner");
    const titleEl = document.querySelector(".conversation-title");
    const fileInput = document.getElementById("file-input");
    const filePreviews = document.getElementById("file-previews");
    const modelTrigger = document.querySelector('[data-test-id="bard-mode-menu-button"]');
    const modelOverlay = document.getElementById("model-overlay");

    modelTrigger.addEventListener("click", () => {
      const open = modelOverlay.classList.toggle("hidden") === false;
      modelTrigger.setAttribute("aria-expanded", String(open));
    });
    modelOverlay.querySelectorAll("[data-model]").forEach((option) => {
      option.addEventListener("click", () => {
        modelTrigger.textContent = option.dataset.model;
        modelOverlay.querySelectorAll("[data-model]").forEach((item) => {
          item.setAttribute("aria-checked", String(item === option));
        });
        modelTrigger.click();
      });
    });

    let activeFeature = "default";
    let uploadedNames = [];
    let activeTimer = null;
    let convSeq = 100;
    window.__sendClicks = 0;

    function syncSend() {
      const ok = (editorEl.innerText || "").trim().length > 0;
      sendBtn.disabled = !ok;
      sendBtn.setAttribute("aria-disabled", String(!ok));
    }

    editorEl.addEventListener("paste", (e) => {
      e.preventDefault();
      const text = e.clipboardData.getData("text/plain");
      setTimeout(() => {
        editorEl.append(text);
        syncSend();
      }, 60);
    });
    editorEl.addEventListener("input", syncSend);

    fileInput.addEventListener("change", () => {
      uploadedNames = Array.from(fileInput.files || []).map((f) => f.name);
      filePreviews.innerHTML = uploadedNames
        .map((n) => '<uploader-file-preview>' + n + '</uploader-file-preview>')
        .join("");
    });

    document.querySelector('[data-test-id="new-chat-button"]').addEventListener("click", () => {
      historyEl.innerHTML = "";
      canvasPanel.classList.add("hidden");
      errorBanner.classList.add("hidden");
      errorBanner.textContent = "";
      tempBtn.setAttribute("aria-label", "Turn on temporary chat");
      tempBtn.classList.remove("hidden");
      historyEl.classList.remove("temporary-chat");
      titleEl.textContent = "New conversation";
      history.pushState({}, "", "/app");
    });

    tempBtn.addEventListener("click", () => {
      tempBtn.classList.add("hidden");
      setTimeout(() => historyEl.classList.add("temporary-chat"), 450);
    });

    document.querySelectorAll("toolbox-drawer button").forEach((btn) => {
      btn.addEventListener("click", () => {
        const next = btn.getAttribute("aria-pressed") !== "true";
        document.querySelectorAll("toolbox-drawer button").forEach((b) =>
          b.setAttribute("aria-pressed", "false"),
        );
        btn.setAttribute("aria-pressed", String(next));
        activeFeature = next ? btn.getAttribute("data-feature") : "default";
      });
    });

    stopBtn.addEventListener("click", () => {
      if (activeTimer) {
        clearTimeout(activeTimer);
        activeTimer = null;
      }
      stopBtn.classList.add("hidden");
      sendBtn.classList.remove("hidden");
      historyEl.querySelectorAll("mat-progress-bar").forEach((el) => el.remove());
    });

    sendBtn.addEventListener("click", () => {
      window.__sendClicks++;
      const prompt = (editorEl.innerText || "").trim();
      if (prompt.includes("DELAYED_SEND")) {
        setTimeout(() => renderSubmittedPrompt(prompt), 5200);
        return;
      }
      renderSubmittedPrompt(prompt);
    });

    function renderSubmittedPrompt(prompt) {
      editorEl.innerText = "";
      syncSend();
      errorBanner.classList.add("hidden");
      errorBanner.textContent = "";

      if (prompt.includes("TRIGGER_QUOTA")) {
        errorBanner.textContent = "You have reached your usage limit for Pro. Try again later.";
        errorBanner.classList.remove("hidden");
        return;
      }

      const isTemp = historyEl.classList.contains("temporary-chat");
      if (!isTemp && !location.pathname.match(/\\/app\\/[a-zA-Z0-9_-]+/)) {
        convSeq++;
        history.pushState({}, "", "/app/conv_ext_" + convSeq);
        titleEl.textContent = prompt.slice(0, 24);
      }

      const u = document.createElement("user-query");
      const content = document.createElement("div");
      content.setAttribute("data-test-id", "user-query");
      content.className = "user-query-container";
      content.textContent = prompt;
      u.appendChild(content);
      historyEl.appendChild(u);

      const r = document.createElement("model-response");
      historyEl.appendChild(r);

      const filesTag = uploadedNames.length ? " [files: " + uploadedNames.join(",") + "]" : "";
      uploadedNames = [];
      filePreviews.innerHTML = "";

      if (activeFeature === "deep_research") {
        r.innerHTML =
          '<message-content><div class="markdown"><p>Proposed Research Plan: 1. Inspect specs 2. Compare benchmarks</p></div></message-content>' +
          '<button data-test-id="start-research-button">Start research</button>';
        r.querySelector('[data-test-id="start-research-button"]').addEventListener("click", (ev) => {
          ev.currentTarget.remove();
          sendBtn.classList.add("hidden");
          stopBtn.classList.remove("hidden");
          r.innerHTML =
            '<deep-research-progress aria-busy="true">Researching...</deep-research-progress>' +
            '<deep-research-report><div class="markdown"></div></deep-research-report>';
          activeTimer = setTimeout(() => {
            r.innerHTML =
              '<deep-research-report><div class="markdown"><h2>Deep Research Report</h2><p>Completed synthesis' + filesTag + '.</p></div></deep-research-report>' +
              '<deep-research-sources><a href="https://www.google.com/url?q=https%3A%2F%2Fdocs.example.org%2Fspec">Official Spec</a></deep-research-sources>' +
              '<message-actions><button aria-label="Copy">Copy</button></message-actions>';
            stopBtn.classList.add("hidden");
            sendBtn.classList.remove("hidden");
          }, 250);
        });
        return;
      }

      sendBtn.classList.add("hidden");
      stopBtn.classList.remove("hidden");
      r.innerHTML =
        '<mat-progress-bar aria-busy="true"></mat-progress-bar>' +
        '<message-content><div class="markdown"><p>Streaming...</p></div></message-content>';

      const delay = prompt.includes("ASYNC_HOLD") ? 2000 : 180;
      activeTimer = setTimeout(() => {
        if (activeFeature === "create_image") {
          r.innerHTML =
            '<message-content><div class="markdown"><p>Generated your image:</p>' +
            '<generated-image><img alt="Sample art" width="64" height="64" src="data:image/png;base64,${VALID_64PX_PNG_BASE64}" /></generated-image>' +
            '</div></message-content><message-actions><button aria-label="Copy">Copy</button></message-actions>';
        } else {
          if (activeFeature === "canvas") {
            canvasPanel.classList.remove("hidden");
          }
          r.innerHTML =
            '<message-content><div class="markdown"><p>Reply to: ' + prompt + filesTag + '</p></div></message-content>' +
            '<message-actions><button aria-label="Copy">Copy</button></message-actions>';
        }
        stopBtn.classList.add("hidden");
        sendBtn.classList.remove("hidden");
      }, delay);
    }
  </script>
</body>
</html>`;
}

function parseStructured<T>(res: { content?: unknown; structuredContent?: unknown }): T {
  if (res.structuredContent) return res.structuredContent as T;
  const blocks = res.content as Array<{ type: string; text?: string }>;
  const text = blocks.find((b) => b.type === "text" && b.text)?.text ?? "{}";
  return JSON.parse(text) as T;
}

describe("v2 Extension Driver + real extension/content.js E2E over stdio MCP", () => {
  let httpServer: http.Server;
  let fixtureUrl: string;
  let browser: Browser;
  let page: Page;
  let tempDir: string;
  let client: Client;
  let bridgeWs: WebSocket;

  const token = crypto.randomBytes(32).toString("hex");
  const testOrigin = "chrome-extension://cccccccccccccccccccccccccccccccc";
  const bridgePort = 27_400 + Math.floor(Math.random() * 1_000);

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-ext-e2e-"));

    httpServer = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(renderV2GeminiFixtureHtml());
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = httpServer.address();
    if (!addr || typeof addr === "string") throw new Error("Mock server bind failed");
    fixtureUrl = `http://127.0.0.1:${addr.port}/app`;

    browser = await chromium
      .launch({ channel: "chrome", headless: true })
      .catch(() => chromium.launch({ headless: true }));
    page = await browser.newPage();
    await page.goto(fixtureUrl, { waitUntil: "domcontentloaded" });

    // Load the REAL extension/content.js into the Playwright page!
    const contentJsSource = await fs.readFile(
      path.resolve(process.cwd(), "extension", "content.js"),
      "utf8",
    );
    await page.addScriptTag({ content: contentJsSource });

    // Start the REAL compiled MCP server in extension driver mode
    const distEntry = path.resolve(process.cwd(), "dist", "index.js");
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [distEntry],
      env: {
        ...process.env,
        GEMINI_DRIVER: "extension",
        GEMINI_LEGACY_DOM_TOOLS: "1",
        GEMINI_APP_URL: fixtureUrl,
        GEMINI_ALLOW_LOCAL_URL: "true",
        GEMINI_EXTENSION_PORT: String(bridgePort),
        GEMINI_EXTENSION_TOKEN: token,
        GEMINI_EXTENSION_ID: "cccccccccccccccccccccccccccccccc",
        GEMINI_BRIDGE_CONFIG_PATH: path.join(tempDir, "bridge.json"),
        GEMINI_SESSIONS_PATH: path.join(tempDir, "sessions.json"),
        GEMINI_OUTPUT_ROOT: tempDir,
        GEMINI_QUIESCENCE_MS: "250",
      },
    });
    client = new Client({ name: "gemini-ext-e2e-client", version: "2.0.0" });
    await client.connect(transport);

    // Connect a loopback WS bridge harness mimicking background.js -> real content.js
    bridgeWs = new WebSocket(`ws://127.0.0.1:${bridgePort}/gemini-mcp`, {
      headers: { Origin: testOrigin },
    });

    await new Promise<void>((resolve, reject) => {
      let sNonce = "";
      let cNonce = "";
      bridgeWs.once("error", reject);
      bridgeWs.on("message", async (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
        if (msg.type === "challenge" && typeof msg.serverNonce === "string") {
          sNonce = msg.serverNonce;
          cNonce = crypto.randomBytes(24).toString("hex");
          bridgeWs.send(
            JSON.stringify({
              type: "auth",
              clientNonce: cNonce,
              proof: hmacHex(token, `client-auth:${sNonce}:${cNonce}`),
              extensionVersion: "2.0.19",
            }),
          );
          return;
        }
        if (msg.type === "auth_ok") {
          resolve();
          return;
        }
        if (msg.type === "ping") {
          bridgeWs.send(JSON.stringify({ type: "pong" }));
          return;
        }
        if (msg.type === "rpc" && typeof msg.id === "string" && typeof msg.method === "string") {
          try {
            let result: unknown;
            if (msg.method === "ensure_ready") {
              result = { tabId: 1, url: page.url() };
            } else if (msg.method === "capture_screenshot") {
              const buf = await page.screenshot({ type: "png" });
              result = { base64: buf.toString("base64") };
            } else {
              result = await page.evaluate(
                async ({ action, params }) => {
                  const api = (
                    window as unknown as {
                      __geminiMcpContentApi: {
                        dispatchAction: (m: Record<string, unknown>) => Promise<unknown>;
                      };
                    }
                  ).__geminiMcpContentApi;
                  return api.dispatchAction({ action, ...params });
                },
                { action: msg.method, params: (msg.params as Record<string, unknown>) || {} },
              );
            }
            bridgeWs.send(JSON.stringify({ type: "rpc_result", id: msg.id, ok: true, result }));
          } catch (err) {
            bridgeWs.send(
              JSON.stringify({
                type: "rpc_result",
                id: msg.id,
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              }),
            );
          }
        }
      });
    });
  });

  afterAll(async () => {
    bridgeWs?.close();
    await client?.close().catch(() => {});
    await browser?.close().catch(() => {});
    await new Promise<void>((resolve) => httpServer?.close(() => resolve()));
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  it("reads and closes the model popover without toggling an already open menu", async () => {
    const trigger = page.getByRole("button", { name: "Gemini 4 Pro" });
    await trigger.click();
    const listed = parseStructured<{ ok: boolean; models: { label: string }[] }>(
      await client.callTool({ name: "gemini_list_models", arguments: {} }),
    );
    expect(listed.ok).toBe(true);
    expect(listed.models.map((model) => model.label)).toEqual(["Gemini 4 Pro", "Gemini 3 Flash"]);
    expect(await trigger.getAttribute("aria-expanded")).toBe("false");
  });

  it("keeps a late submit pollable and counts nested markup as one turn", async () => {
    const start = await client.callTool({
      name: "gemini_ask",
      arguments: { prompt: "DELAYED_SEND", isolation: "temporary", wait: false },
    });
    const jobId = (start.structuredContent?.job as { jobId?: string } | undefined)?.jobId;
    expect(jobId).toBeTruthy();
    const done = await client.callTool({
      name: "gemini_poll",
      arguments: { jobId, waitMs: 12000 },
    });
    expect(done.structuredContent).toMatchObject({
      ok: true,
      job: { status: "completed", turnIndex: 0 },
    });
    const conversation = await client.callTool({
      name: "gemini_get_conversation",
      arguments: { lastNTurns: 5 },
    });
    expect(conversation.structuredContent?.turns).toEqual([
      expect.objectContaining({ index: 0, userText: "DELAYED_SEND" }),
    ]);
    expect(await page.evaluate(() => (window as unknown as { __sendClicks: number }).__sendClicks)).toBe(1);
  });

  it("handles temporary chat isolation, Deep Research plan pause + confirm + report save + sources extraction", async () => {
    // 1. One-shot task defaults to Temporary Chat isolation
    const tempAsk = parseStructured<{
      ok: boolean;
      job: {
        status: string;
        isolation: string;
        temporaryActive: boolean;
        response: { markdown: string };
      };
    }>(
      await client.callTool({
        name: "gemini_ask",
        arguments: { prompt: "Quick one-shot check" },
      }),
    );
    expect(tempAsk.ok).toBe(true);
    expect(tempAsk.job.isolation).toBe("temporary");
    expect(tempAsk.job.temporaryActive).toBe(true);
    expect(tempAsk.job.response.markdown).toContain("Quick one-shot check");
    expect(await page.locator(".ql-editor").innerText()).toBe("");

    const secondTempAsk = parseStructured<typeof tempAsk>(
      await client.callTool({
        name: "gemini_ask",
        arguments: { prompt: "Independent next one-shot check" },
      }),
    );
    expect(secondTempAsk.ok).toBe(true);
    expect(secondTempAsk.job.temporaryActive).toBe(true);
    expect(await page.locator("user-query").allTextContents()).toEqual(["Independent next one-shot check"]);

    // 2. Deep Research with pause -> confirm -> saveToFile + sources[]
    const reportFile = path.join(tempDir, "research-report.md");
    const drStart = parseStructured<{
      ok: boolean;
      job: {
        jobId: string;
        status: string;
        sessionKey?: string;
        response?: { markdown: string };
      };
    }>(
      await client.callTool({
        name: "gemini_ask",
        arguments: {
          prompt: "Research MCP architectures",
          feature: "deep_research",
          sessionKey: "mcp-research",
          researchPlanAction: "pause",
          includeSources: true,
          saveToFile: reportFile,
        },
      }),
    );
    expect(drStart.ok).toBe(true);
    expect(drStart.job.status).toBe("awaiting_research_plan");

    // While awaiting_research_plan, tab lease is held -> concurrent ask must return busy!
    const busyAttempt = parseStructured<{ ok: boolean; busy: boolean; activeJobId: string }>(
      await client.callTool({
        name: "gemini_ask",
        arguments: { prompt: "Should be rejected while busy" },
      }),
    );
    expect(busyAttempt.ok).toBe(false);
    expect(busyAttempt.busy).toBe(true);
    expect(busyAttempt.activeJobId).toBe(drStart.job.jobId);

    for (const name of ["gemini_list_models", "gemini_list_conversations"]) {
      const result = await client.callTool({ name, arguments: {} });
      expect(result.structuredContent).toMatchObject({
        ok: false,
        busy: true,
        activeJobId: drStart.job.jobId,
      });
    }

    // Confirm plan & wait for final report
    const drDone = parseStructured<{
      ok: boolean;
      job: {
        status: string;
        response: {
          markdown: string;
          sources: Array<{ title: string; url: string; domain: string }>;
          savedFile?: { path: string; bytes: number };
        };
      };
    }>(
      await client.callTool({
        name: "gemini_poll",
        arguments: {
          jobId: drStart.job.jobId,
          action: "confirm_research_plan",
          waitMs: 10_000,
        },
      }),
    );
    expect(drDone.ok).toBe(true);
    expect(drDone.job.status).toBe("completed");
    expect(drDone.job.response.markdown).toContain("Deep Research Report");
    expect(drDone.job.response.sources).toEqual([
      { title: "Official Spec", url: "https://docs.example.org/spec", domain: "docs.example.org" },
    ]);
    expect(drDone.job.response.savedFile?.path).toBeTruthy();

    const savedText = await fs.readFile(reportFile, "utf8");
    expect(savedText).toContain("## Sources");
    expect(savedText).toContain("https://docs.example.org/spec");

    // Verify sessionKey was tracked in isolated MCP session store
    const sessions = parseStructured<{
      ok: boolean;
      sessions: Array<{ sessionKey: string; conversationId: string }>;
    }>(await client.callTool({ name: "gemini_sessions", arguments: { action: "list" } }));
    expect(sessions.ok).toBe(true);
    expect(sessions.sessions.some((s) => s.sessionKey === "mcp-research")).toBe(true);
  });

  it("extracts generated images to disk, extracts Canvas, and surfaces quota_limited cleanly", async () => {
    const imgDir = path.join(tempDir, "generated-imgs");
    const imgRes = parseStructured<{
      ok: boolean;
      job: {
        status: string;
        response: {
          savedImages?: Array<{ path: string; mimeType: string; bytes: number }>;
        };
      };
    }>(
      await client.callTool({
        name: "gemini_ask",
        arguments: {
          prompt: "Draw a minimal icon",
          feature: "create_image",
          isolation: "temporary",
          downloadImagesDir: imgDir,
        },
      }),
    );
    expect(imgRes.ok, JSON.stringify(imgRes)).toBe(true);
    expect(imgRes.job.response.savedImages, JSON.stringify(imgRes.job.response)).toHaveLength(1);
    expect(imgRes.job.response.savedImages![0].mimeType).toBe("image/png");
    const diskStat = await fs.stat(imgRes.job.response.savedImages![0].path);
    expect(diskStat.size).toBeGreaterThan(50);

    // Canvas extraction
    const canvasRes = parseStructured<{
      ok: boolean;
      job: { response: { canvas?: { title: string; content: string; language?: string } } };
    }>(
      await client.callTool({
        name: "gemini_ask",
        arguments: {
          prompt: "Draft TS module in Canvas",
          feature: "canvas",
          sessionKey: "canvas-work",
        },
      }),
    );
    expect(canvasRes.ok).toBe(true);
    expect(canvasRes.job.response.canvas).toEqual({
      title: "Design Doc",
      content: "export const version = 2;",
      language: "ts",
    });

    // Quota limit detection
    const quotaRes = parseStructured<{
      ok: boolean;
      job: { status: string; response: { uiBanner?: string } };
    }>(
      await client.callTool({
        name: "gemini_ask",
        arguments: {
          prompt: "TRIGGER_QUOTA test",
          isolation: "temporary",
        },
      }),
    );
    expect(quotaRes.ok).toBe(false);
    expect(quotaRes.job.status).toBe("quota_limited");
    expect(quotaRes.job.response.uiBanner).toMatch(/usage limit/i);
  });
});
