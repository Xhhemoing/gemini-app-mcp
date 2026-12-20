import { readWorkerSource } from "./worker-source.js";
import { mkdtemp, readFile, rm, stat, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { expect, it, vi } from "vitest";
import { JobManager } from "../src/core/job-manager.js";
import { SessionStore } from "../src/core/session-store.js";
import type { GeminiDriver } from "../src/drivers/types.js";
import type { SessionSnapshot, StreamProbe } from "../src/types.js";

type TabUpdateListener = (id: number, change: { status: string }) => void;

it("samples the content once per poll and reports same-length edits without HTML", async () => {
  const source = await readFile("extension/content.js", "utf8");
  const article = {
    innerHTML: "<p>one</p>",
    textContent: "one",
  };
  const response = {
    querySelector: (selector: string) => selector === "message-content" ? article : null,
    querySelectorAll: () => [],
  };
  const responseReads = vi.fn(() => [response]);
  const observe = vi.fn();
  const dispatchEvent = vi.fn();
  const document = {
    body: {},
    hidden: true,
    title: "Gemini",
    querySelectorAll: (selector: string) =>
      selector.startsWith("model-response,") ? responseReads() : [],
  };
  const window = {
    location: { href: "https://gemini.google.com/app/abc" },
    dispatchEvent,
  };
  const context = vm.createContext({
    window, document, URL, performance, CustomEvent,
    MutationObserver: class { observe = observe; },
  });
  vm.runInContext(source, context);
  expect(observe).not.toHaveBeenCalled();
  const poll = () => vm.runInContext(
    'window.__geminiMcpContentApi.dispatchAction({ action: "poll_turn_state" })',
    context,
  ) as Promise<{ probe: StreamProbe }>;
  const first = await poll();
  article.innerHTML = "<p>two</p>";
  const second = await poll();
  expect(observe).toHaveBeenCalledTimes(1);
  expect(dispatchEvent).toHaveBeenCalledTimes(2);
  expect(responseReads).toHaveBeenCalledTimes(2);
  expect(second.probe.lastHtmlLength).toBe(first.probe.lastHtmlLength);
  expect(second.probe.lastHtmlHash).not.toBe(first.probe.lastHtmlHash);
  expect(second.probe.lastHtmlNonEmpty).toBe(true);
  expect(second.probe).not.toHaveProperty("lastHtml");
});

it("skips unchanged job writes, resets quiescence on hash changes, and completes once", async () => {
  const dir = await mkdtemp(path.join("test", ".gemini-session-"));
  const storePath = path.join(dir, "sessions.json");
  const store = new SessionStore(storePath);
  const upsert = vi.spyOn(store, "upsert");
  const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
  const session: SessionSnapshot = {
    status: "ready", url: "https://gemini.google.com/app/abc", conversationId: "abc",
    title: "Existing", currentModel: "Pro", connectionMode: "extension",
  };
  const probe: StreamProbe = {
    userCount: 1, responseCount: 1, stopVisible: false, busyVisible: false,
    actionBarVisible: true, researchPlanVisible: false, lastHtmlLength: 10,
    lastHtmlHash: "01234567", lastHtmlNonEmpty: true, bannerText: null, quotaLimited: false,
  };
  const extractRawTurn = vi.fn(async () => ({
    cleanedHtml: "<p>two</p>", plainText: "two", codeBlocks: [],
  }));
  const pollTurnState = vi.fn(async () => ({ session, probe }));
  const manager = new JobManager({
    config: { quiescenceMs: 100 },
    ensureReady: async () => {},
    inspectSession: async () => session,
    startNewChat: async () => ({ temporaryActive: false }),
    submitPrompt: async () => ({
      prevUserCount: 0, prevResponseCount: 0, prevLastResponseHtmlLength: 0,
    }),
    pollTurnState, extractRawTurn,
  } as unknown as GeminiDriver, store);

  try {
    const submitted = await manager.submitAsk({ prompt: "Test", sessionKey: "test", wait: false });
    const jobId = submitted.job!.jobId;
    await utimes(storePath, 1, 1);
    const unchangedMtime = (await stat(storePath)).mtimeMs;
    await manager.pollJob(jobId);
    probe.lastHtmlHash = "89abcdef";
    clock.mockReturnValue(1200);
    expect((await manager.pollJob(jobId)).status).toBe("running");
    expect(extractRawTurn).not.toHaveBeenCalled();
    expect(upsert).toHaveBeenCalledTimes(1);
    const record = (await store.get("test"))!;
    await store.upsert(record);
    expect((await stat(storePath)).mtimeMs).toBe(unchangedMtime);

    await manager.pollJob(jobId);
    clock.mockReturnValue(1400);
    const results = await Promise.all([manager.pollJob(jobId), manager.pollJob(jobId)]);
    expect(results.map((result) => result.status)).toEqual(["completed", "completed"]);
    expect(extractRawTurn).toHaveBeenCalledTimes(1);
    expect(pollTurnState).toHaveBeenCalledTimes(4);
    expect(upsert).toHaveBeenCalledTimes(3);
    expect(upsert).toHaveBeenLastCalledWith(expect.objectContaining({ touch: true }));
    expect((await stat(storePath)).mtimeMs).toBeGreaterThan(unchangedMtime);
  } finally {
    clock.mockRestore();
    await rm(dir, { recursive: true, force: true });
  }
});

it.each([
  ["/app/abc", "ready", false, "remove"],
  ["/app", "ready", false, "remove"],
  ["/app", "generating", false, null],
  ["/app", "ready", true, null],
])("recycles only an inactive, ready managed tab (%s, %s, %s)", async (pathname, status, active, expected) => {
  const source = await readWorkerSource();
  const tab = { id: 23, windowId: 4, url: "https://gemini.google.com" + pathname, active };
  const noListener = { addListener: () => {} };
  const remove = vi.fn(async () => {});
  const discard = vi.fn(async () => {});
  const executeScript = vi.fn(async () => []);
  const getAll = vi.fn(async () => []);
  const set = vi.fn(async () => {});
  const context = vm.createContext({
    URL, setTimeout, clearTimeout,
    chrome: {
      runtime: { onInstalled: noListener, onStartup: noListener, onMessage: noListener },
      alarms: { create() {}, onAlarm: noListener },
      storage: {
        local: { get: async () => ({ token: "placeholder".repeat(4), enabled: false }) },
        session: { get: async () => ({}), set },
      },
      windows: { get: async () => ({ type: "normal", focused: true }), getAll },
      scripting: { executeScript },
      tabs: {
        onRemoved: noListener, onUpdated: noListener, get: async () => tab,
        remove, discard, sendMessage: async () => ({ status, url: tab.url }),
      },
      action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    },
  });
  const result = await vm.runInContext(source + `
    (async () => {
      const session = await handleRpcMethod("inspect_session");
      await setManagedTabId(23);
      lastRpcActivityMs = Date.now() - 300001;
      await recycleIdleManagedTab();
      return session;
    })();
  `, context);

  expect(result.status).toBe("disconnected");
  expect(getAll).not.toHaveBeenCalled();
  expect(discard.mock.calls).toHaveLength(0);
  expect(remove.mock.calls).toHaveLength(expected === "remove" ? 1 : 0);
  if (expected === "remove") expect(set).toHaveBeenLastCalledWith({ managedTabId: null });
});

it("recycles an idle managed tab after a service-worker restart using persisted state", async () => {
  const source = await readWorkerSource();
  const tab = { id: 23, windowId: 4, url: "https://gemini.google.com/app/abc", active: false };
  const noListener = { addListener: () => {} };
  let removed = false;
  const remove = vi.fn(async () => {
    removed = true;
  });
  const localState = {
    token: "placeholder".repeat(4),
    enabled: false,
    managedTabId: 23,
    managedTabIds: [23],
    lastRpcActivityMs: Date.now() - 60_000,
  };
  const localSet = vi.fn(async (next: Record<string, unknown>) => Object.assign(localState, next));
  const context = vm.createContext({
    URL, setTimeout, clearTimeout,
    chrome: {
      runtime: { onInstalled: noListener, onStartup: noListener, onMessage: noListener },
      alarms: { create() {}, onAlarm: noListener },
      storage: {
        local: { get: async () => localState, set: localSet },
        session: { get: async () => ({}), set: vi.fn(async () => {}) },
      },
      windows: { get: async () => ({ type: "normal", focused: true }), getAll: vi.fn(async () => []) },
      scripting: { executeScript: vi.fn(async () => []) },
      tabs: {
        onRemoved: noListener, onUpdated: noListener,
        get: async () => {
          if (removed) throw new Error("No tab with id: 23");
          return tab;
        },
        remove, sendMessage: async () => ({ status: "ready", url: tab.url }),
        query: vi.fn(async () => []),
      },
      action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    },
  });
  await vm.runInContext(source + `
    (async () => {
      activeManagedTabId = null;
      lastRpcActivityMs = 0;
      await recycleIdleManagedTab();
    })();
  `, context);

  expect(remove).toHaveBeenCalledOnce();
  expect(localSet).toHaveBeenCalledWith(expect.objectContaining({ managedTabId: null }));
});

it("navigates only the managed tab after Gemini leaves stale turns, without collapsing its group", async () => {
  const source = await readWorkerSource();
  const tab = { id: 23, windowId: 4, groupId: 7, url: "https://gemini.google.com/app" };
  const onUpdated = new Set<TabUpdateListener>();
  const noListener = { addListener: () => {} };
  const sendMessage = vi.fn()
    .mockResolvedValueOnce({ freshChatNavigationRequired: true })
    .mockResolvedValueOnce({ status: "ready" })
    .mockResolvedValueOnce({ temporaryActive: true });
  const navigate = vi.fn(async () => {
    for (const listener of onUpdated) listener(tab.id, { status: "complete" });
  });
  const groupUpdate = vi.fn();
  const executeScript = vi.fn(async () => []);
  const context = vm.createContext({
    URL, setTimeout, clearTimeout,
    chrome: {
      runtime: { onInstalled: noListener, onStartup: noListener, onMessage: noListener },
      alarms: { create() {}, onAlarm: noListener },
      storage: {
        local: { get: async () => ({ token: "placeholder".repeat(4), enabled: false }) },
        session: { get: async () => ({ managedTabId: tab.id }) },
      },
      tabs: {
        onRemoved: noListener,
        onUpdated: {
          addListener: (listener: TabUpdateListener) => onUpdated.add(listener),
          removeListener: (listener: TabUpdateListener) => onUpdated.delete(listener),
        },
        get: async () => tab,
        reload: navigate,
        sendMessage,
      },
      tabGroups: { query: async () => [{ id: tab.groupId }], update: groupUpdate },
      scripting: { executeScript },
      action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    },
  });
  const result = await vm.runInContext(
    source + "\nhandleRpcMethod('start_new_chat', { temporary: true });",
    context,
  );

  expect(result).toEqual({ temporaryActive: true });
  expect(navigate).toHaveBeenCalledExactlyOnceWith(tab.id);
  expect(sendMessage).toHaveBeenNthCalledWith(3, tab.id, expect.objectContaining({ afterNavigation: true }));
  expect(groupUpdate).not.toHaveBeenCalled();
  expect(onUpdated.size).toBe(1);
  expect(executeScript.mock.calls).toHaveLength(4);
});

it("flushes hidden-tab requestAnimationFrame chains and finite UI animations on __gemini_mcp_tick", async () => {
  const source = await readFile("extension/page-awake.js", "utf8");
  const listeners = new Map<string, () => void>();
  let finishedAnimCount = 0;
  const fakeAnim = {
    playState: "running",
    effect: { getComputedTiming: () => ({ iterations: 1, duration: 150 }) },
    finish() {
      this.playState = "finished";
      finishedAnimCount += 1;
    },
  };
  const infiniteSpinner = {
    playState: "running",
    effect: { getComputedTiming: () => ({ iterations: Infinity, duration: 1000 }) },
    finish() {
      throw new Error("Infinite spinner must never be fast-forwarded");
    },
  };

  const context = vm.createContext({
    requestAnimationFrame: () => 99,
    cancelAnimationFrame: () => {},
    addEventListener: (name: string, fn: () => void) => listeners.set(name, fn),
    document: {
      hidden: true,
      getAnimations: () => [fakeAnim, infiniteSpinner],
    },
    performance: { now: () => 1234 },
    MessageChannel,
    setTimeout,
    clearTimeout,
  });
  context.window = context;

  vm.runInContext(source, context);

  // Activate managed-tab flag first (personal tabs without __gemini_mcp_tick remain 100% native)
  listeners.get("__gemini_mcp_tick")?.();

  let chainedRan = false;
  (context.requestAnimationFrame as (cb: () => void) => number)(() => {
    (context.requestAnimationFrame as (cb: () => void) => number)(() => {
      chainedRan = true;
    });
  });

  listeners.get("__gemini_mcp_tick")?.();
  await new Promise((r) => setTimeout(r, 30));

  expect(chainedRan).toBe(true);
  expect(finishedAnimCount).toBe(1);
});

it("fetches Gemini Web 5-hour and 7-day usage quota via GraphQL without opening any tab and caches 30s", async () => {
  const source = await readWorkerSource();
  const noListener = { addListener: () => {} };
  const tabsCreate = vi.fn();
  const fetchMock = vi.fn(async (url: string) => ({
    ok: true,
    status: 200,
    type: "basic",
    text: async () =>
      `)]}'\n` +
      JSON.stringify([
        {
          data: {
            viewer: {
              rpcs: {
                getUsageInfo: {
                  subscriptionTier: "GOOGLE_ONE_AI_ULTRA",
                  pools: [
                    {
                      poolType: "GXU_FIVE_HOURLY",
                      percentageUsed: 0.244,
                      gxu: { windowRefreshesAt: "2026-12-02T10:00:00Z" },
                    },
                    {
                      poolType: "GXU_WEEKLY",
                      percentageUsed: 0.081,
                      gxu: { windowRefreshesAt: "2026-12-08T00:00:00Z" },
                    },
                  ],
                },
              },
            },
          },
        },
      ]),
    url,
  }));

  const context = vm.createContext({
    URL,
    URLSearchParams,
    AbortController,
    setTimeout,
    clearTimeout,
    fetch: fetchMock,
    chrome: {
      runtime: { onInstalled: noListener, onStartup: noListener, onMessage: noListener },
      alarms: { create() {}, onAlarm: noListener },
      storage: {
        local: { get: async () => ({ token: "placeholder".repeat(4), enabled: false }), set: async () => {} },
        session: { get: async () => ({}), set: async () => {} },
      },
      tabs: { onRemoved: noListener, onUpdated: noListener, create: tabsCreate },
      action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    },
  });

  const [first, second] = (await vm.runInContext(
    source +
      `
    (async () => {
      const a = await handleRpcMethod("get_usage", {});
      const b = await handleRpcMethod("get_usage", {});
      return [a, b];
    })();
  `,
    context,
  )) as [Record<string, unknown>, Record<string, unknown>];

  expect(tabsCreate).not.toHaveBeenCalled();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(first).toMatchObject({
    ok: true,
    subscriptionTier: "GOOGLE_ONE_AI_ULTRA",
    windows: [
      {
        name: "5 hours",
        poolType: "GXU_FIVE_HOURLY",
        percentUsed: 24,
        resetsAt: "2026-12-02T10:00:00.000Z",
        spanSeconds: 18000,
      },
      {
        name: "7 days",
        poolType: "GXU_WEEKLY",
        percentUsed: 8,
        resetsAt: "2026-12-08T00:00:00.000Z",
        spanSeconds: 604800,
      },
    ],
  });
  expect(second.cached).toBe(true);
});

it.each(["4 Carbon", null])("executes fast_generate without tabs, preserves reported identity %s and deletes temp chat", async (identity) => {
  const source = await readWorkerSource();
  const noListener = { addListener: () => {} };
  const tabsCreate = vi.fn();
  const seenRequests: Array<{ url: string; method?: string; headers?: Record<string, string>; body?: string }> = [];

  const fetchMock = vi.fn(async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
    seenRequests.push({ url, method: init?.method, headers: init?.headers, body: init?.body });
    if (url.endsWith("/app")) {
      return {
        ok: true,
        status: 200,
        type: "basic",
        text: async () => `<html><script>{"SNlM0e":"mock_xsrf_token_123456","cfb2h":"boq_gemini-web-uiserver_20261201.02_p0"}</script></html>`,
      };
    }
    if (url.includes("StreamGenerate")) {
      const inner = [
        null,
        ["c_temp_998877", "r_resp_1122"],
        null,
        null,
        [["rc_choice_1", ["[cite_start]FAST_CARBON_REPLY [cite: 1]"], ...Array(35).fill(null), [["Thought chain"]]]],
        "cf41b0e0dd7d53e5",
        null,
        null,
        identity,
      ];
      return {
        ok: true,
        status: 200,
        type: "basic",
        text: async () => `)]}'\n123\n${JSON.stringify([["wrb.fr", null, JSON.stringify(inner)]])}\n`,
      };
    }
    const payload = new URLSearchParams(String(init?.body)).get("f.req");
    expect(JSON.parse(payload!)).toEqual([[["GzXR5e", '["c_temp_998877"]', null, "d0"]]]);
    return { ok: true, status: 200, type: "basic", text: async () => JSON.stringify([["wrb.fr", "GzXR5e", null, null, null, [], "d0"]]) };
  });

  const context = vm.createContext({
    URL,
    URLSearchParams,
    AbortController,
    crypto: { randomUUID: () => "11111111-2222-3333-4444-555555555555" },
    setTimeout,
    clearTimeout,
    fetch: fetchMock,
    chrome: {
      runtime: { onInstalled: noListener, onStartup: noListener, onMessage: noListener },
      alarms: { create() {}, onAlarm: noListener },
      storage: {
        local: { get: async () => ({ token: "placeholder".repeat(4), enabled: false }), set: async () => {} },
        session: { get: async () => ({}), set: async () => {} },
      },
      tabs: { onRemoved: noListener, onUpdated: noListener, create: tabsCreate },
      action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    },
  });

  const result = (await vm.runInContext(
    source + `\nhandleRpcMethod("fast_generate", { prompt: "Hello Carbon", model: "gemini-4-carbon", temporary: true });`,
    context,
  )) as Record<string, unknown>;
  await new Promise((r) => setTimeout(r, 20));

  expect(tabsCreate).not.toHaveBeenCalled();
  expect(result).toMatchObject({
    text: "[cite_start]FAST_CARBON_REPLY [cite: 1]",
    thoughts: "Thought chain",
    reportedModel: identity,
    remoteConversationId: "temp_998877",
    conversationId: null,
    temporaryActive: true,
  });
  const streamReq = seenRequests.find((r) => r.url.includes("StreamGenerate"));
  expect(streamReq?.headers?.["x-goog-ext-525001261-jspb"]).toContain("95a4c0abcba24364");
  expect(streamReq?.headers?.["x-goog-ext-525001261-jspb"]).toContain(",8,2,");
  expect(seenRequests.some((r) => r.url.includes("rpcids=GzXR5e"))).toBe(true);
});

it("uploads attachments via content-push, supports multi-turn inner[2], coalesces SNlM0e, and isolates per-slot tabs", async () => {
  const source = await readWorkerSource();
  const noListener = { addListener: () => {} };
  let appFetches = 0;
  const createdTabs: Array<{ id: number; url: string; active: boolean; status: string }> = [];
  const removedTabIds: number[] = [];
  const seenStreams: string[] = [];

  const fetchMock = vi.fn(async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: unknown }) => {
    if (url.includes("content-push.googleapis.com/upload")) {
      expect(init?.headers?.["Push-ID"]).toBe("feeds/mcudyrk2a4khkz");
      return {
        ok: true,
        status: 200,
        type: "basic",
        text: async () => "/contrib_service/ttl_1d/mock_file_token_xyz",
      };
    }
    if (url.endsWith("/app")) {
      appFetches += 1;
      await new Promise((r) => setTimeout(r, 15));
      return {
        ok: true,
        status: 200,
        type: "basic",
        text: async () => `<html><script>{"SNlM0e":"coalesced_xsrf_123456","cfb2h":"boq_gemini-web-uiserver_20261201.02_p0"}</script></html>`,
      };
    }
    if (url.includes("StreamGenerate")) {
      seenStreams.push(String(init?.body || ""));
      const inner = [
        null,
        ["c_multi_7788", "r_turn2_99"],
        null,
        null,
        [["rc_turn2_01", ["MULTI_UPLOAD_OK"]]],
        "e6fa609c3fa255c0",
        null,
        null,
        "4 Neon",
      ];
      return {
        ok: true,
        status: 200,
        type: "basic",
        text: async () => `)]}'\n100\n${JSON.stringify([["wrb.fr", null, JSON.stringify(inner)]])}\n`,
      };
    }
    return { ok: true, status: 200, type: "basic", text: async () => ")]}'\n[]" };
  });

  const context = vm.createContext({
    URL,
    URLSearchParams,
    AbortController,
    FormData,
    Blob,
    atob,
    TextDecoder,
    crypto: { randomUUID: () => "22222222-3333-4444-5555-666666666666" },
    setTimeout,
    clearTimeout,
    fetch: fetchMock,
    chrome: {
      runtime: { onInstalled: noListener, onStartup: noListener, onMessage: noListener },
      alarms: { create() {}, onAlarm: noListener },
      storage: {
        local: { get: async () => ({ token: "placeholder".repeat(4), enabled: false }), set: async () => {} },
        session: { get: async () => ({}), set: async () => {} },
      },
      windows: { getAll: async () => [{ id: 1, focused: true, type: "normal" }], get: async () => ({ id: 1, type: "normal" }) },
      tabs: {
        onRemoved: noListener,
        onUpdated: noListener,
        create: async (opts: { url: string; active?: boolean }) => {
          const tab = { id: 100 + createdTabs.length, url: opts.url, active: Boolean(opts.active), status: "complete" };
          createdTabs.push(tab);
          return tab;
        },
        get: async (id: number) => createdTabs.find((t) => t.id === id) || null,
        remove: async (id: number) => {
          removedTabIds.push(id);
        },
        query: async () => createdTabs,
      },
      scripting: { executeScript: async () => [{ documentId: "doc1" }] },
      action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    },
  });

  const [r1, r2] = (await vm.runInContext(
    source +
      `\nPromise.all([
        handleRpcMethod("fast_generate", {
          prompt: "Analyze data",
          model: "gemini-4-neon",
          temporary: false,
          conversationId: "multi_7788",
          responseId: "r_turn1",
          choiceId: "rc_turn1",
          files: [{ name: "data.csv", mimeType: "text/csv", bytes: 7, base64: "YSxiCjEsMg==" }],
        }),
        handleRpcMethod("fast_generate", { prompt: "Second parallel", model: "gemini-4-hydrogen", temporary: true }),
      ]);`,
    context,
  )) as Array<Record<string, unknown>>;

  expect(appFetches).toBe(1); // Single-flight SNlM0e coalescing!
  expect(r1.conversationId).toBe("multi_7788");
  expect(r1.responseId).toBe("r_turn2_99");
  expect(r1.choiceId).toBe("rc_turn2_01");
  expect(seenStreams.some((b) => decodeURIComponent(b).includes("/contrib_service/ttl_1d/mock_file_token_xyz"))).toBe(true);
  expect(seenStreams.some((b) => decodeURIComponent(b).includes("c_multi_7788"))).toBe(true);

  // Per-slot isolated background tabs do not overwrite or sweep each other
  const [slotA, slotB] = (await vm.runInContext(
    `Promise.all([
      handleRpcMethod("ensure_ready", { tabSlot: "job_dr_1" }),
      handleRpcMethod("ensure_ready", { tabSlot: "job_dr_2" }),
    ]);`,
    context,
  )) as Array<{ tabId: number }>;
  expect(slotA.tabId).not.toBe(slotB.tabId);
  expect(createdTabs.every((t) => t.active === false)).toBe(true);
  expect(removedTabIds).toEqual([]);

  // close_managed_tab({ allSlots: true }) cleans up all isolated slot tabs on shutdown
  const closeAll = (await vm.runInContext(
    `handleRpcMethod("close_managed_tab", { allSlots: true });`,
    context,
  )) as { closedCount: number };
  expect(closeAll.closedCount).toBeGreaterThanOrEqual(2);
  expect(removedTabIds).toEqual(expect.arrayContaining([slotA.tabId, slotB.tabId]));
});

it("keeps managed tab accounts isolated and uses the default session account for fast RPCs", async () => {
  const noListener = { addListener: () => {} };
  const updates = new Set<TabUpdateListener>();
  const tabs = new Map<number, { id: number; url: string; status: string }>();
  let nextId = 0;
  const getTab = async (id: number) => {
    const tab = tabs.get(id);
    if (!tab) throw new Error(`No tab with id ${id}`);
    return tab;
  };
  const context = vm.createContext({
    URL, setTimeout, clearTimeout,
    chrome: {
      runtime: { onInstalled: noListener, onStartup: noListener, onMessage: noListener },
      alarms: { create() {}, onAlarm: noListener },
      storage: {
        local: { get: async () => ({ enabled: false, authUser: "1" }), set: async () => {} },
        session: { get: async () => ({}), set: async () => {} },
      },
      tabs: {
        onRemoved: noListener,
        onUpdated: {
          addListener: (fn: TabUpdateListener) => updates.add(fn),
          removeListener: (fn: TabUpdateListener) => updates.delete(fn),
        },
        create: async ({ url }: { url: string }) => {
          const tab = { id: ++nextId, url, status: "complete" };
          tabs.set(tab.id, tab);
          return tab;
        },
        get: getTab,
        update: async (id: number, { url }: { url: string }) => {
          const tab = await getTab(id);
          tab.url = url;
          for (const notify of updates) notify(id, { status: "complete" });
          return tab;
        },
        remove: async (id: number) => tabs.delete(id),
        query: async () => [...tabs.values()],
        sendMessage: async (id: number, { appUrl }: { appUrl?: string }) => ({ url: (await getTab(id)).url, appUrl }),
      },
      scripting: { executeScript: async () => [{ documentId: "doc" }] },
      action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    },
  });
  vm.runInContext(await readWorkerSource(), context);
  const run = (code: string) => vm.runInContext(code, context);
  await run(`handleRpcMethod("ensure_ready", { authUser: "2" })`);
  await run(`handleRpcMethod("ensure_ready", { tabSlot: "alpha", authUser: "3" })`);
  await run(`handleRpcMethod("open_conversation", { tabSlot: "beta", authUser: "4", id: "saved", url: "https://gemini.google.com/u/4/app/saved" })`);

  expect(await run(`resolveEffectiveAuthSlot()`)).toBe(1);
  expect(await run(`resolveEffectiveAuthSlot({ authUser: "0" })`)).toBe(0);
  expect((await run(`handleRpcMethod("start_new_chat", {})`)).appUrl).toBe("https://gemini.google.com/u/2/app");
  expect((await run(`handleRpcMethod("submit_prompt", { tabSlot: "alpha" })`)).url).toContain("/u/3/app");
  expect((await run(`handleRpcMethod("extract_raw_turn", { tabSlot: "beta" })`)).url).toContain("/u/4/app/saved");
  expect(await run(`handleRpcMethod("start_new_chat", { tabSlot: "alpha", authUser: "5" })`)).toEqual({
    url: "https://gemini.google.com/u/5/app", appUrl: "https://gemini.google.com/u/5/app",
  });
  expect((await run(`handleRpcMethod("start_new_chat", { tabSlot: "alpha" })`)).appUrl).toBe("https://gemini.google.com/u/5/app");
  expect((await run(`handleRpcMethod("select_model", { tabSlot: "beta", authUser: "6" })`)).url).toContain("/u/6/app");
  expect((await run(`handleRpcMethod("upload_files", { tabSlot: "beta", authUser: "4" })`)).url).toContain("/u/4/app");
  await run(`handleRpcMethod("close_managed_tab", { tabSlot: "alpha" })`);
  expect((await run(`handleRpcMethod("ensure_ready", { tabSlot: "alpha" })`)).url).toContain("/u/1/app");
  expect(await run(`resolveEffectiveAuthSlot()`)).toBe(1);
});

it("aborts in-flight fast_generate fetch via cancel_fast_generate and hydrates persisted slotManagedTabs", async () => {
  const source = await readWorkerSource();
  const noListener = { addListener: () => {} };
  const sessionStore: Record<string, unknown> = { slotManagedTabs: { job_persisted: 777 } };
  let aborted = false;

  const fetchMock = vi.fn(async (url: string, init?: { signal?: AbortSignal }) => {
    if (url.endsWith("/app")) {
      return {
        ok: true,
        status: 200,
        type: "basic",
        text: async () => `<html><script>{"SNlM0e":"cancel_xsrf_123456","cfb2h":"boq_gemini-web-uiserver_20261201.02_p0"}</script></html>`,
      };
    }
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        aborted = true;
        const err = new Error("The operation was aborted");
        err.name = "AbortError";
        reject(err);
      });
    });
  });

  const context = vm.createContext({
    URL,
    URLSearchParams,
    AbortController,
    TextDecoder,
    crypto: { randomUUID: () => "33333333-4444-5555-6666-777777777777" },
    setTimeout,
    clearTimeout,
    fetch: fetchMock,
    chrome: {
      runtime: { onInstalled: noListener, onStartup: noListener, onMessage: noListener },
      alarms: { create() {}, onAlarm: noListener },
      storage: {
        local: {
          get: async () => ({
            token: "placeholder".repeat(4),
            enabled: false,
            subscriptionTierBySlot: { "0": "PRO" },
          }),
          set: async () => {},
        },
        session: {
          get: async () => ({ ...sessionStore }),
          set: async (obj: Record<string, unknown>) => Object.assign(sessionStore, obj),
        },
      },
      windows: { getAll: async () => [{ id: 1, focused: true, type: "normal" }], get: async () => ({ id: 1, type: "normal" }) },
      tabs: {
        onRemoved: noListener,
        onUpdated: noListener,
        get: async (id: number) =>
          id === 777 ? { id: 777, url: "https://gemini.google.com/app/dr1", active: false, status: "complete" } : null,
        query: async () => [],
      },
      scripting: { executeScript: async () => [{ documentId: "doc777" }] },
      action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    },
  });

  vm.runInContext(source, context);

  // Hydrate persisted slot after simulated SW restart without creating a duplicate tab
  const restored = (await vm.runInContext(
    `handleRpcMethod("ensure_ready", { tabSlot: "job_persisted" });`,
    context,
  )) as { tabId: number };
  expect(restored.tabId).toBe(777);

  // Start fast_generate and cancel it end-to-end via cancel_fast_generate
  const fastPromise = vm.runInContext(
    `handleRpcMethod("fast_generate", { jobId: "fast_cancel_1", prompt: "Long task", model: "gemini-4-hydrogen" });`,
    context,
  ) as Promise<unknown>;
  await new Promise((r) => setTimeout(r, 25));
  const cancelRes = (await vm.runInContext(
    `handleRpcMethod("cancel_fast_generate", { jobId: "fast_cancel_1" });`,
    context,
  )) as { cancelled: boolean };
  expect(cancelRes.cancelled).toBe(true);
  await expect(fastPromise).rejects.toThrow(/FAST_CANCELLED:/);
  expect(aborted).toBe(true);
});

it.each(["remote", "explicit"])("aborts and cleans up a deferred fast job on %s socket close", async (closeMode) => {
  const noListener = { addListener: () => {} };
  let sawCid!: () => void;
  const cidSeen = new Promise<void>((resolve) => { sawCid = resolve; });
  const sockets: MockSocket[] = [];
  class MockSocket {
    static OPEN = 1;
    readyState = MockSocket.OPEN;
    listeners = new Map<string, (event: object) => unknown>();
    send = vi.fn((body: string) => {
      if (JSON.parse(body).progress?.cid === "abandoned") sawCid();
    });
    constructor() { sockets.push(this); }
    addEventListener(type: string, listener: (event: object) => unknown) {
      this.listeners.set(type, listener);
    }
    close() { this.readyState = 3; }
  }

  let streamSignal: AbortSignal | undefined;
  let failStream!: (error: unknown) => void;
  const deleteCalls: Array<{ url: string; body: string }> = [];
  const fetchMock = async (url: string, init?: { signal?: AbortSignal; body?: string }) => {
    if (url.endsWith("/app")) {
      return new Response('{"SNlM0e":"close_xsrf_123456","cfb2h":"boq_gemini-web-uiserver_20261201.02_p0"}');
    }
    if (url.includes("StreamGenerate")) {
      streamSignal = init?.signal;
      const frame = [null, ["c_abandoned", "r_first"], null, null, [["rc_first", ["Draft"]]]];
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          failStream = (error) => controller.error(error);
          controller.enqueue(new TextEncoder().encode(`${JSON.stringify([["wrb.fr", null, JSON.stringify(frame)]])}\n`));
          streamSignal?.addEventListener("abort", () => failStream(streamSignal?.reason), { once: true });
        },
      }));
    }
    if (url.includes("rpcids=GzXR5e")) {
      deleteCalls.push({ url, body: decodeURIComponent(init?.body ?? "") });
      return new Response(`)]}'\n100\n${JSON.stringify([["wrb.fr", "GzXR5e", null, null, null, [], "generic"]])}\n`);
    }
    return new Response(null, { status: 404 });
  };
  let configuredAuthUser = "4";
  const context = vm.createContext({
    URL, URLSearchParams, AbortController, TextDecoder, crypto, setTimeout, clearTimeout,
    WebSocket: MockSocket, fetch: fetchMock,
    chrome: {
      runtime: { onInstalled: noListener, onStartup: noListener, onMessage: noListener },
      alarms: { create() {}, onAlarm: noListener },
      storage: {
        local: { get: async () => ({ token: "placeholder".repeat(4), enabled: true, authUser: configuredAuthUser }) },
      },
      tabs: { onRemoved: noListener, onUpdated: noListener },
      action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    },
  });
  vm.runInContext(await readWorkerSource(), context);
  await vm.runInContext(`connectBridge()`, context);
  vm.runInContext(`socketAuthenticated = true; sessionAuthUser = "4"; scheduleReconnect = () => {};`, context);

  const ws = sockets[0];
  const rpc = ws.listeners.get("message")!({ data: JSON.stringify({
    type: "rpc", id: "rpc-1", method: "fast_generate",
    params: { prompt: "Run a disposable job", model: "Hydrogen", deferTemporaryDelete: true,
      ...(closeMode === "remote" ? { jobId: "fast-job" } : {}) },
  }) });
  await cidSeen;
  configuredAuthUser = "3";
  vm.runInContext(`sessionAuthUser = "3";`, context);
  if (closeMode === "remote") {
    ws.close();
    ws.listeners.get("close")!({ code: 1006 });
  } else {
    vm.runInContext(`closeSocket()`, context);
  }
  const aborted = streamSignal?.aborted;
  if (!aborted) failStream(new Error("Fixture released the live stream"));
  await rpc;

  expect(aborted).toBe(true);
  expect(vm.runInContext(`inFlightRpcCount`, context)).toBe(0);
  await vi.waitFor(() => expect(deleteCalls).toEqual([{
    url: expect.stringContaining("/u/4/_/BardChatUi/data/batchexecute"),
    body: expect.stringContaining("c_abandoned"),
  }]));
});

it("extracts Field 43 citations, Field 7 generated images, detects model downgrade, mounts gemId, and runs batchexecute RPCs zero-tab", async () => {
  const source = await readWorkerSource();
  const noListener = { addListener: () => {} };
  const tabsCreate = vi.fn();
  let streamBodySeen = "";

  const fetchMock = vi.fn(async (url: string, init?: { body?: string }) => {
    if (url.endsWith("/app")) {
      return {
        ok: true,
        status: 200,
        type: "basic",
        text: async () => `<html><script>{"SNlM0e":"v240_xsrf_123456","cfb2h":"boq_gemini-web-uiserver_20261202.01_p0"}</script></html>`,
      };
    }
    if (url.includes("lh3.googleusercontent.com/gg-dl/mock-img")) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => "image/png" },
        arrayBuffer: async () => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1]).buffer,
      };
    }
    if (url.includes("StreamGenerate")) {
      streamBodySeen = decodeURIComponent(String(init?.body || ""));
      // Sparse JSPB rich block at candidate[12]: field 7 ("8") = generated images, field 43 ("44") = citations
      const richBlock = [
        {
          "8": [[[[null, null, null, [null, null, "A sunset mountain", "https://lh3.googleusercontent.com/gg-dl/mock-img"]], ["img_id_1"]]]],
          "44": [
            [[" [cite: 1, 2]"], [
              [null, null, null, [[null, "https://www.example.com/doc1", "Example Doc 1"]]],
              [null, null, null, [[null, "https://docs.python.org/3/", "Python Docs"]]],
            ]],
          ],
        },
      ];
      const candidate: unknown[] = new Array(13).fill(null);
      candidate[0] = "rc_rich_1";
      candidate[1] = ["Grounded reply ![img](http://googleusercontent.com/image_generation_content/0)"];
      candidate[12] = richBlock;
      const inner = [
        null,
        ["c_rich_1", "r_rich_1"],
        null,
        null,
        [candidate],
        "56fdd199312815e2",
        null,
        null,
        "4 Hydrogen", // Requested Carbon -> silently downgraded to Hydrogen!
      ];
      return {
        ok: true,
        status: 200,
        type: "basic",
        text: async () => `)]}'\n100\n${JSON.stringify([["wrb.fr", null, JSON.stringify(inner)]])}\n`,
      };
    }
    if (url.includes("rpcids=otAQ7b")) {
      const body: unknown[] = new Array(16).fill(null);
      body[15] = [
        ["95a4c0abcba24364", "Carbon", "Code & complex", null, null, null, null, null, null, null, null, "4 Carbon"],
        ["e6fa609c3fa255c0", "Neon", "Deeper analysis", null, null, null, null, null, null, null, null, "4 Neon"],
      ];
      return {
        ok: true,
        status: 200,
        type: "basic",
        text: async () => `)]}'\n100\n${JSON.stringify([["wrb.fr", "otAQ7b", JSON.stringify(body), null, null, null, "generic"]])}\n`,
      };
    }
    if (url.includes("rpcids=CNgdBe")) {
      const sysBody = [null, null, [["gem_sys_1", ["Coding Partner", "Helps with code"], ["Be concise"]]]];
      const custBody = [null, null, [["gem_cust_1", ["Security Auditor", "Finds bugs"], ["Audit strictly"]]]];
      return {
        ok: true,
        status: 200,
        type: "basic",
        text: async () =>
          `)]}'\n100\n${JSON.stringify([
            ["wrb.fr", "CNgdBe", JSON.stringify(sysBody), null, null, null, "system"],
            ["wrb.fr", "CNgdBe", JSON.stringify(custBody), null, null, null, "custom"],
          ])}\n`,
      };
    }
    if (url.includes("rpcids=MaZiqc")) {
      const recentBody = [null, null, [["c_conv_alpha", "Alpha Architecture"], ["c_conv_beta", "Beta Plan"]]];
      return {
        ok: true,
        status: 200,
        type: "basic",
        text: async () =>
          `)]}'\n100\n${JSON.stringify([["wrb.fr", "MaZiqc", JSON.stringify(recentBody), null, null, null, "recent"]])}\n`,
      };
    }
    return { ok: true, status: 200, type: "basic", text: async () => ")]}'\n[]" };
  });

  const context = vm.createContext({
    URL,
    URLSearchParams,
    AbortController,
    TextDecoder,
    Uint8Array,
    btoa,
    crypto: { randomUUID: () => "44444444-5555-6666-7777-888888888888" },
    setTimeout,
    clearTimeout,
    fetch: fetchMock,
    chrome: {
      runtime: { onInstalled: noListener, onStartup: noListener, onMessage: noListener },
      alarms: { create() {}, onAlarm: noListener },
      storage: {
        local: { get: async () => ({ token: "placeholder".repeat(4), enabled: false }), set: async () => {} },
        session: { get: async () => ({}), set: async () => {} },
      },
      tabs: { onRemoved: noListener, onUpdated: noListener, create: tabsCreate },
      action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    },
  });

  vm.runInContext(source, context);

  const fastRes = (await vm.runInContext(
    `handleRpcMethod("fast_generate", { prompt: "Test @YouTube", model: "gemini-4-carbon", gemId: "gem_cust_1", fetchImages: true, temporary: true });`,
    context,
  )) as Record<string, unknown>;

  expect(tabsCreate).not.toHaveBeenCalled();
  expect(streamBodySeen).toContain("gem_cust_1");
  expect(fastRes.text).toBe("Grounded reply");
  expect(fastRes.modelDowngraded).toBe(true);
  expect(fastRes.reportedModel).toBe("4 Hydrogen");
  expect(fastRes.sources).toEqual([
    { title: "Example Doc 1", url: "https://www.example.com/doc1", domain: "example.com" },
    { title: "Python Docs", url: "https://docs.python.org/3/", domain: "docs.python.org" },
  ]);
  expect((fastRes.images as Array<{ base64?: string; mimeType?: string }>)[0].mimeType).toBe("image/png");
  expect((fastRes.images as Array<{ base64?: string }>)[0].base64).toBeTruthy();

  const modelsRes = (await vm.runInContext(`handleRpcMethod("fast_list_models", {});`, context)) as {
    models: Array<{ label: string }>;
  };
  expect(modelsRes.models.map((m) => m.label)).toEqual(["4 Carbon", "4 Neon"]);

  const gemsRes = (await vm.runInContext(`handleRpcMethod("fast_list_gems", {});`, context)) as {
    gems: Array<{ id: string; predefined: boolean }>;
  };
  expect(gemsRes.gems).toEqual([
    expect.objectContaining({ id: "gem_sys_1", predefined: true }),
    expect.objectContaining({ id: "gem_cust_1", predefined: false }),
  ]);

  const convRes = (await vm.runInContext(
    `handleRpcMethod("fast_list_conversations", { limit: 10, query: "beta" });`,
    context,
  )) as Array<{ id: string; title: string }>;
  expect(convRes).toEqual([expect.objectContaining({ id: "conv_beta", title: "Beta Plan" })]);
});

it("handles fast_delete_conversations normalization, XSRF retry, wrb.fr null success, and stream-abort CID cleanup", async () => {
  const source = await readWorkerSource();
  const noListener = { addListener: () => {} };
  const calls: Array<{ url: string; body: string }> = [];
  let deleteAttempt = 0;

  const fetchMock = vi.fn(async (url: string, init?: { body?: string }) => {
    const body = typeof init?.body === "string" ? init.body : "";
    calls.push({ url, body });
    if (url.endsWith("/app")) {
      return {
        ok: true,
        status: 200,
        type: "basic",
        text: async () => `{"SNlM0e":"xsrf_tok_${deleteAttempt}","cfb2h":"boq_gemini-web-uiserver_20261118.04_p0"}`,
      };
    }
    if (url.includes("rpcids=GzXR5e")) {
      deleteAttempt += 1;
      if (deleteAttempt === 1) {
        return { ok: false, status: 400, type: "basic", text: async () => "bad xsrf" };
      }
      const decoded = decodeURIComponent(body);
      const rows = decoded.includes("c_convB")
        ? [["er", "GzXR5e", null, null, null, [5, "not_found"], "generic"]]
        : [["wrb.fr", "GzXR5e", null, null, null, [], "generic"]];
      return {
        ok: true,
        status: 200,
        type: "basic",
        text: async () => `)]}'\n100\n${JSON.stringify(rows)}\n`,
      };
    }
    if (url.includes("StreamGenerate")) {
      // Simulate stream that emits CID frame and then fails mid-stream
      let chunkSent = false;
      const frame = `)]}'\n99\n${JSON.stringify([["wrb.fr", null, JSON.stringify([null, ["c_aborted123", "r_1"], null, null, [["rc_1", ["partial"]]]])]])}\n`;
      return {
        ok: true,
        status: 200,
        type: "basic",
        body: {
          getReader: () => ({
            read: async () => {
              if (!chunkSent) {
                chunkSent = true;
                return { done: false, value: new TextEncoder().encode(frame) };
              }
              const abortErr = new Error("The operation was aborted.");
              abortErr.name = "AbortError";
              throw abortErr;
            },
            cancel: async () => {},
          }),
        },
      };
    }
    return { ok: false, status: 404, type: "basic", text: async () => "" };
  });

  const context = vm.createContext({
    URL,
    URLSearchParams,
    AbortController,
    TextDecoder,
    TextEncoder,
    crypto: { randomUUID: () => "22222222-3333-4444-5555-666666666666" },
    setTimeout,
    clearTimeout,
    fetch: fetchMock,
    chrome: {
      runtime: { onInstalled: noListener, onStartup: noListener, onMessage: noListener },
      alarms: { create() {}, onAlarm: noListener },
      storage: {
        local: { get: async () => ({ token: "placeholder".repeat(4), enabled: false }), set: async () => {} },
        session: { get: async () => ({}), set: async () => {} },
      },
      tabs: { onRemoved: noListener, onUpdated: noListener, create: vi.fn() },
      action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    },
  });

  // 1. Batch delete normalizes c_ prefix, deduplicates, retries HTTP 400 XSRF, treats null wrb.fr & not_found as deleted (and flags notFound separately)
  const delRes = (await vm.runInContext(
    source + `\nhandleRpcMethod("fast_delete_conversations", { conversationIds: ["c_convA", "convA", "convB"], authUser: "1" });`,
    context,
  )) as { deleted: string[]; failed: Array<{ id: string; error: string }>; notFound?: string[] };
  expect(delRes.failed).toEqual([]);
  expect([...delRes.deleted].sort()).toEqual(["convA", "convB"]);
  expect(delRes.notFound).toEqual(["convB"]);
  const delReq = calls.filter((c) => c.url.includes("rpcids=GzXR5e"));
  expect(delReq.length).toBe(3);
  expect(delReq.every((r) => r.url.includes("/u/1/_/BardChatUi/data/batchexecute"))).toBe(true);
  expect(delReq.some((r) => decodeURIComponent(r.body).includes("c_convA"))).toBe(true);
  expect(delReq.some((r) => decodeURIComponent(r.body).includes("c_convB"))).toBe(true);

  // 2. Stream timeout/abort after partial text preserves partial content while still cleaning up temporary CID
  const partialRes = (await vm.runInContext(
    `handleRpcMethod("fast_generate", { prompt: "abort test", temporary: true, timeoutMs: 10000 });`,
    context,
  )) as { text: string; partial?: boolean; partialTimeoutReason?: string };
  expect(partialRes.text).toBe("partial");
  expect(partialRes.partial).toBe(true);
  expect(partialRes.partialTimeoutReason).toMatch(/FAST_TIMEOUT:/);
  expect(calls.some((c) => c.url.includes("rpcids=GzXR5e") && decodeURIComponent(c.body).includes("c_aborted123"))).toBe(true);
});

it("fast_list_conversations uses unpartitioned recent filter (field 10) and paginates cursors without corrupting pinned flags", async () => {
  const source = await readWorkerSource();
  const noListener = { addListener: () => {} };
  const maZiqcPayloads: string[] = [];

  const fetchMock = vi.fn(async (url: string, init?: { body?: string }) => {
    const body = typeof init?.body === "string" ? init.body : "";
    if (url.endsWith("/app")) {
      return {
        ok: true,
        status: 200,
        type: "basic",
        text: async () => `{"SNlM0e":"xsrf_list_tok","cfb2h":"boq_gemini-web-uiserver_20261202.12_p0"}`,
      };
    }
    if (url.includes("rpcids=MaZiqc")) {
      const decoded = decodeURIComponent(body);
      maZiqcPayloads.push(decoded);
      if (decoded.includes("cursor_p2")) {
        const page2 = [null, null, [["c_recent_3", "Recent Page 2"]]];
        return {
          ok: true,
          status: 200,
          type: "basic",
          text: async () =>
            `)]}'\n100\n${JSON.stringify([["wrb.fr", "MaZiqc", JSON.stringify(page2), null, null, null, "recent"]])}\n`,
        };
      }
      const pinnedBody = [null, null, [["c_pin_1", "Pinned Chat"]]];
      const recentPage1 = [null, "cursor_p2", [["c_recent_1", "Recent Unpartitioned 1"], ["c_recent_2", "Recent Unpartitioned 2"]]];
      return {
        ok: true,
        status: 200,
        type: "basic",
        text: async () =>
          `)]}'\n100\n${JSON.stringify([
            ["wrb.fr", "MaZiqc", JSON.stringify(pinnedBody), null, null, null, "pinned"],
            ["wrb.fr", "MaZiqc", JSON.stringify(recentPage1), null, null, null, "recent"],
          ])}\n`,
      };
    }
    return { ok: false, status: 404, type: "basic", text: async () => "" };
  });

  const context = vm.createContext({
    URL,
    URLSearchParams,
    AbortController,
    TextDecoder,
    TextEncoder,
    crypto: { randomUUID: () => "33333333-4444-5555-6666-777777777777" },
    setTimeout,
    clearTimeout,
    fetch: fetchMock,
    chrome: {
      runtime: { onInstalled: noListener, onStartup: noListener, onMessage: noListener },
      alarms: { create() {}, onAlarm: noListener },
      storage: {
        local: { get: async () => ({ token: "placeholder".repeat(4), enabled: false }), set: async () => {} },
        session: { get: async () => ({}), set: async () => {} },
      },
      tabs: { onRemoved: noListener, onUpdated: noListener, create: vi.fn() },
      action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    },
  });

  vm.runInContext(source, context);
  const res = (await vm.runInContext(
    `handleRpcMethod("fast_list_conversations", { limit: 100 });`,
    context,
  )) as Array<{ id: string; title: string; pinned: boolean }>;

  expect(res).toEqual([
    expect.objectContaining({ id: "pin_1", title: "Pinned Chat", pinned: true }),
    expect.objectContaining({ id: "recent_1", title: "Recent Unpartitioned 1", pinned: false }),
    expect.objectContaining({ id: "recent_2", title: "Recent Unpartitioned 2", pinned: false }),
    expect.objectContaining({ id: "recent_3", title: "Recent Page 2", pinned: false }),
  ]);
  expect(maZiqcPayloads.length).toBe(2);
  expect(maZiqcPayloads[0]).toContain("[1,null,1]");
  expect(maZiqcPayloads[0]).toContain("[0,null,1,null,null,null,null,null,null,1]");
  expect(maZiqcPayloads[1]).toContain("cursor_p2");
});

it.each(["complete", "timeout", "partial"])("runs zero-tab Deep Research through plan confirmation and handles %s polling", async (outcome) => {
  const source = await readWorkerSource();
  const noListener = { addListener: () => {} };
  const tabsCreate = vi.fn();
  const streamPayloads: Array<unknown[]> = [];
  let streamCall = 0;
  let artifactReads = 0;
  let now = Date.now();

  const fetchMock = vi.fn(async (url: string, init?: { body?: string }) => {
    const body = typeof init?.body === "string" ? init.body : "";
    if (url.endsWith("/app")) {
      return {
        ok: true,
        status: 200,
        type: "basic",
        text: async () => `{"SNlM0e":"xsrf_dr_tok","cfb2h":"boq_gemini-web-uiserver_20261203.04_p0"}`,
      };
    }
    if (url.includes("StreamGenerate")) {
      streamCall += 1;
      const freq = new URLSearchParams(body).get("f.req") || "[]";
      const outer = JSON.parse(freq);
      const inner = JSON.parse(outer[1]);
      streamPayloads.push(inner);

      if (streamCall === 1) {
        // Turn 1: Research plan proposal in richBlock field 56 (AHd)
        const richBlock = [
          null,
          {
            "56": [
              "QUIC vs TCP Fast Open",
              [
                [1, "Protocol Basics", "Compare handshake round trips"],
                [2, "Security", "Analyze 0-RTT replay tradeoffs"],
              ],
              "Ready in a few mins",
              ["Start research", [null, null, null, "Start research"]],
            ],
          },
        ];
        const cand = ["rc_plan_1", ["Here is my plan.\nhttp://googleusercontent.com/deep_research_confirmation_content/0"]];
        cand[12] = richBlock as unknown as string;
        const frame = [null, ["c_dr_zero_1", "r_plan_1"], null, null, [cand]];
        return {
          ok: true,
          status: 200,
          type: "basic",
          text: async () => `)]}'\n100\n${JSON.stringify([["wrb.fr", null, JSON.stringify(frame)]])}\n`,
        };
      }

      // Turn 2: Async cloud Deep Research placeholder + artifactId
      const art = new Array(18).fill(null);
      art[0] = "im_dr_art_1";
      art[2] = "QUIC vs TCP Fast Open";
      art[10] = 3;
      art[17] = ["", [], null, []];
      const cand2: unknown[] = [
        "rc_exec_2",
        ["Great, I'm on it. You can leave this chat in the meantime.\nhttp://googleusercontent.com/immersive_entry_chip/0"],
      ];
      cand2[30] = [art];
      const frame2 = [null, ["c_dr_zero_1", "r_exec_2"], null, null, [cand2]];
      return {
        ok: true,
        status: 200,
        type: "basic",
        text: async () => `)]}'\n100\n${JSON.stringify([["wrb.fr", null, JSON.stringify(frame2)]])}\n`,
      };
    }
    if (url.includes("rpcids=vCj0tc")) {
      artifactReads += 1;
      const fullReport = "# QUIC vs TCP Fast Open\n\n" + "Detailed security and latency analysis of 0-RTT handshakes. ".repeat(8);
      const report = artifactReads === 1 || outcome === "timeout"
        ? ""
        : outcome === "partial" ? fullReport + "More findings. ".repeat(artifactReads) : fullReport;
      const artBody = new Array(18).fill(null);
      artBody[0] = "im_dr_art_1";
      artBody[2] = "QUIC vs TCP Fast Open";
      artBody[10] = 3;
      artBody[17] = [report, [["https://datatracker.ietf.org/doc/html/rfc9000", "RFC 9000 QUIC"]], "en", []];
      return {
        ok: true,
        status: 200,
        type: "basic",
        text: async () =>
          `)]}'\n100\n${JSON.stringify([["wrb.fr", "vCj0tc", JSON.stringify(artBody), null, null, null, "generic"]])}\n`,
      };
    }
    return { ok: false, status: 404, type: "basic", text: async () => "" };
  });

  const context = vm.createContext({
    URL,
    URLSearchParams,
    AbortController,
    Date: class extends Date { static now() { return now; } },
    TextDecoder,
    TextEncoder,
    crypto: { randomUUID: () => "44444444-5555-6666-7777-888888888888" },
    setTimeout: (callback: () => void, delay: number) => {
      if (delay !== 4_000 && delay !== 2_000) return setTimeout(callback, delay);
      return setTimeout(() => { now += delay; callback(); }, 0);
    },
    clearTimeout,
    fetch: fetchMock,
    chrome: {
      runtime: { onInstalled: noListener, onStartup: noListener, onMessage: noListener },
      alarms: { create() {}, onAlarm: noListener },
      storage: {
        local: { get: async () => ({ token: "placeholder".repeat(4), enabled: false }), set: async () => {} },
        session: { get: async () => ({}), set: async () => {} },
      },
      tabs: { onRemoved: noListener, onUpdated: noListener, create: tabsCreate },
      action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    },
  });

  vm.runInContext(source, context);
  const task = vm.runInContext(
    `handleRpcMethod("fast_generate", { prompt: "Compare QUIC vs TFO", feature: "deep_research", temporary: false, deferTemporaryDelete: true, timeoutMs: 10000 });`,
    context,
  ) as Promise<{ text: string; sources?: Array<{ url: string }>; remoteConversationId: string; partial?: boolean; partialTimeoutReason?: string }>;
  if (outcome === "timeout") {
    await expect(task).rejects.toThrow(/FAST_TIMEOUT: Deep Research did not finish within 10000ms/);
    expect(tabsCreate).not.toHaveBeenCalled();
    return;
  }
  const res = await task;

  expect(tabsCreate).not.toHaveBeenCalled();
  expect(streamPayloads).toHaveLength(2);
  expect(streamPayloads[0][49]).toBe(1); // FEATURE_MODE_DEEP_RESEARCH
  expect(streamPayloads[0][45]).toBeNull(); // never temporary for Deep Research
  expect(streamPayloads[0][83]).toBeNull(); // no Remy-only flag on Deep Research
  expect((streamPayloads[1][0] as unknown[])[0]).toBe("Start research");
  expect((streamPayloads[1][2] as unknown[]).slice(0, 3)).toEqual(["c_dr_zero_1", "r_plan_1", "rc_plan_1"]);
  expect(res.remoteConversationId).toBe("dr_zero_1");
  expect(res.text).toContain("# QUIC vs TCP Fast Open");
  expect(res.sources?.some((s) => s.url === "https://datatracker.ietf.org/doc/html/rfc9000")).toBe(true);
  if (outcome === "partial") {
    expect(res.partial).toBe(true);
    expect(res.partialTimeoutReason).toMatch(/FAST_TIMEOUT: Deep Research/);
  } else {
    expect(res.partial).toBeUndefined();
  }
});

it("detaches confirmed Deep Research to zero-tab cloud polling (closes tab immediately and completes via hNvQHb)", async () => {
  const fullReport =
    "# Final Cloud Deep Research Report\n\n" +
    "Detailed multi-section findings comparing QUIC 0-RTT and TCP Fast Open across modern CDN deployments. ".repeat(10);
  const closeManagedTab = vi.fn(async () => {});
  const deleteConversations = vi.fn(async (ids: string[]) => ({ deleted: ids, failed: [] }));
  let planConfirmed = false;
  let fastConvCalls = 0;

  const fastGetConversation = vi.fn(async () => {
    fastConvCalls += 1;
    if (fastConvCalls === 1) {
      return {
        conversationId: "dr_cloud_1",
        url: "https://gemini.google.com/app/dr_cloud_1",
        title: "QUIC vs TFO",
        inProgress: false,
        convStatusState: 0,
        turns: [
          { index: 0, userText: "Deep topic", assistantMarkdown: "Here's my plan.", assistantPlainText: "Here's my plan.", sources: [] },
          {
            index: 1,
            userText: "Start research",
            assistantMarkdown: "Great, I'm on it. This can take up to an hour, and I'll let you know when the research is finished. You can leave this chat in the meantime.",
            assistantPlainText: "Great, I'm on it.",
            sources: [],
          },
        ],
      };
    }
    return {
      conversationId: "dr_cloud_1",
      url: "https://gemini.google.com/app/dr_cloud_1",
      title: "QUIC vs TFO",
      inProgress: false,
      convStatusState: 0,
      turns: [
        { index: 0, userText: "Deep topic", assistantMarkdown: "Here's my plan.", assistantPlainText: "Here's my plan.", sources: [] },
        {
          index: 1,
          userText: "Start research",
          assistantMarkdown: fullReport,
          assistantPlainText: fullReport,
          sources: [{ title: "RFC 9000", url: "https://datatracker.ietf.org/doc/html/rfc9000", domain: "datatracker.ietf.org" }],
        },
      ],
    };
  });

  const driver = {
    connectionMode: "extension" as const,
    config: { appUrl: "https://gemini.google.com/app", quiescenceMs: 30 },
    ensureReady: vi.fn(async () => ({
      status: "ready",
      url: "https://gemini.google.com/app",
      conversationId: null,
      title: null,
      currentModel: "Carbon",
      connectionMode: "extension",
    })),
    inspectSession: vi.fn(async () => ({
      status: "ready",
      url: "https://gemini.google.com/app/dr_cloud_1",
      conversationId: "dr_cloud_1",
      title: "QUIC vs TFO",
      currentModel: "Carbon",
      connectionMode: "extension",
    })),
    startNewChat: vi.fn(async () => ({ temporaryActive: false })),
    setFeature: vi.fn(async () => ({ feature: "deep_research", activated: true })),
    submitPrompt: vi.fn(async () => ({ prevUserCount: 0, prevResponseCount: 0, prevLastResponseHtmlLength: 0 })),
    confirmResearchPlan: vi.fn(async () => {
      planConfirmed = true;
      return { confirmed: true };
    }),
    pollTurnState: vi.fn(async () => ({
      session: {
        status: planConfirmed ? "ready" : "awaiting_research_plan",
        url: "https://gemini.google.com/app/dr_cloud_1",
        conversationId: "dr_cloud_1",
        title: "QUIC vs TFO",
        currentModel: "Carbon",
        connectionMode: "extension",
      },
      probe: {
        userCount: planConfirmed ? 2 : 1,
        responseCount: planConfirmed ? 2 : 1,
        lastHtmlLength: 140,
        lastHtmlHash: planConfirmed ? "hash_turn2" : "hash_turn1",
        lastHtmlNonEmpty: true,
        stopVisible: false,
        busyVisible: false,
        actionBarVisible: true,
        researchPlanVisible: !planConfirmed,
        quotaLimited: false,
        bannerText: null,
        quietElapsedMs: 200,
      },
    })),
    extractRawTurn: vi.fn(async () => ({
      cleanedHtml: planConfirmed
        ? "<p>Great, I'm on it. You can leave this chat in the meantime.</p>"
        : "<h2>Plan</h2><p>1. Step A</p>",
      plainText: planConfirmed
        ? "Great, I'm on it. You can leave this chat in the meantime."
        : "Plan Step A",
      thoughts: "",
      codeBlocks: [],
      sources: [],
      images: [],
    })),
    fastGetConversation,
    closeManagedTab,
    deleteConversations,
  } as unknown as GeminiDriver;

  const manager = new JobManager(driver, new SessionStore(path.join(os.tmpdir(), "gemini-mcp-test-unused-dr-cloud-detach.json")));
  const paused = await manager.submitAsk({
    prompt: "Deep topic",
    feature: "deep_research",
    researchPlanAction: "pause",
    includeSources: true,
    wait: true,
    timeoutMs: 10_000,
  });

  expect(paused.ok).toBe(true);
  expect(paused.job?.status).toBe("awaiting_research_plan");
  expect(deleteConversations).not.toHaveBeenCalled();

  const confirmed = await manager.pollJob(paused.job!.jobId, {
    action: "confirm_research_plan",
    waitMs: 10_000,
  });
  expect(confirmed.status).toBe("completed");
  expect(confirmed.transport).toBe("fast_rpc");
  expect(closeManagedTab).toHaveBeenCalledTimes(1);
  expect(manager.getActiveDomJobIds()).toEqual([]);
  expect(confirmed.response?.markdown).toContain("# Final Cloud Deep Research Report");
  expect(confirmed.response?.sources?.[0]?.url).toBe("https://datatracker.ietf.org/doc/html/rfc9000");
  expect(deleteConversations).toHaveBeenCalledWith(["dr_cloud_1"], expect.anything());
});

it("fast_get_conversation parses hNvQHb turns chronologically and hydrates deferred artifacts via vCj0tc", async () => {
  const source = await readWorkerSource();
  const noListener = { addListener: () => {} };
  const fetchMock = vi.fn(async (url: string) => {
    if (url.endsWith("/app")) {
      return {
        ok: true,
        status: 200,
        type: "basic",
        text: async () => `{"SNlM0e":"xsrf_conv_tok","cfb2h":"boq_gemini-web-uiserver_20261203.04_p0"}`,
      };
    }
    if (url.includes("rpcids=hNvQHb")) {
      const artPlaceholder = new Array(18).fill(null);
      artPlaceholder[0] = "im_hydrated_1";
      artPlaceholder[2] = "Canvas Utility";
      artPlaceholder[10] = 2;
      artPlaceholder[14] = ["", "ts"];
      const newestCand: unknown[] = ["rc_2", ["Created your Canvas utility."]];
      newestCand[30] = [artPlaceholder];
      const newestTurn = [["c_conv_1", "r_2"], null, [["Write debounce"]], [[newestCand]]];
      const olderTurn = [["c_conv_1", "r_1"], null, [["Hello"]], [[["rc_1", ["Hi there!"]]]]];
      const body = [[newestTurn, olderTurn], null, null, ["Debounce Chat"], [0]];
      return {
        ok: true,
        status: 200,
        type: "basic",
        text: async () =>
          `)]}'\n100\n${JSON.stringify([["wrb.fr", "hNvQHb", JSON.stringify(body), null, null, null, "generic"]])}\n`,
      };
    }
    if (url.includes("rpcids=vCj0tc")) {
      const hydrated = new Array(18).fill(null);
      hydrated[0] = "im_hydrated_1";
      hydrated[2] = "Canvas Utility";
      hydrated[10] = 2;
      hydrated[14] = ["export const debounce = () => {};", "typescript"];
      return {
        ok: true,
        status: 200,
        type: "basic",
        text: async () =>
          `)]}'\n100\n${JSON.stringify([["wrb.fr", "vCj0tc", JSON.stringify(hydrated), null, null, null, "generic"]])}\n`,
      };
    }
    return { ok: false, status: 404, type: "basic", text: async () => "" };
  });

  const context = vm.createContext({
    URL,
    URLSearchParams,
    AbortController,
    TextDecoder,
    TextEncoder,
    crypto: { randomUUID: () => "55555555-6666-7777-8888-999999999999" },
    setTimeout,
    clearTimeout,
    fetch: fetchMock,
    chrome: {
      runtime: { onInstalled: noListener, onStartup: noListener, onMessage: noListener },
      alarms: { create() {}, onAlarm: noListener },
      storage: {
        local: { get: async () => ({ token: "placeholder".repeat(4), enabled: false }), set: async () => {} },
        session: { get: async () => ({}), set: async () => {} },
      },
      tabs: { onRemoved: noListener, onUpdated: noListener, create: vi.fn() },
      action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    },
  });

  vm.runInContext(source, context);
  const conv = (await vm.runInContext(
    `handleRpcMethod("fast_get_conversation", { conversationId: "conv_1", lastNTurns: 5, includeThoughts: false });`,
    context,
  )) as { title: string; turns: Array<{ userText: string; assistantMarkdown: string; canvas?: { content: string; language?: string } }> };

  expect(conv.title).toBe("Debounce Chat");
  expect(conv.turns).toHaveLength(2);
  expect(conv.turns[0].userText).toBe("Hello");
  expect(conv.turns[1].userText).toBe("Write debounce");
  expect(conv.turns[1].canvas?.content).toBe("export const debounce = () => {};");
  expect(conv.turns[1].canvas?.language).toBe("typescript");
});

it("prevents idle Chrome lag: page-awake stays native when visible+unfocused and content skips link scan when signed in", async () => {
  const awakeSrc = await readFile("extension/page-awake.js", "utf8");
  const nativeRaf = vi.fn(() => 7);
  const awakeCtx = vm.createContext({
    name: "__gemini_mcp_isolated_tab__",
    requestAnimationFrame: nativeRaf,
    cancelAnimationFrame: () => {},
    addEventListener: () => {},
    document: { hidden: false, hasFocus: () => false, readyState: "complete" },
    location: { hash: "", pathname: "/app", search: "" },
    performance: { now: () => 5000 },
    setTimeout,
    clearTimeout,
  });
  awakeCtx.window = awakeCtx;
  vm.runInContext(awakeSrc, awakeCtx);
  const rafId = (awakeCtx.requestAnimationFrame as (cb: () => void) => number)(() => {});
  expect(rafId).toBe(7);
  expect(nativeRaf).toHaveBeenCalledOnce();

  const contentSrc = await readFile("extension/content.js", "utf8");
  const getComputedStyleSpy = vi.fn(() => ({ display: "block", visibility: "visible", opacity: "1" }));
  const fakeComposer = {
    isConnected: true,
    getClientRects: () => [{ width: 100, height: 40 }],
    getBoundingClientRect: () => ({ width: 100, height: 40 }),
  };
  const linkQuerySpy = vi.fn(() => []);
  const contentCtx = vm.createContext({
    window: {
      location: { href: "https://gemini.google.com/app" },
      getComputedStyle: getComputedStyleSpy,
      dispatchEvent: () => {},
    },
    document: {
      body: {},
      hidden: false,
      title: "Google Gemini",
      querySelectorAll: (sel: string) => {
        if (sel === "a, button") return linkQuerySpy();
        if (sel.includes("ql-editor")) return [fakeComposer];
        return [];
      },
    },
    URL,
    performance,
    CustomEvent,
    MutationObserver: class { observe() {} disconnect() {} },
  });
  vm.runInContext(contentSrc, contentCtx);
  const snap = (await vm.runInContext(
    'window.__geminiMcpContentApi.dispatchAction({ action: "inspect_session" })',
    contentCtx,
  )) as { status: string };
  expect(snap.status).toBe("ready");
  expect(linkQuerySpy).not.toHaveBeenCalled();
});

it("defaults omitted model to Carbon with high thinking (never Hydrogen), mounts notebookIds in field 12, and runs NXpLKc / XPSWpd / Jba3ib zero-tab", async () => {
  const source = await readWorkerSource();
  const noListener = { addListener: () => {} };
  const streamPayloads: unknown[][] = [];
  const rpcBodies: Array<{ rpc: string; body: string }> = [];

  const fetchMock = vi.fn(async (url: string, init?: { body?: string }) => {
    const body = typeof init?.body === "string" ? init.body : "";
    if (url.endsWith("/app")) {
      return {
        ok: true,
        status: 200,
        type: "basic",
        text: async () => `{"SNlM0e":"xsrf_v27_token_ok","cfb2h":"boq_gemini-web-uiserver_20261203.03_p0"}`,
      };
    }
    if (url.includes("StreamGenerate")) {
      const sp = new URLSearchParams(body);
      const outer = JSON.parse(sp.get("f.req") || "[]");
      streamPayloads.push(JSON.parse(outer[1]));
      const inner = [null, ["c_nb_1", "r_nb_1"], null, null, [["rc_nb_1", ["Grounded on notebook"]]], "95a4c0abcba24364", null, null, "4 Carbon"];
      return {
        ok: true,
        status: 200,
        type: "basic",
        text: async () => `)]}'\n100\n${JSON.stringify([["wrb.fr", null, JSON.stringify(inner)]])}\n`,
      };
    }
    if (url.includes("rpcids=NXpLKc")) {
      rpcBodies.push({ rpc: "NXpLKc", body });
      const nbBody = [[["nb_arch_1", "Personal Architecture KB", [1796320000, 0], 12]]];
      return {
        ok: true,
        status: 200,
        type: "basic",
        text: async () => `)]}'\n100\n${JSON.stringify([["wrb.fr", "NXpLKc", JSON.stringify(nbBody), null, null, null, "generic"]])}\n`,
      };
    }
    if (url.includes("rpcids=XPSWpd")) {
      rpcBodies.push({ rpc: "XPSWpd", body });
      const taskBody = [
        [
          [
            "task_daily_1",
            [["Summarize AI releases", null, "AI Radar", 1], null, [[[[9, 0, 0]], [1, 3, 5], null, null, [1, 5], null, null, ["Asia/Shanghai"]]], ["c_sched_1"]],
            [1],
          ],
        ],
      ];
      return {
        ok: true,
        status: 200,
        type: "basic",
        text: async () => `)]}'\n100\n${JSON.stringify([["wrb.fr", "XPSWpd", JSON.stringify(taskBody), null, null, null, "generic"]])}\n`,
      };
    }
    if (url.includes("rpcids=Jba3ib")) {
      rpcBodies.push({ rpc: "Jba3ib", body });
      const createdBody = [null, ["task_new_1", [["Check RFC updates", null, "RFC Watch", 1], null, [[[[8, 30, 0]], null, null, null, [1, 4], null, null, ["UTC"]]], [null]], [1]]];
      return {
        ok: true,
        status: 200,
        type: "basic",
        text: async () => `)]}'\n100\n${JSON.stringify([["wrb.fr", "Jba3ib", JSON.stringify(createdBody), null, null, null, "generic"]])}\n`,
      };
    }
    if (url.includes("rpcids=GzXR5e") || url.includes("rpcids=DH63Df") || url.includes("rpcids=Q4Gw3c")) {
      const match = url.match(/rpcids=([^&]+)/);
      const rpc = match ? match[1] : "";
      rpcBodies.push({ rpc, body });
      return {
        ok: true,
        status: 200,
        type: "basic",
        text: async () => `)]}'\n100\n${JSON.stringify([["wrb.fr", rpc, null, null, null, [], "generic"]])}\n`,
      };
    }
    return { ok: false, status: 404, type: "basic", text: async () => "" };
  });

  const tabsCreate = vi.fn();
  const context = vm.createContext({
    URL,
    URLSearchParams,
    AbortController,
    TextDecoder,
    TextEncoder,
    crypto: { randomUUID: () => "77777777-8888-9999-aaaa-bbbbbbbbbbbb" },
    setTimeout,
    clearTimeout,
    fetch: fetchMock,
    chrome: {
      runtime: { onInstalled: noListener, onStartup: noListener, onMessage: noListener },
      alarms: { create() {}, onAlarm: noListener },
      storage: {
        local: { get: async () => ({ token: "placeholder".repeat(4), enabled: false }), set: async () => {} },
        session: { get: async () => ({}), set: async () => {} },
      },
      tabs: { onRemoved: noListener, onUpdated: noListener, create: tabsCreate },
      action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    },
  });

  vm.runInContext(source, context);

  // 1. Omitted model defaults to Carbon (mode 8, high thinking think=2, never Hydrogen) & mounts notebookIds in inner[0][3] field 12
  const genRes = (await vm.runInContext(
    `handleRpcMethod("fast_generate", { prompt: "Review architecture", notebookIds: ["nb_arch_1"], temporary: true });`,
    context,
  )) as { text: string; reportedModel: string };
  expect(tabsCreate).not.toHaveBeenCalled();
  expect(genRes.text).toBe("Grounded on notebook");
  expect(streamPayloads[0][79]).toBe(8); // Carbon mode=8 (never Hydrogen/FlashLite)
  expect(streamPayloads[0][80]).toBe(2); // High thinking by default
  expect(streamPayloads[0][96]).toBe(1);
  // Explicit -medium and -low overrides still work; Auto also routes to Carbon high
  const cfgAuto = vm.runInContext(`resolveFastModelConfig("Auto")`, context) as { mode: number; think: number };
  const cfgMed = vm.runInContext(`resolveFastModelConfig("Carbon-medium")`, context) as { mode: number; think: number };
  const cfgLow = vm.runInContext(`resolveFastModelConfig("Neon-low")`, context) as { mode: number; think: number };
  expect(cfgAuto).toMatchObject({ mode: 8, think: 2 });
  expect(cfgMed).toMatchObject({ mode: 8, think: 4 });
  expect(cfgLow).toMatchObject({ mode: 3, think: 1 });
  const fileSlot = (streamPayloads[0][0] as unknown[])[3] as unknown[][];
  expect(fileSlot).toHaveLength(1);
  expect(fileSlot[0][11]).toEqual([["nb_arch_1"]]);

  // 2. fast_list_notebooks parses NXpLKc
  const nbRes = (await vm.runInContext(`handleRpcMethod("fast_list_notebooks", {});`, context)) as {
    notebooks: Array<{ id: string; displayName: string; sourceCount?: number }>;
  };
  expect(nbRes.notebooks).toHaveLength(1);
  expect(nbRes.notebooks[0]).toMatchObject({ id: "nb_arch_1", displayName: "Personal Architecture KB", sourceCount: 12 });

  // 3. fast_list_tasks & fast_manage_task (create/pause/delete)
  const tasksRes = (await vm.runInContext(`handleRpcMethod("fast_list_tasks", {});`, context)) as {
    tasks: Array<{ id: string; title: string; status: string; conversationId?: string }>;
  };
  expect(tasksRes.tasks).toHaveLength(1);
  expect(tasksRes.tasks[0]).toMatchObject({ id: "task_daily_1", title: "AI Radar", status: "active", conversationId: "sched_1" });

  const createRes = (await vm.runInContext(
    `handleRpcMethod("fast_manage_task", { action: "create", prompt: "Check RFC updates", title: "RFC Watch", hour: 8, minute: 30, unit: "day", timeZone: "UTC" });`,
    context,
  )) as { ok: boolean; task?: { id: string; title: string } };
  expect(createRes.ok).toBe(true);
  expect(createRes.task).toMatchObject({ id: "task_new_1", title: "RFC Watch" });

  await vm.runInContext(`handleRpcMethod("fast_manage_task", { action: "pause", taskId: "task_new_1" });`, context);
  await vm.runInContext(`handleRpcMethod("fast_manage_task", { action: "delete", taskId: "task_new_1" });`, context);
  expect(rpcBodies.some((r) => r.rpc === "DH63Df")).toBe(true);
  const delCall = rpcBodies.find((r) => r.rpc === "Q4Gw3c");
  expect(delCall).toBeDefined();
  const delReq = JSON.parse(new URLSearchParams(delCall!.body).get("f.req") || "[]");
  expect(JSON.parse(delReq[0][0][1])).toEqual([null, ["task_new_1"]]);
});

it("v2.9: sets native isTemporaryChat header flag (field 8=1), falls back to canvasArtifact text instead of no-content error, and polls Remy inProgress subagent via hNvQHb", async () => {
  const source = await readWorkerSource();
  const noListener = { addListener: () => {} };
  const capturedModelHeaders: string[] = [];
  let streamTurn = 0;
  let hnvqhbCalls = 0;

  const fetchMock = vi.fn(async (url: string, init?: { headers?: Record<string, string>; body?: string }) => {
    if (url.endsWith("/app")) {
      return {
        ok: true,
        status: 200,
        type: "basic",
        text: async () => `{"SNlM0e":"xsrf_v29_token_ok","cfb2h":"boq_gemini-web-uiserver_20261204.01_p0"}`,
      };
    }
    if (url.includes("StreamGenerate")) {
      streamTurn += 1;
      capturedModelHeaders.push(String(init?.headers?.["x-goog-ext-525001261-jspb"] || ""));
      if (streamTurn === 1) {
        // Turn 1: text frame followed by pure placeholder chip + canvasArtifact -> must not lose text or throw no-content!
        const cand1 = ["rc_v29_1", ["Initial real body text"]];
        const cand2 = ["rc_v29_1", ["http://googleusercontent.com/immersive_entry_chip/0"]];
        const frame1 = [null, ["c_v29_1", "r_v29_1"], null, null, [cand1], "e6fa609c3fa255c0", null, null, "4 Neon"];
        const frame2 = [null, ["c_v29_1", "r_v29_1"], null, null, [cand2]];
        return {
          ok: true,
          status: 200,
          type: "basic",
          text: async () =>
            `)]}'\n100\n${JSON.stringify([["wrb.fr", null, JSON.stringify(frame1)]])}\n100\n${JSON.stringify([["wrb.fr", null, JSON.stringify(frame2)]])}\n`,
        };
      }
      // Turn 2: Remy short kickoff preamble -> triggers hNvQHb inProgress check and retrieves full report!
      const candKick = [
        "rc_v29_2",
        ["已解压源码并启动并行逐模块审计，完成后将汇总输出报告。"],
      ];
      const frameKick = [null, ["c_v29_remy", "r_v29_2"], null, null, [candKick], "e6fa609c3fa255c0", null, null, "4 Neon"];
      return {
        ok: true,
        status: 200,
        type: "basic",
        text: async () => `)]}'\n100\n${JSON.stringify([["wrb.fr", null, JSON.stringify(frameKick)]])}\n`,
      };
    }
    if (url.includes("rpcids=hNvQHb")) {
      hnvqhbCalls += 1;
      const doneText = "完整审计报告：发现 3 个核心 P0 问题并给出最小闭环修复建议，已核实所有调用链与边界条件。".repeat(4);
      const body = [
        [[["c_v29_remy", "r_v29_2"], null, [["Audit"]], [[["rc_v29_2", [doneText]]]]]],
        null,
        null,
        ["Audit"],
        [hnvqhbCalls === 1 ? 2 : 1],
      ];
      return {
        ok: true,
        status: 200,
        type: "basic",
        text: async () => `)]}'\n100\n${JSON.stringify([["wrb.fr", "hNvQHb", JSON.stringify(body), null, null, null, "generic"]])}\n`,
      };
    }
    if (url.includes("rpcids=GzXR5e")) {
      return {
        ok: true,
        status: 200,
        type: "basic",
        text: async () => `)]}'\n100\n${JSON.stringify([["wrb.fr", "GzXR5e", null, null, null, [], "generic"]])}\n`,
      };
    }
    return { ok: false, status: 404, type: "basic", text: async () => "" };
  });

  const context = vm.createContext({
    URL,
    URLSearchParams,
    AbortController,
    TextDecoder,
    TextEncoder,
    crypto: { randomUUID: () => "88888888-9999-aaaa-bbbb-cccccccccccc" },
    setTimeout,
    clearTimeout,
    fetch: fetchMock,
    chrome: {
      runtime: { onInstalled: noListener, onStartup: noListener, onMessage: noListener },
      alarms: { create() {}, onAlarm: noListener },
      storage: {
        local: { get: async () => ({ token: "placeholder".repeat(4), enabled: false }), set: async () => {} },
        session: { get: async () => ({}), set: async () => {} },
      },
      tabs: { onRemoved: noListener, onUpdated: noListener, create: vi.fn() },
      action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    },
  });

  vm.runInContext(source, context);

  // 1) File-free temporary chat sets field 8 (index 7) = 1 in x-goog-ext-525001261-jspb and preserves real text over chip URL
  const res1 = (await vm.runInContext(
    `handleRpcMethod("fast_generate", { prompt: "Temp check", temporary: true });`,
    context,
  )) as { text: string };
  expect(res1.text).toBe("Initial real body text");
  const parsedHdr = JSON.parse(capturedModelHeaders[0]);
  expect(parsedHdr[7]).toBe(1);

  // 2) Remy kickoff preamble polls hNvQHb and returns full completed report
  const res2 = (await vm.runInContext(
    `handleRpcMethod("fast_generate", { prompt: "Audit", temporary: false, timeoutMs: 30000 });`,
    context,
  )) as { text: string };
  expect(hnvqhbCalls).toBeGreaterThanOrEqual(1);
  expect(res2.text).toContain("完整审计报告");
});

it("v2.10: parses real nQd oneof task statuses/timestamps, defaults weekly daysOfWeek, binds modelId, and updates tasks via HRoTod", async () => {
  const source = await readWorkerSource();
  const noListener = { addListener: () => {} };
  const rpcCalls: Array<{ rpc: string; payload: unknown }> = [];

  const fetchMock = vi.fn(async (url: string, init?: { body?: string }) => {
    if (url === "https://gemini.google.com/app") {
      return {
        ok: true,
        status: 200,
        type: "basic",
        url,
        text: async () => `{"SNlM0e":"xsrf_v210_token_ok","cfb2h":"boq_gemini-web-uiserver_20261118.04_p0"}`,
      };
    }
    const body = String(init?.body || "");
    const fReqRaw = new URLSearchParams(body).get("f.req") || "[]";
    const parsedReq = JSON.parse(fReqRaw);
    const rpc = parsedReq?.[0]?.[0]?.[0] || "";
    const payload = parsedReq?.[0]?.[0]?.[1] ? JSON.parse(parsedReq[0][0][1]) : null;
    rpcCalls.push({ rpc, payload });

    if (rpc === "XPSWpd") {
      const listBody = [
        [
          [
            "task_live_active",
            [["Daily digest", null, "Digest", 1], null, [[[[9, 0, 0]], [1, 3, 5], null, 10, [1, 5], null, null, ["Asia/Shanghai"]]], ["c_conv_1", "en", null, null, null, null, null, null, "95a4c0abcba24364"]],
            [null, [], null, null, null, [1796400000, 0], [1796300000, 0]],
          ],
          [
            "task_live_paused",
            [["Weekly scan", null, "Scan", 1], null, [[[[10, 30, 0]], [2], null, null, [1, 5], null, null, ["UTC"]]], [null, "en"]],
            [null, null, null, null, [1], null, [1796300000, 0]],
          ],
        ],
        [10],
      ];
      return {
        ok: true,
        status: 200,
        type: "basic",
        text: async () => `)]}'\n100\n${JSON.stringify([["wrb.fr", "XPSWpd", JSON.stringify(listBody), null, null, null, "generic"]])}\n`,
      };
    }
    if (rpc === "Jba3ib") {
      const createdBody = [
        null,
        [
          "task_weekly_1",
          [["Check releases", null, "Weekly Releases", 1], null, [[[[8, 15, 0]], [4], null, 5, [1, 5], null, null, ["UTC"]]], [null, "en", null, null, null, null, null, null, "95a4c0abcba24364"]],
          [[], null, null, null, null, [1796400000, 0], [1796300000, 0]],
        ],
      ];
      return {
        ok: true,
        status: 200,
        type: "basic",
        text: async () => `)]}'\n100\n${JSON.stringify([["wrb.fr", "Jba3ib", JSON.stringify(createdBody), null, null, null, "generic"]])}\n`,
      };
    }
    if (rpc === "ttdQDb") {
      const confirmBody = [
        [
          "task_weekly_1",
          [["Check releases", null, "Weekly Releases", 1], null, [[[[8, 15, 0]], [4], null, 5, [1, 5], null, null, ["UTC"]]], [null, "en", null, null, null, null, null, null, "95a4c0abcba24364"]],
          [null, [], null, null, null, [1796400000, 0], [1796300000, 0]],
        ],
      ];
      return {
        ok: true,
        status: 200,
        type: "basic",
        text: async () => `)]}'\n100\n${JSON.stringify([["wrb.fr", "ttdQDb", JSON.stringify(confirmBody), null, null, null, "generic"]])}\n`,
      };
    }
    if (rpc === "kwDCne") {
      const getBody = [
        [
          "task_weekly_1",
          [["Check releases", null, "Weekly Releases", 1], null, [[[[8, 15, 0]], [4], null, 5, [1, 5], null, null, ["UTC"]]], [null, "en"]],
          [null, [], null, null, null, [1796400000, 0], [1796300000, 0]],
        ],
      ];
      return {
        ok: true,
        status: 200,
        type: "basic",
        text: async () => `)]}'\n100\n${JSON.stringify([["wrb.fr", "kwDCne", JSON.stringify(getBody), null, null, null, "generic"]])}\n`,
      };
    }
    if (rpc === "HRoTod") {
      const updatedBody = [
        null,
        [
          "task_weekly_1",
          [["Check releases v2", null, "Weekly Releases v2", null], null, [[[[10, 45, 0]], [4], null, 5, [1, 5], null, null, ["UTC"]]], [null, "en"]],
          [null, [], null, null, null, [1796403600, 0], [1796300000, 0]],
        ],
      ];
      return {
        ok: true,
        status: 200,
        type: "basic",
        text: async () => `)]}'\n100\n${JSON.stringify([["wrb.fr", "HRoTod", JSON.stringify(updatedBody), null, null, null, "generic"]])}\n`,
      };
    }
    return { ok: false, status: 404, type: "basic", text: async () => "" };
  });

  const context = vm.createContext({
    URL,
    URLSearchParams,
    AbortController,
    TextDecoder,
    TextEncoder,
    Intl,
    crypto: { randomUUID: () => "99999999-aaaa-bbbb-cccc-dddddddddddd" },
    setTimeout,
    clearTimeout,
    fetch: fetchMock,
    chrome: {
      runtime: { onInstalled: noListener, onStartup: noListener, onMessage: noListener },
      alarms: { create() {}, onAlarm: noListener },
      storage: {
        local: { get: async () => ({ token: "placeholder".repeat(4), enabled: false }), set: async () => {} },
        session: { get: async () => ({}), set: async () => {} },
      },
      tabs: { onRemoved: noListener, onUpdated: noListener, create: vi.fn() },
      action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    },
  });

  vm.runInContext(source, context);

  // 1) List parses real oneof nQd states (active & paused), timestamps, modelId, and maxRunningTasks
  const listed = (await vm.runInContext(`handleRpcMethod("fast_list_tasks", {});`, context)) as {
    tasks: Array<{ id: string; status: string; modelId?: string; createdAt?: string; nextRunAt?: string; schedule?: { repeatCount?: number } }>;
    maxRunningTasks?: number;
  };
  expect(listed.maxRunningTasks).toBe(10);
  expect(listed.tasks[0]).toMatchObject({
    id: "task_live_active",
    status: "active",
    modelId: "95a4c0abcba24364",
    schedule: { repeatCount: 10 },
  });
  expect(listed.tasks[0].createdAt).toBeTruthy();
  expect(listed.tasks[0].nextRunAt).toBeTruthy();
  expect(listed.tasks[1]).toMatchObject({ id: "task_live_paused", status: "paused" });

  // 2) Create binds model alias 'Carbon' -> hex modelId, auto-fills daysOfWeek for weekly unit, and auto-confirms via ttdQDb
  const created = (await vm.runInContext(
    `handleRpcMethod("fast_manage_task", { action: "create", prompt: "Check releases", title: "Weekly Releases", hour: 8, minute: 15, unit: "week", repeatCount: 5, model: "Carbon", timeZone: "UTC" });`,
    context,
  )) as { ok: boolean; task?: { id: string; status: string } };
  expect(created.ok).toBe(true);
  expect(created.task?.id).toBe("task_weekly_1");
  expect(created.task?.status).toBe("active");
  expect(rpcCalls.some((c) => c.rpc === "ttdQDb")).toBe(true);
  const createPayload = rpcCalls.find((c) => c.rpc === "Jba3ib")?.payload as unknown[][];
  expect((createPayload[0][2] as unknown[][])[0][1]).toHaveLength(1); // auto-filled weekday
  expect((createPayload[0][2] as unknown[][])[0][3]).toBe(5); // repeatCount
  expect((createPayload[0][3] as unknown[])[8]).toBe("95a4c0abcba24364"); // Carbon modelId

  // 3) Update sends HRoTod with merged fields and real scheduled_task.* FieldMask paths
  const updated = (await vm.runInContext(
    `handleRpcMethod("fast_manage_task", { action: "update", taskId: "task_weekly_1", prompt: "Check releases v2", title: "Weekly Releases v2", hour: 10, minute: 45 });`,
    context,
  )) as { ok: boolean; task?: { title: string; schedule?: { times?: string[] } } };
  expect(updated.ok).toBe(true);
  expect(updated.task?.title).toBe("Weekly Releases v2");
  expect(updated.task?.schedule?.times).toEqual(["10:45"]);
  const updatePayload = rpcCalls.find((c) => c.rpc === "HRoTod")?.payload as unknown[];
  expect(updatePayload[0]).toBe("task_weekly_1");
  expect(updatePayload[2]).toEqual([["scheduled_task.title", "scheduled_task.query", "schedules"]]);
});

it("preserves partial streamed text on timeout, trims inline preview when saveToFile is set, and balances authUserPool", async () => {
  const dir = await mkdtemp(path.join("test", ".gemini-opt-"));
  const store = new SessionStore(path.join(dir, "sessions.json"));
  const savePath = path.join(dir, "report.md");
  const seenAuthUsers: Array<string | undefined> = [];
  const longText = "A".repeat(4_000);

  let callNum = 0;
  const manager = new JobManager(
    {
      connectionMode: "extension",
      config: {
        appUrl: "https://gemini.google.com/app",
        quiescenceMs: 100,
        authUserPool: ["0", "1"],
      },
      fastGenerate: vi.fn(async (params: { authUser?: string; prompt: string }) => {
        seenAuthUsers.push(params.authUser);
        callNum += 1;
        if (params.prompt === "quota-hit") {
          throw new Error("QUOTA_LIMITED: HTTP 429");
        }
        if (params.prompt === "partial-timeout") {
          return {
            text: longText,
            requestedModel: "Carbon",
            reportedModel: "4 Carbon",
            conversationId: null,
            remoteConversationId: "cid_partial_1",
            authUser: params.authUser ?? "0",
            temporaryActive: true,
            partial: true,
            partialTimeoutReason: "FAST_TIMEOUT: StreamGenerate exceeded timeoutMs (420000ms).",
            url: "https://gemini.google.com/app",
          };
        }
        return {
          text: longText,
          requestedModel: "Carbon",
          reportedModel: "4 Carbon",
          conversationId: null,
          remoteConversationId: `cid_${callNum}`,
          authUser: params.authUser ?? "0",
          temporaryActive: true,
          url: "https://gemini.google.com/app",
        };
      }),
      deleteConversations: vi.fn(async (ids: string[]) => ({ deleted: ids, failed: [] })),
    } as unknown as GeminiDriver,
    store,
  );

  try {
    // 1. Partial timeout preserves text, saves full report to disk, and trims inline preview to 2500 chars
    const partialRes = await manager.submitAsk({
      prompt: "partial-timeout",
      saveToFile: savePath,
      overwriteSaveFile: true,
      wait: true,
    });
    expect(partialRes.ok).toBe(true);
    expect(partialRes.job?.status).toBe("timed_out");
    expect(partialRes.job?.response?.partial).toBe(true);
    expect(partialRes.job?.response?.timedOut).toBe(true);
    expect(partialRes.job?.response?.truncated).toBe(true);
    expect(partialRes.job?.response?.markdown.length).toBeLessThan(2_700);
    const savedOnDisk = await readFile(savePath, "utf8");
    expect(savedOnDisk).toContain(longText);

    // 2. Second one-shot balances across pool slots 0 and 1
    await manager.submitAsk({ prompt: "second-oneshot", wait: true });
    expect(new Set(seenAuthUsers.slice(0, 2))).toEqual(new Set(["0", "1"]));

    // 3. Quota limit on next slot triggers cooldown and routes BOTH following requests to healthy slot
    const hitSlotIndex = seenAuthUsers.length;
    await manager.submitAsk({ prompt: "quota-hit", wait: true }).catch(() => {});
    const failedSlot = seenAuthUsers[hitSlotIndex];
    await manager.submitAsk({ prompt: "after-quota-1", wait: true });
    await manager.submitAsk({ prompt: "after-quota-2", wait: true });
    expect(seenAuthUsers[seenAuthUsers.length - 2]).not.toBe(failedSlot);
    expect(seenAuthUsers[seenAuthUsers.length - 1]).not.toBe(failedSlot);
  } finally {
    manager.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

it("parseStreamGenerateFrames detects wrb.fr row[5] BardErrorInfo 1095 throttle, code 7 auth error, and captures rawSample", async () => {
  const source = await readWorkerSource();
  const noListener = { addListener: () => {} };
  const ctx = vm.createContext({
    URL,
    setTimeout,
    clearTimeout,
    chrome: {
      runtime: { onInstalled: noListener, onStartup: noListener, onMessage: noListener },
      alarms: { create() {}, onAlarm: noListener },
      storage: {
        local: { get: async () => ({ token: "placeholder".repeat(4), enabled: false }) },
        session: { get: async () => ({}), set: async () => {} },
      },
      windows: { get: async () => ({ type: "normal", focused: true }), getAll: async () => [] },
      scripting: { executeScript: async () => [] },
      tabs: { onRemoved: noListener, onUpdated: noListener },
      action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    },
  });
  vm.runInContext(source, ctx);
  const throttleBody = [
    ")]}'",
    "",
    "121",
    '[["wrb.fr",null,null,null,null,[8,null,[["type.googleapis.com/assistant.boq.bard.application.BardErrorInfo",[1095]]]]]]',
    "53",
    '[["di",98],["af.httprm",98,"781822208095571907"]]',
  ].join("\n");
  const parsedThrottle = vm.runInContext(
    `parseStreamGenerateFrames(${JSON.stringify(throttleBody)})`,
    ctx,
  );
  expect(parsedThrottle.throttleError).toBe(true);
  expect(parsedThrottle.authError).toBe(false);
  expect(parsedThrottle.rpcErrors.length).toBe(1);
  expect(parsedThrottle.rpcErrors[0]).toContain("1095");
  expect(parsedThrottle.rawSample).toContain("BardErrorInfo");

  const authBody = ")]}'\n\n[[\"wrb.fr\",null,null,null,null,[7]]]";
  const parsedAuth = vm.runInContext(
    `parseStreamGenerateFrames(${JSON.stringify(authBody)})`,
    ctx,
  );
  expect(parsedAuth.authError).toBe(true);
  expect(parsedAuth.throttleError).toBe(false);
});

it("fetches large attachments via local blobId endpoint, uploads in 1 MiB resumable chunks with retry query, and scales timeout above 20s", async () => {
  const source = await readWorkerSource();
  const noListener = { addListener: () => {} };
  const blobId = "a".repeat(48);
  const chunk1M = 1024 * 1024;
  const totalBytes = 4 * chunk1M + 512 * 1024; // 4.5 MiB -> 5 resumable chunks (4 x 1 MiB + 512 KiB)
  const rawBytes = new Uint8Array(totalBytes);
  rawBytes[0] = 0x66;
  const uploadSessionUrl = "https://content-push.googleapis.com/upload/?upload_id=session-xyz";
  const commands: Array<{ url: string; cmd?: string; offset?: string; size?: number; auth?: string }> = [];
  let failSecondChunkOnce = true;

  const makeHeaders = (map: Record<string, string>) => ({
    get: (k: string) => map[k.toLowerCase()] ?? null,
    keys: () => Object.keys(map)[Symbol.iterator](),
  });

  const fetchMock = vi.fn(async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: unknown }) => {
    const cmd = init?.headers?.["X-Goog-Upload-Command"];
    const offset = init?.headers?.["X-Goog-Upload-Offset"];
    const bodySize = init?.body instanceof Blob ? init.body.size : undefined;
    commands.push({ url, cmd, offset, size: bodySize, auth: init?.headers?.Authorization });

    if (url === `http://127.0.0.1:17329/v1/upload-blob/${blobId}`) {
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => rawBytes.buffer.slice(0),
      };
    }
    if (url === "https://content-push.googleapis.com/upload/" && cmd === "start") {
      return {
        ok: true,
        status: 200,
        type: "basic",
        headers: makeHeaders({
          "x-goog-upload-url": uploadSessionUrl,
          "x-goog-upload-chunk-granularity": String(256 * 1024),
        }),
        text: async () => "",
      };
    }
    if (url === uploadSessionUrl && cmd === "upload" && offset === String(chunk1M) && failSecondChunkOnce) {
      failSecondChunkOnce = false;
      return { ok: false, status: 503, type: "basic", headers: makeHeaders({}), text: async () => "" };
    }
    if (url === uploadSessionUrl && cmd === "query") {
      return {
        ok: true,
        status: 200,
        type: "basic",
        headers: makeHeaders({ "x-goog-upload-size-received": String(chunk1M + 512 * 1024) }),
        text: async () => "",
      };
    }
    if (url === uploadSessionUrl && cmd === "upload") {
      return {
        ok: true,
        status: 200,
        type: "basic",
        headers: makeHeaders({ "x-goog-upload-status": "active" }),
        text: async () => "",
      };
    }
    if (url === uploadSessionUrl && cmd === "upload, finalize") {
      return {
        ok: true,
        status: 200,
        type: "basic",
        headers: makeHeaders({ "x-goog-upload-status": "final" }),
        text: async () => "/contrib_service/ttl_1d/large-video-123",
      };
    }
    throw new Error(`Unexpected fetch URL: ${url} (cmd=${cmd}, offset=${offset})`);
  });
  const context = vm.createContext({
    URL,
    URLSearchParams,
    AbortController,
    Blob,
    FormData,
    Uint8Array,
    crypto: { randomUUID: () => "11111111-2222-3333-4444-555555555555" },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    fetch: fetchMock,
    chrome: {
      runtime: { onInstalled: noListener, onStartup: noListener, onMessage: noListener },
      alarms: { create() {}, onAlarm: noListener },
      storage: {
        local: { get: async () => ({ token: "secret-token-value-1234567890", port: 17329, enabled: false }), set: async () => {} },
        session: { get: async () => ({}), set: async () => {} },
        onChanged: noListener,
      },
      action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
      tabs: { onUpdated: noListener, onRemoved: noListener, create: vi.fn(), query: async () => [] },
    },
  });
  vm.runInContext(source, context);
  const smallTimeout = vm.runInContext(`computeUploadAttemptTimeoutMs(1024 * 1024, 120_000)`, context);
  const midTimeout = vm.runInContext(`computeUploadAttemptTimeoutMs(37 * 1024 * 1024, 300_000)`, context);
  const bigTimeout = vm.runInContext(`computeUploadAttemptTimeoutMs(100 * 1024 * 1024, 300_000)`, context);
  expect(smallTimeout).toBe(20_000);
  expect(midTimeout).toBeGreaterThan(90_000);
  expect(midTimeout).toBeLessThanOrEqual(180_000);
  expect(bigTimeout).toBe(180_000);

  const uploaded = (await vm.runInContext(
    `uploadFastAttachment(5, { name: "ep19.mp4", mimeType: "video/mp4", bytes: ${totalBytes}, blobId: "${blobId}" }, 120_000, null, () => { globalThis.__p = (globalThis.__p || 0) + 1; })`,
    context,
  )) as { uploadPath: string; name: string; mimeType: string };
  const progressCount = Number(vm.runInContext(`globalThis.__p || 0`, context));
  expect(uploaded).toEqual({
    uploadPath: "/contrib_service/ttl_1d/large-video-123",
    name: "ep19.mp4",
    mimeType: "video/mp4",
  });
  expect(progressCount).toBe(5); // 1 before start + 4 succeeded chunks (chunk 2 resumed at 1.5 MiB)
  expect(commands[0]).toMatchObject({
    url: `http://127.0.0.1:17329/v1/upload-blob/${blobId}`,
    auth: "Bearer secret-token-value-1234567890",
  });
  expect(commands.map((c) => `${c.cmd}@${c.offset ?? "-"}:${c.size ?? "-"}`)).toEqual([
    "undefined@-:-",
    "start@-:-",
    `upload@0:${chunk1M}`,
    `upload@${chunk1M}:${chunk1M}`,
    "query@-:-",
    `upload@${chunk1M + 512 * 1024}:${chunk1M}`,
    `upload@${2 * chunk1M + 512 * 1024}:${chunk1M}`,
    `upload, finalize@${3 * chunk1M + 512 * 1024}:${chunk1M}`,
  ]);
});

it("short-circuits uploadFastAttachment with zero network calls when uploadPath is already pre-uploaded", async () => {
  const source = await readWorkerSource();
  const noListener = { addListener: () => {} };
  const fetchMock = vi.fn(async () => {
    throw new Error("fetch must not be called for pre-uploaded uploadPath");
  });
  const context = vm.createContext({
    URL,
    URLSearchParams,
    AbortController,
    fetch: fetchMock,
    setTimeout,
    clearTimeout,
    chrome: {
      runtime: { onInstalled: noListener, onStartup: noListener, onMessage: noListener },
      alarms: { create() {}, onAlarm: noListener },
      storage: { local: { get: async () => ({ enabled: false }), set: async () => {} }, session: { get: async () => ({}), set: async () => {} }, onChanged: noListener },
      action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
      tabs: { onUpdated: noListener, onRemoved: noListener, create: vi.fn(), query: async () => [] },
    },
  });
  vm.runInContext(source, context);
  const res = (await vm.runInContext(
    `uploadFastAttachment(0, { name: "ep01.mp4", mimeType: "video/mp4", bytes: 50000000, uploadPath: "/contrib_service/ttl_1d/preuploaded_abc123" })`,
    context,
  )) as { uploadPath: string; name: string; mimeType: string };
  expect(res).toEqual({
    uploadPath: "/contrib_service/ttl_1d/preuploaded_abc123",
    name: "ep01.mp4",
    mimeType: "video/mp4",
  });
  expect(fetchMock).not.toHaveBeenCalled();
});

it("retries a 0-byte upload, finalize when Scotty query reports received === totalBytes after final chunk 503", async () => {
  const source = await readWorkerSource();
  const noListener = { addListener: () => {} };
  const blobId = "b".repeat(48);
  const totalBytes = 4 * 1024 * 1024 + 512 * 1024;
  const rawBytes = new Uint8Array(totalBytes);
  const uploadSessionUrl = "https://content-push.googleapis.com/upload/?upload_id=final-retry-xyz";
  const commands: string[] = [];
  let failFinalOnce = true;

  const makeHeaders = (map: Record<string, string>) => ({
    get: (k: string) => map[k.toLowerCase()] ?? null,
    keys: () => Object.keys(map)[Symbol.iterator](),
  });

  const fetchMock = vi.fn(async (url: string, init?: { headers?: Record<string, string>; body?: unknown }) => {
    const cmd = init?.headers?.["X-Goog-Upload-Command"];
    const offset = init?.headers?.["X-Goog-Upload-Offset"];
    const size = init?.body instanceof Blob ? init.body.size : undefined;
    commands.push(`${cmd}@${offset ?? "-"}:${size ?? "-"}`);

    if (url === `http://127.0.0.1:17329/v1/upload-blob/${blobId}`) {
      return { ok: true, status: 200, arrayBuffer: async () => rawBytes.buffer.slice(0) };
    }
    if (url === "https://content-push.googleapis.com/upload/" && cmd === "start") {
      return {
        ok: true,
        status: 200,
        type: "basic",
        headers: makeHeaders({
          "x-goog-upload-url": uploadSessionUrl,
          "x-goog-upload-chunk-granularity": String(256 * 1024),
        }),
        text: async () => "",
      };
    }
    if (url === uploadSessionUrl && cmd === "query") {
      return {
        ok: true,
        status: 200,
        type: "basic",
        headers: makeHeaders({ "x-goog-upload-size-received": String(totalBytes) }),
        text: async () => "",
      };
    }
    if (url === uploadSessionUrl && cmd === "upload, finalize" && failFinalOnce) {
      failFinalOnce = false;
      return { ok: false, status: 503, type: "basic", headers: makeHeaders({}), text: async () => "" };
    }
    if (url === uploadSessionUrl && cmd === "upload, finalize") {
      return {
        ok: true,
        status: 200,
        type: "basic",
        headers: makeHeaders({ "x-goog-upload-status": "final" }),
        text: async () => "/contrib_service/ttl_1d/final-recovered-999",
      };
    }
    return {
      ok: true,
      status: 200,
      type: "basic",
      headers: makeHeaders({ "x-goog-upload-status": "active" }),
      text: async () => "",
    };
  });

  const context = vm.createContext({
    URL,
    URLSearchParams,
    AbortController,
    Blob,
    FormData,
    Uint8Array,
    crypto: { randomUUID: () => "11111111-2222-3333-4444-555555555555" },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    fetch: fetchMock,
    chrome: {
      runtime: { onInstalled: noListener, onStartup: noListener, onMessage: noListener },
      alarms: { create() {}, onAlarm: noListener },
      storage: {
        local: { get: async () => ({ token: "secret-token-value-1234567890", port: 17329, enabled: false }), set: async () => {} },
        session: { get: async () => ({}), set: async () => {} },
        onChanged: noListener,
      },
      action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
      tabs: { onUpdated: noListener, onRemoved: noListener, create: vi.fn(), query: async () => [] },
    },
  });
  vm.runInContext(source, context);
  const res = (await vm.runInContext(
    `uploadFastAttachment(0, { name: "ep19.mp4", mimeType: "video/mp4", bytes: ${totalBytes}, blobId: "${blobId}" }, 120_000, null, null)`,
    context,
  )) as { uploadPath: string };
  expect(res.uploadPath).toBe("/contrib_service/ttl_1d/final-recovered-999");
  expect(commands.slice(-3)).toEqual([
    `upload, finalize@${4 * 1024 * 1024}:${512 * 1024}`,
    "query@-:-",
    `upload, finalize@${totalBytes}:0`,
  ]);
});
