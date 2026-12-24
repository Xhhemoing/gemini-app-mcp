import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { loadConfig } from "../src/config.js";
import { CleanupQueue } from "../src/core/cleanup-queue.js";
import { JobManager } from "../src/core/job-manager.js";
import { SessionStore } from "../src/core/session-store.js";
import type { FastGenerateResult, GeminiDriver } from "../src/drivers/types.js";
import { ExtensionBridgeServer } from "../src/extension/bridge.js";
import { createLogger } from "../src/logger.js";
import { readWorkerSource } from "./worker-source.js";

function hmacHex(secret: string, message: string): string {
  return crypto.createHmac("sha256", secret).update(message, "utf8").digest("hex");
}

const TEST_EXT_ID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TEST_EXT_ORIGIN = `chrome-extension://${TEST_EXT_ID}`;

async function connectAuthenticatedClient(port: number, token: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/gemini-mcp`, {
    headers: { Origin: TEST_EXT_ORIGIN },
  });
  const received: Array<Record<string, unknown>> = [];
  let resolveAuth!: () => void;
  const authReady = new Promise<void>((resolve, reject) => {
    resolveAuth = resolve;
    ws.once("error", reject);
  });

  ws.on("message", (raw) => {
    const msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
    if (msg.type === "challenge" && typeof msg.serverNonce === "string") {
      const clientNonce = crypto.randomBytes(16).toString("hex");
      ws.send(
        JSON.stringify({
          type: "auth",
          clientNonce,
          proof: hmacHex(token, `client-auth:${msg.serverNonce}:${clientNonce}`),
          extensionVersion: "2.12.0",
        }),
      );
      return;
    }
    if (msg.type === "auth_ok") {
      resolveAuth();
      return;
    }
    received.push(msg);
  });

  await authReady;
  return { ws, received };
}

function makeTestConfig(tmpDir: string) {
  return loadConfig([], {
    GEMINI_APP_URL: "https://gemini.google.com/app",
    GEMINI_APP_SESSIONS_PATH: path.join(tmpDir, "sessions.json"),
    GEMINI_APP_CLEANUP_QUEUE_PATH: path.join(tmpDir, "cleanup-queue.json"),
    GEMINI_APP_BRIDGE_CONFIG_PATH: path.join(tmpDir, "bridge.json"),
    GEMINI_APP_AUTH_USER: "5",
    GEMINI_APP_AUTH_USER_POOL: "5",
  });
}

describe("Single-account high concurrency & resilient channel upgrades", () => {
  const tempDirs: string[] = [];
  const bridges: ExtensionBridgeServer[] = [];

  afterEach(async () => {
    await Promise.all(bridges.splice(0).map((b) => b.stop().catch(() => {})));
    await Promise.all(tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true }).catch(() => {})));
  });

  it("1. Bridge survives disconnect for resilient RPCs via sync_inflight (buffered + active + restarted) while failing non-resilient RPCs immediately", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-resilient-bridge-"));
    tempDirs.push(tmpDir);
    const token = "b".repeat(64);
    const bridge = new ExtensionBridgeServer(
      {
        port: 0,
        token,
        extensionId: TEST_EXT_ID,
        bridgeConfigPath: path.join(tmpDir, "bridge.json"),
        reconnectGraceMs: 5_000,
        heartbeatIntervalMs: 120,
        heartbeatTimeoutMs: 400,
      },
      createLogger("error"),
    );
    bridges.push(bridge);
    await bridge.start();

    const c1 = await connectAuthenticatedClient(bridge.port, token);

    const pBuffered = bridge.callRpc<{ ok: string }>("fast_generate", { jobId: "j_buf" }, 5_000, {
      resilientOnDisconnect: true,
    });
    const pActive = bridge.callRpc<{ ok: string }>("fast_generate", { jobId: "j_act" }, 5_000, {
      resilientOnDisconnect: true,
    });
    const pLost = bridge.callRpc<{ ok: string }>("fast_generate", { jobId: "j_lost" }, 5_000, {
      resilientOnDisconnect: true,
    });
    const pNonResilient = bridge.callRpc("inspect_session", {}, 5_000);

    await vi.waitFor(() => expect(c1.received.filter((m) => m.type === "rpc")).toHaveLength(4));
    const rpcIds = Object.fromEntries(
      c1.received
        .filter((m) => m.type === "rpc")
        .map((m) => [((m.params as { jobId?: string })?.jobId ?? m.method) as string, m.id as string]),
    );

    // Drop WS while all 4 RPCs are in flight
    c1.ws.close();
    await expect(pNonResilient).rejects.toThrow(/disconnected/i);

    // Reconnect and sync_inflight: j_buf already finished, j_act still active, j_lost dropped by SW restart
    const c2 = await connectAuthenticatedClient(bridge.port, token);
    c2.ws.send(
      JSON.stringify({
        type: "sync_inflight",
        activeIds: [rpcIds.j_act],
        bufferedResults: [{ id: rpcIds.j_buf, ok: true, result: { ok: "from-buffer" } }],
      }),
    );

    await expect(pBuffered).resolves.toEqual({ ok: "from-buffer" });
    await expect(pLost).rejects.toThrow(/BRIDGE_SW_RESTARTED/);

    // Complete the still-active resilient RPC on the new socket
    c2.ws.send(JSON.stringify({ type: "rpc_result", id: rpcIds.j_act, ok: true, result: { ok: "resumed-live" } }));
    await expect(pActive).resolves.toEqual({ ok: "resumed-live" });
    c2.ws.close();
  });

  it("2. Bridge keeps socket alive when rpc_progress frames arrive during heavy load without pong", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-hb-load-"));
    tempDirs.push(tmpDir);
    const token = "c".repeat(64);
    const bridge = new ExtensionBridgeServer(
      {
        port: 0,
        token,
        extensionId: TEST_EXT_ID,
        bridgeConfigPath: path.join(tmpDir, "bridge.json"),
        heartbeatIntervalMs: 80,
        heartbeatTimeoutMs: 220,
      },
      createLogger("error"),
    );
    bridges.push(bridge);
    await bridge.start();

    const c = await connectAuthenticatedClient(bridge.port, token);
    const rpc = bridge.callRpc<{ done: boolean }>("fast_generate", { jobId: "j_hb" }, 2_000, {
      resilientOnDisconnect: true,
    });
    await vi.waitFor(() => expect(c.received.some((m) => m.type === "rpc")).toBe(true));
    const rpcId = c.received.find((m) => m.type === "rpc")!.id as string;

    const sender = setInterval(() => {
      if (c.ws.readyState === WebSocket.OPEN) {
        c.ws.send(JSON.stringify({ type: "rpc_progress", id: rpcId, progress: { stage: "streaming", textChars: 10 } }));
      }
    }, 60);
    await new Promise((r) => setTimeout(r, 360));
    clearInterval(sender);

    expect(bridge.isClientConnected()).toBe(true);
    c.ws.send(JSON.stringify({ type: "rpc_result", id: rpcId, ok: true, result: { done: true } }));
    await expect(rpc).resolves.toEqual({ done: true });
    c.ws.close();
  });

  it("3. Extension buffers resilient fast_generate results across WS drop and delivers via sync_inflight on reconnect; deduplicates forceRefresh XSRF and retries transient 503/429", async () => {
    const sockets: MockSocket[] = [];
    class MockSocket {
      static OPEN = 1;
      static CONNECTING = 0;
      readyState = 1;
      listeners = new Map<string, (ev: unknown) => unknown>();
      sent: Array<Record<string, unknown>> = [];
      constructor(public url: string) {
        sockets.push(this);
      }
      addEventListener(type: string, fn: (ev: unknown) => unknown) {
        this.listeners.set(type, fn);
      }
      send(raw: string) {
        this.sent.push(JSON.parse(raw));
      }
      close() {
        this.readyState = 3;
      }
    }

    let appFetchCount = 0;
    let streamFetchCount = 0;
    let releaseStream!: () => void;
    const streamStarted = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });
    let finishStream!: () => void;
    const streamGate = new Promise<void>((resolve) => {
      finishStream = resolve;
    });

    const fetchMock = async (url: string) => {
      if (url.endsWith("/app")) {
        appFetchCount += 1;
        return new Response(`{"SNlM0e":"xsrf_${appFetchCount}_abcdef","cfb2h":"boq_gemini-web-uiserver_20261201.02_p0"}`);
      }
      if (url.includes("StreamGenerate")) {
        streamFetchCount += 1;
        if (streamFetchCount === 1) {
          releaseStream();
          await streamGate;
          const frame = [null, ["c_resilient", "r_1"], null, null, [["rc_1", ["Survived disconnect!"]]]];
          return new Response(`${JSON.stringify([["wrb.fr", null, JSON.stringify(frame)]])}\n`);
        }
        if (streamFetchCount === 2) {
          return new Response("Service Unavailable", { status: 503 });
        }
        if (streamFetchCount === 3) {
          return new Response("Too Many Requests", { status: 429 });
        }
        const frame = [null, ["c_retried", "r_2"], null, null, [["rc_2", ["Recovered after 503+429!"]]]];
        return new Response(`${JSON.stringify([["wrb.fr", null, JSON.stringify(frame)]])}\n`);
      }
      return new Response(null, { status: 404 });
    };

    const token = "d".repeat(64);
    const noListener = { addListener: () => {} };
    const context = vm.createContext({
      URL,
      URLSearchParams,
      AbortController,
      TextEncoder,
      TextDecoder,
      crypto,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      WebSocket: MockSocket,
      fetch: fetchMock,
      chrome: {
        runtime: {
          onInstalled: noListener,
          onStartup: noListener,
          onMessage: noListener,
          getManifest: () => ({ version: "2.12.0" }),
        },
        alarms: { create() {}, onAlarm: noListener },
        storage: {
          local: {
            get: async () => ({ token, enabled: true, port: 17321, authUser: "5" }),
            set: async () => {},
          },
          session: {
            get: async () => ({}),
            set: async () => {},
          },
        },
        tabs: { onRemoved: noListener, onUpdated: noListener },
        action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
      },
    });
    vm.runInContext(await readWorkerSource(), context);
    await vm.runInContext(`connectBridge()`, context);
    vm.runInContext(`socketAuthenticated = true; scheduleReconnect = () => {}; scanAndStoreUsage = async () => {}; recycleIdleManagedTab = async () => {};`, context);

    // A) Resilient RPC survives WS close and delivers result via sync_inflight on reconnect
    const ws1 = sockets[sockets.length - 1];
    const rpcPromise = ws1.listeners.get("message")!({
      data: JSON.stringify({
        type: "rpc",
        id: "rpc-resilient-1",
        method: "fast_generate",
        params: { jobId: "j_r1", prompt: "survive ws drop", model: "Neon", temporary: false, resilientOnDisconnect: true },
      }),
    });
    await streamStarted;

    // Simulate WS drop while stream is active
    ws1.close();
    ws1.listeners.get("close")!({ code: 1006, reason: "Abnormal closure" });

    // Stream finishes while disconnected -> must buffer instead of aborting
    finishStream();
    await rpcPromise;
    expect(vm.runInContext(`bufferedFastResults.size`, context)).toBe(1);

    // Reconnect and complete auth handshake -> sync_inflight flushes buffered result
    await vm.runInContext(`connectBridge()`, context);
    const ws2 = sockets[sockets.length - 1];
    const serverNonce = "0123456789abcdef0123456789abcdef";
    await ws2.listeners.get("message")!({ data: JSON.stringify({ type: "challenge", serverNonce }) });
    const authFrame = ws2.sent.find((m) => m.type === "auth")!;
    const expectedServerProof = hmacHex(token, `server-auth:${serverNonce}:${authFrame.clientNonce}`);
    await ws2.listeners.get("message")!({ data: JSON.stringify({ type: "auth_ok", proof: expectedServerProof }) });

    const syncFrame = ws2.sent.find((m) => m.type === "sync_inflight");
    expect(syncFrame).toBeDefined();
    expect((syncFrame!.bufferedResults as Array<{ id: string; ok: boolean }>)).toEqual([
      expect.objectContaining({ id: "rpc-resilient-1", ok: true }),
    ]);
    expect(vm.runInContext(`bufferedFastResults.size`, context)).toBe(0);

    // B) XSRF thundering-herd guard: 5 concurrent forceRefresh calls reuse token within 3s
    const beforeApp = appFetchCount;
    await vm.runInContext(
      `Promise.all([
        fetchAppBootstrapTokens(5, true),
        fetchAppBootstrapTokens(5, true),
        fetchAppBootstrapTokens(5, true),
        fetchAppBootstrapTokens(5, true),
        fetchAppBootstrapTokens(5, true),
      ])`,
      context,
    );
    expect(appFetchCount - beforeApp).toBe(0);

    // C) Transient 503 + burst 429 retry succeeds on 3rd attempt (0-byte before retry)
    const retryRes = await vm.runInContext(
      `fastGenerate({ prompt: "retry test", model: "Neon", temporary: false, authUser: "5" })`,
      context,
    );
    expect((retryRes as { text: string }).text).toContain("Recovered after 503+429!");
    expect(streamFetchCount).toBe(4);
  });

  it("4. JobManager runs 10 concurrent Carbon asks truly in parallel, recovers fast_rpc via fastGetConversation on BRIDGE_SW_RESTARTED, and waits patiently for background Deep Research composer readiness without premature forceReload", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-jm-concurrency-"));
    tempDirs.push(tmpDir);
    const config = makeTestConfig(tmpDir);

    let inFlight = 0;
    let peakInFlight = 0;
    let domEnsureCalls = 0;
    let domForceReloadCalls = 0;
    let domInspectCalls = 0;
    let domSubmitted = false;
    let simulateSwRestart = false;

    const driver = {
      connectionMode: "extension",
      config,
      start: async () => {},
      isConnected: () => true,
      withDomLock: async <T>(fn: () => Promise<T>) => fn(),
      ensureReady: async (opts?: { forceReload?: boolean }) => {
        domEnsureCalls += 1;
        if (opts?.forceReload) domForceReloadCalls += 1;
      },
      inspectSession: async () => {
        domInspectCalls += 1;
        // Simulate background tab taking 6 polls (~4.5s) to hydrate Angular composer
        if (domInspectCalls <= 6) {
          return {
            status: "error",
            url: config.appUrl,
            conversationId: null,
            title: null,
            currentModel: null,
            connectionMode: "extension",
            actionRequired: "Gemini composer was not found on the current page.",
          };
        }
        return {
          status: "ready",
          url: config.appUrl,
          conversationId: null,
          title: null,
          currentModel: "Carbon",
          connectionMode: "extension",
        };
      },
      startNewChat: async () => ({ temporaryActive: false }),
      openConversation: async (id: string) => ({ id }),
      listConversations: async () => ({ conversations: [] }),
      listModels: async () => ({ currentModel: "Carbon", models: [] }),
      selectModel: async (m: string) => ({ previousModel: null, selectedModel: m }),
      setFeature: async () => ({}),
      uploadFiles: async () => ({}),
      submitPrompt: async () => {
        domSubmitted = true;
        return { submitted: true };
      },
      confirmResearchPlan: async () => ({ confirmed: true }),
      stopGeneration: async () => ({ stopped: true }),
      probeStream: async () => ({
        userCount: domSubmitted ? 1 : 0,
        responseCount: domSubmitted ? 1 : 0,
        stopVisible: false,
        busyVisible: false,
        lastHtmlHash: domSubmitted ? "h1" : "",
        lastHtmlLength: domSubmitted ? 50 : 0,
        lastHtmlNonEmpty: domSubmitted,
        actionBarVisible: domSubmitted,
        researchPlanVisible: domSubmitted,
      }),
      pollTurnState: async () => ({
        session: {
          status: domSubmitted ? "awaiting_research_plan" : "ready",
          url: `${config.appUrl}/c_dom_dr`,
          conversationId: "c_dom_dr",
          title: "DR",
          currentModel: "Carbon",
          connectionMode: "extension",
        },
        probe: {
          userCount: domSubmitted ? 1 : 0,
          responseCount: domSubmitted ? 1 : 0,
          stopVisible: false,
          busyVisible: false,
          lastHtmlHash: domSubmitted ? "h1" : "",
          lastHtmlLength: domSubmitted ? 50 : 0,
          lastHtmlNonEmpty: domSubmitted,
          actionBarVisible: domSubmitted,
          researchPlanVisible: domSubmitted,
        },
      }),
      extractRawTurn: async () => ({ markdown: "## Research Plan", plainText: "Research Plan", codeBlocks: [], sources: [], images: [] }),
      extractRawConversation: async () => [],
      captureScreenshot: async () => Buffer.alloc(0),
      getDiagnostics: () => ({}),
      fastGenerate: async (opts): Promise<FastGenerateResult> => {
        if (simulateSwRestart) {
          opts.onProgress?.({ stage: "streaming", cid: "c_cloud_rec", authUser: "5", elapsedMs: 100 });
          throw new Error('BRIDGE_SW_RESTARTED: Extension reconnected without active RPC "rpc-x".');
        }
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 80));
        inFlight -= 1;
        return {
          text: `ok:${opts.prompt}`,
          requestedModel: "Carbon",
          reportedModel: "Carbon High",
          conversationId: null,
          remoteConversationId: null,
          authUser: "5",
          responseId: "r_1",
          choiceId: "rc_1",
          temporaryActive: true,
          url: config.appUrl,
        };
      },
      fastGetConversation: async () => ({
        conversationId: "c_cloud_rec",
        url: `${config.appUrl}/c_cloud_rec`,
        title: "Recovered",
        inProgress: false,
        turns: [
          {
            index: 0,
            userText: "recover me",
            rid: "r_rec",
            rcid: "rc_rec",
            assistantMarkdown: "Recovered cloud reply after SW restart!",
            assistantPlainText: "Recovered cloud reply after SW restart!",
            sources: [{ url: "https://example.com/src", title: "Example" }],
          },
        ],
      }),
    } as unknown as GeminiDriver;

    const jm = new JobManager(
      driver,
      new SessionStore(config.sessionsPath),
      new CleanupQueue(config.cleanupQueuePath),
    );

    try {
      // 4a. 10 concurrent Carbon asks run truly in parallel on the single Ultra account
      const batch = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          jm.submitAsk({ prompt: `q${i}`, model: "Carbon", crossReview: false, wait: true }),
        ),
      );
      expect(batch.every((r) => r.ok)).toBe(true);
      expect(peakInFlight).toBe(10);

      // 4b. Standard fast_rpc recovers seamlessly via fastGetConversation after BRIDGE_SW_RESTARTED
      simulateSwRestart = true;
      const recovered = await jm.submitAsk({ prompt: "recover me", model: "Neon", crossReview: false, wait: true });
      expect(recovered.ok).toBe(true);
      expect(recovered.job?.response?.markdown).toContain("Recovered cloud reply after SW restart!");

      // 4c. Deep Research routes straight to isolated DOM without hitting broken Turn 1 fast_rpc,
      //     and waits past 4 polls (~4.5s) for background composer hydration without premature forceReload
      simulateSwRestart = false;
      const dr = await jm.submitAsk({
        prompt: "research B",
        feature: "deep_research",
        researchPlanAction: "pause",
        wait: true,
        timeoutMs: 30_000,
        syncWaitCapMs: 10_000,
      });
      expect(dr.ok).toBe(true);
      expect(dr.job?.transport).toBe("dom");
      expect(dr.job?.status).toBe("awaiting_research_plan");
      expect(domEnsureCalls).toBe(1);
      expect(domForceReloadCalls).toBe(0);
      expect(domInspectCalls).toBeGreaterThanOrEqual(7);
      if (dr.job?.jobId) {
        await jm.stopJob(dr.job.jobId).catch(() => {});
      }
    } finally {
      jm.dispose();
    }
  });
});
