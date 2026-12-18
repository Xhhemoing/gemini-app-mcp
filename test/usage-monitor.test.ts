import { computeWindowPace } from "../extension/usage-parser.js";
import { readWorkerSource } from "./worker-source.js";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";

interface FakeAlarm {
  name: string;
  scheduledTime: number;
  periodInMinutes?: number;
}

function createBackgroundHarness(options: {
  nowMs?: () => number;
  initialLocalStorage?: Record<string, unknown>;
  fetchImpl?: (url: string, init?: RequestInit) => Promise<unknown>;
  supportsAlarmsGet?: boolean;
} = {}) {
  const localStore: Record<string, unknown> = {
    token: "t".repeat(32),
    enabled: false,
    authUser: "1",
    ...(options.initialLocalStorage || {}),
  };
  const sessionStore: Record<string, unknown> = {};
  const alarmsMap = new Map<string, FakeAlarm>();
  const alarmListeners: Array<(alarm: FakeAlarm) => void> = [];
  const messageListeners: Array<
    (msg: unknown, sender: unknown, sendResponse: (res: unknown) => void) => boolean | void
  > = [];
  const alarmsCreate = vi.fn((name: string, info: { delayInMinutes?: number; periodInMinutes?: number }) => {
    const now = options.nowMs ? options.nowMs() : Date.now();
    const delayMin = info.delayInMinutes ?? info.periodInMinutes ?? 1;
    alarmsMap.set(name, {
      name,
      scheduledTime: now + delayMin * 60_000,
      periodInMinutes: info.periodInMinutes,
    });
  });

  const getNow = options.nowMs || (() => Date.now());
  class MockDate extends Date {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(getNow());
      else super(...(args as [string | number | Date]));
    }
    static now() {
      return getNow();
    }
  }

  const fetchMock = vi.fn(
    options.fetchImpl ||
      (async () => ({
        ok: true,
        status: 200,
        type: "basic",
        text: async () => "[]",
      })),
  );

  const storageArea = (backing: Record<string, unknown>) => ({
    get: async (keys?: string | string[] | null) => {
      if (!keys) return { ...backing };
      const list = Array.isArray(keys) ? keys : [keys];
      const out: Record<string, unknown> = {};
      for (const k of list) {
        if (k in backing) out[k] = structuredClone(backing[k]);
      }
      return out;
    },
    set: async (obj: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(obj)) {
        backing[k] = structuredClone(v);
      }
    },
  });

  const noListener = { addListener: () => {} };
  const chromeMock = {
    runtime: {
      onInstalled: noListener,
      onStartup: noListener,
      onMessage: {
        addListener: (fn: (msg: unknown, sender: unknown, sendResponse: (res: unknown) => void) => boolean | void) => {
          messageListeners.push(fn);
        },
      },
      getManifest: () => ({ version: "2.12.0" }),
    },
    alarms: {
      create: alarmsCreate,
      ...(options.supportsAlarmsGet !== false
        ? {
            get: async (name: string) => alarmsMap.get(name) ?? null,
          }
        : {}),
      onAlarm: {
        addListener: (fn: (alarm: FakeAlarm) => void) => {
          alarmListeners.push(fn);
        },
      },
    },
    storage: {
      local: storageArea(localStore),
      session: storageArea(sessionStore),
    },
    tabs: {
      onRemoved: noListener,
      onUpdated: noListener,
      get: async () => null,
      query: async () => [],
      create: vi.fn(),
    },
    action: {
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
    },
  };

  const context = vm.createContext({
    URL,
    URLSearchParams,
    AbortController,
    Date: MockDate,
    setTimeout,
    clearTimeout,
    fetch: fetchMock,
    chrome: chromeMock,
  });

  const sendPopupMessage = (msg: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const listener = messageListeners[0];
      if (!listener) {
        reject(new Error("No popup message listener registered"));
        return;
      }
      listener(msg, {}, (res) => resolve(res as Record<string, unknown>));
    });

  const fireAlarm = (name: string) => {
    const alarm = alarmsMap.get(name) || { name, scheduledTime: getNow() };
    for (const fn of alarmListeners) fn(alarm);
  };

  return {
    context,
    localStore,
    alarmsMap,
    alarmsCreate,
    fetchMock,
    sendPopupMessage,
    fireAlarm,
  };
}

function makeUsageResponse(opts: {
  tier?: string;
  p5?: number;
  reset5?: string;
  p7?: number;
  reset7?: string;
  overageCredits?: number;
  useOverageAiCredits?: boolean;
}) {
  const pools: Array<Record<string, unknown>> = [];
  if (opts.p5 !== undefined) {
    pools.push({
      poolType: "GXU_FIVE_HOURLY",
      percentageUsed: opts.p5,
      ...(opts.reset5 ? { gxu: { windowRefreshesAt: opts.reset5 } } : {}),
    });
  }
  if (opts.p7 !== undefined) {
    pools.push({
      poolType: "GXU_WEEKLY",
      percentageUsed: opts.p7,
      ...(opts.reset7 ? { gxu: { windowRefreshesAt: opts.reset7 } } : {}),
    });
  }
  if (opts.overageCredits !== undefined) {
    pools.push({
      poolType: "OVERAGE_CREDITS",
      remainingCredits: opts.overageCredits,
    });
  }
  return (
    `)]}'\n` +
    JSON.stringify([
      {
        data: {
          viewer: {
            rpcs: {
              getUsageInfo: {
                subscriptionTier: opts.tier ?? "GOOGLE_ONE_AI_ULTRA",
                pools,
                ...(opts.useOverageAiCredits !== undefined
                  ? { useOverageAiCredits: opts.useOverageAiCredits }
                  : {}),
              },
            },
          },
        },
      },
    ])
  );
}

describe("Gemini MCP usage 1h monitor & reset-cycle pace comparison", () => {
  it("uses the updated UsagePageQuery signature with includeUsageLimits=true and computes exact linear pace", async () => {
    const source = await readWorkerSource();
    const nowMs = Date.parse("2026-12-09T12:00:00.000Z");
    const seenUrls: string[] = [];

    const harness = createBackgroundHarness({
      nowMs: () => nowMs,
      fetchImpl: async (url: string) => {
        seenUrls.push(url);
        return {
          ok: true,
          status: 200,
          type: "basic",
          text: async () =>
            makeUsageResponse({
              tier: "GOOGLE_ONE_AI_ULTRA",
              // 5h window: 2h left => 3h elapsed => expected 60.0%; actual 36.4% => delta -23.6% (under)
              p5: 0.364,
              reset5: "2026-12-09T14:00:00.000Z",
              // 7d window: 3.5d left => 3.5d elapsed => expected 50.0%; actual 64.5% => delta +14.5% (ahead)
              p7: 0.645,
              reset7: "2026-12-13T00:00:00.000Z",
              overageCredits: 1200,
              useOverageAiCredits: true,
            }),
        };
      },
    });
    vm.runInContext(source, harness.context);

    const snapshot = (await vm.runInContext(`handleRpcMethod("get_usage", { authUser: "1" });`, harness.context)) as {
      ok: boolean;
      overageCreditsRemaining: number;
      useOverageAiCredits: boolean;
      windows: Array<{
        poolType: string;
        percentUsed: number;
        percentUsedExact: number;
        pace: {
          actualPercent: number;
          expectedPercent: number;
          deltaPercent: number;
          paceRatio: number;
          remainingSeconds: number;
          windowExpired: boolean;
          status: string;
        };
      }>;
    };

    expect(seenUrls).toHaveLength(1);
    const parsedUrl = new URL(seenUrls[0]);
    expect(parsedUrl.pathname).toBe("/u/1/_/BardChatUi/graphql/schemas/GEMINI_WEB_GRAPHQL/executeQuery");
    expect(parsedUrl.searchParams.get("query_signature")).toBe(
      "2/5lDNmBrHIZkSoin7wYb4bP/STTnKMgWgTsrorauoKeg=",
    );
    const vars = JSON.parse(parsedUrl.searchParams.get("variables") || "{}");
    expect(vars.includeUsageLimits).toBe(true);

    expect(snapshot.ok).toBe(true);
    expect(snapshot.overageCreditsRemaining).toBe(1200);
    expect(snapshot.useOverageAiCredits).toBe(true);

    const w5 = snapshot.windows.find((w) => w.poolType === "GXU_FIVE_HOURLY")!;
    expect(w5.percentUsed).toBe(36);
    expect(w5.percentUsedExact).toBe(36.4);
    expect(w5.pace).toMatchObject({
      actualPercent: 36.4,
      expectedPercent: 60,
      deltaPercent: -23.6,
      paceRatio: 0.61,
      remainingSeconds: 7200,
      windowExpired: false,
      status: "under",
    });

    const w7 = snapshot.windows.find((w) => w.poolType === "GXU_WEEKLY")!;
    expect(w7.percentUsed).toBe(65);
    expect(w7.percentUsedExact).toBe(64.5);
    expect(w7.pace).toMatchObject({
      actualPercent: 64.5,
      expectedPercent: 50,
      deltaPercent: 14.5,
      paceRatio: 1.29,
      remainingSeconds: 302400,
      windowExpired: false,
      status: "ahead",
    });
  });

  it("handles edge cases in computeWindowPace (on_pace, critical, expired reset, missing resetsAt)", async () => {
    const nowMs = Date.parse("2026-12-09T12:00:00.000Z");
    const harness = createBackgroundHarness({ nowMs: () => nowMs });
    Object.assign(harness.context, { computeWindowPace });

    const results = vm.runInContext(
      `({
        onPace: computeWindowPace({ poolType: "GXU_FIVE_HOURLY", percentUsed: 52, resetsAt: "2026-12-09T14:30:00.000Z", spanSeconds: 18000 }, ${nowMs}),
        criticalDelta: computeWindowPace({ poolType: "GXU_WEEKLY", percentUsed: 75, resetsAt: "2026-12-13T00:00:00.000Z", spanSeconds: 604800 }, ${nowMs}),
        criticalCap: computeWindowPace({ poolType: "GXU_FIVE_HOURLY", percentUsed: 98, resetsAt: "2026-12-09T12:05:00.000Z", spanSeconds: 18000 }, ${nowMs}),
        expired: computeWindowPace({ poolType: "GXU_FIVE_HOURLY", percentUsed: 40, resetsAt: "2026-12-09T11:50:00.000Z", spanSeconds: 18000 }, ${nowMs}),
        missingReset: computeWindowPace({ poolType: "GXU_FIVE_HOURLY", percentUsed: 15, spanSeconds: 18000 }, ${nowMs}),
      })`,
      harness.context,
    ) as Record<string, Record<string, unknown>>;

    expect(results.onPace).toMatchObject({ expectedPercent: 50, deltaPercent: 2, status: "on_pace" });
    expect(results.criticalDelta).toMatchObject({ expectedPercent: 50, deltaPercent: 25, status: "critical" });
    expect(results.criticalCap).toMatchObject({ actualPercent: 98, status: "critical" });
    expect(results.expired).toMatchObject({
      expectedPercent: 100,
      remainingSeconds: 0,
      windowExpired: true,
      safeHourlyBudgetPct: null,
    });
    expect(results.missingReset).toMatchObject({
      actualPercent: 15,
      expectedPercent: null,
      deltaPercent: null,
      paceRatio: null,
      status: "unknown",
    });
  });

  it("schedules a 1h chrome alarm without resetting it on wake, stores hourly snapshots, caps at 168, and preserves history on failure", async () => {
    const source = await readWorkerSource();
    let nowMs = Date.parse("2026-12-09T10:00:00.000Z");
    let failNext = false;
    let currentP5 = 0.2;
    let currentP7 = 0.3;

    const harness = createBackgroundHarness({
      nowMs: () => nowMs,
      fetchImpl: async () => {
        if (failNext) {
          return { ok: false, status: 503, type: "basic", text: async () => "Service Unavailable" };
        }
        return {
          ok: true,
          status: 200,
          type: "basic",
          text: async () =>
            makeUsageResponse({
              p5: currentP5,
              reset5: new Date(nowMs + 2 * 3_600_000).toISOString(),
              p7: currentP7,
              reset7: new Date(nowMs + 3.5 * 86_400_000).toISOString(),
            }),
        };
      },
    });
    vm.runInContext(source, harness.context);
    await new Promise((r) => setTimeout(r, 15));

    // Alarm was registered once with 60-minute period
    const scanAlarmCreatesBefore = harness.alarmsCreate.mock.calls.filter(
      ([name]) => name === "gemini-mcp-usage-scan",
    );
    expect(scanAlarmCreatesBefore).toHaveLength(1);
    expect(scanAlarmCreatesBefore[0][1]).toEqual({ delayInMinutes: 60, periodInMinutes: 60 });

    // Calling ensureUsageScanAlarm again must NOT reset the scheduled alarm
    await vm.runInContext(`ensureUsageScanAlarm()`, harness.context);
    const scanAlarmCreatesAfter = harness.alarmsCreate.mock.calls.filter(
      ([name]) => name === "gemini-mcp-usage-scan",
    );
    expect(scanAlarmCreatesAfter).toHaveLength(1);

    // Trigger 1st hourly alarm scan
    harness.fireAlarm("gemini-mcp-usage-scan");
    await new Promise((r) => setTimeout(r, 25));

    const state1 = await harness.sendPopupMessage({ type: "popup_get_state" });
    const mon1 = state1.usageMonitor as {
      authSlot: string;
      historyCount: number;
      lastError: string | null;
      latest: { windows: Array<{ percentUsed: number }> };
    };
    expect(mon1.authSlot).toBe("1");
    expect(mon1.historyCount).toBe(1);
    expect(mon1.lastError).toBeNull();
    expect(mon1.latest.windows[0].percentUsed).toBe(20);

    // Rapid manual scan 5 minutes later updates latest & replaces the same-hour sample (no spam duplicates)
    nowMs += 5 * 60_000;
    currentP5 = 0.25;
    const manualRes = await harness.sendPopupMessage({ type: "popup_scan_usage", forceRefresh: true });
    expect(manualRes.ok).toBe(true);
    const monManual = manualRes.usageMonitor as {
      historyCount: number;
      latest: { windows: Array<{ percentUsed: number }> };
    };
    expect(monManual.historyCount).toBe(1);
    expect(monManual.latest.windows[0].percentUsed).toBe(25);

    // 2nd hourly alarm scan 60 minutes later appends a second history entry
    nowMs += 60 * 60_000;
    currentP5 = 0.42;
    currentP7 = 0.34;
    harness.fireAlarm("gemini-mcp-usage-scan");
    await new Promise((r) => setTimeout(r, 25));

    const state2 = await harness.sendPopupMessage({ type: "popup_get_state" });
    const mon2 = state2.usageMonitor as { historyCount: number; latest: { windows: Array<{ percentUsed: number }> } };
    expect(mon2.historyCount).toBe(2);
    expect(mon2.latest.windows[0].percentUsed).toBe(42);

    // 3rd scan fails transiently -> preserves last good latest & history, sets lastError
    nowMs += 60 * 60_000;
    failNext = true;
    const failRes = await harness.sendPopupMessage({ type: "popup_scan_usage", forceRefresh: true });
    expect(failRes.ok).toBe(false);
    const monFail = failRes.usageMonitor as {
      historyCount: number;
      lastError: string | null;
      latest: { windows: Array<{ percentUsed: number }> };
    };
    expect(monFail.historyCount).toBe(2);
    expect(monFail.latest.windows[0].percentUsed).toBe(42);
    expect(monFail.lastError).toContain("HTTP 503");

    // History ring buffer enforces 168-entry cap
    failNext = false;
    await vm.runInContext(
      `(async () => {
        for (let i = 0; i < 175; i++) {
          await persistUsageScanOutcome("1", {
            ok: true,
            subscriptionTier: "GOOGLE_ONE_AI_ULTRA",
            fetchedAt: ${nowMs} + (i + 1) * 3600000,
            windows: [{ name: "5 hours", poolType: "GXU_FIVE_HOURLY", percentUsed: i % 100, percentUsedExact: i % 100, spanSeconds: 18000 }],
          }, { scannedAt: ${nowMs} + (i + 1) * 3600000, reason: "alarm" });
        }
      })()`,
      harness.context,
    );
    const monCapped = (await vm.runInContext(`buildUsageMonitorView("1")`, harness.context)) as {
      historyCount: number;
      recentHistory: unknown[];
    };
    expect(monCapped.historyCount).toBe(168);
    expect(monCapped.recentHistory).toHaveLength(24);
  });

  it("runs catch-up overdue scan on reconnect alarm only when bridge is enabled and >=1h elapsed", async () => {
    const source = await readWorkerSource();
    const baseMs = Date.parse("2026-12-09T10:00:00.000Z");
    let nowMs = baseMs;
    const prePopulated = {
      usageMonitorStore: {
        version: 1,
        scanIntervalMinutes: 60,
        bySlot: {
          "1": {
            authSlot: "1",
            lastScanAt: baseMs - 65 * 60_000, // 65m ago => overdue!
            lastSuccessAt: baseMs - 65 * 60_000,
            lastError: null,
            latest: null,
            history: [],
          },
        },
      },
    };

    // 1) When enabled=false -> must NOT fire overdue scan
    const disabledHarness = createBackgroundHarness({
      nowMs: () => nowMs,
      initialLocalStorage: { ...prePopulated, enabled: false },
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        type: "basic",
        text: async () => makeUsageResponse({ p5: 0.1, reset5: new Date(nowMs + 3_600_000).toISOString() }),
      }),
    });
    vm.runInContext(source, disabledHarness.context);
    await vm.runInContext(`maybeRunOverdueUsageScan()`, disabledHarness.context);
    expect(disabledHarness.fetchMock).not.toHaveBeenCalled();

    // 2) When enabled=true -> catches up immediately
    const enabledHarness = createBackgroundHarness({
      nowMs: () => nowMs,
      initialLocalStorage: { ...prePopulated, enabled: true },
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        type: "basic",
        text: async () => makeUsageResponse({ p5: 0.31, reset5: new Date(nowMs + 3_600_000).toISOString() }),
      }),
    });
    vm.runInContext(source, enabledHarness.context);
    await vm.runInContext(`maybeRunOverdueUsageScan()`, enabledHarness.context);
    expect(enabledHarness.fetchMock).toHaveBeenCalledTimes(1);
    const view = (await vm.runInContext(`buildUsageMonitorView("1")`, enabledHarness.context)) as {
      historyCount: number;
      latest: { windows: Array<{ percentUsed: number }> };
    };
    expect(view.historyCount).toBe(1);
    expect(view.latest.windows[0].percentUsed).toBe(31);
  });

  it("extracts getUsageInfo nested under if_can_see_usage_limits and merges multi-fragment pools", async () => {
    const source = await readWorkerSource();
    const nowMs = Date.parse("2026-12-09T12:00:00.000Z");
    const harness = createBackgroundHarness({
      nowMs: () => nowMs,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        type: "basic",
        text: async () =>
          `)]}'\n` +
          JSON.stringify([
            {
              data: {
                viewer: {
                  if_can_see_usage_limits: {
                    rpcs: {
                      getUsageInfo: {
                        subscriptionTier: "TIER2",
                        pools: [
                          {
                            poolType: "GXU_FIVE_HOURLY",
                            percentageUsed: 0.28,
                            gxu: { windowRefreshesAt: "2026-12-09T15:00:00.000Z" },
                          },
                          {
                            poolType: "GXU_WEEKLY",
                            percentageUsed: 0.415,
                            gxu: { windowRefreshesAt: "2026-12-12T12:00:00.000Z" },
                          },
                        ],
                      },
                    },
                  },
                },
              },
            },
          ]),
      }),
    });
    vm.runInContext(source, harness.context);

    const res = (await vm.runInContext(`handleRpcMethod("get_usage", { authUser: "1" })`, harness.context)) as {
      ok: boolean;
      subscriptionTier: string;
      windows: Array<{ poolType: string; percentUsedExact: number; pace: { expectedPercent: number } }>;
    };
    expect(res.ok).toBe(true);
    expect(res.subscriptionTier).toBe("TIER2");
    expect(res.windows).toHaveLength(2);
    expect(res.windows[0]).toMatchObject({ poolType: "GXU_FIVE_HOURLY", percentUsedExact: 28, pace: { expectedPercent: 40 } });
    expect(res.windows[1]).toMatchObject({ poolType: "GXU_WEEKLY", percentUsedExact: 41.5, pace: { expectedPercent: 57.1 } });
  });

  it("ignores Free (TIER0) slots, auto-discovers Ultra (TIER2) when authUser is blank, purges stale Free data, and only scans Ultra on later hourly alarms", async () => {
    const source = await readWorkerSource();
    let nowMs = Date.parse("2026-12-10T04:30:00.000Z");
    const fetchedSlots: string[] = [];

    const harness = createBackgroundHarness({
      nowMs: () => nowMs,
      initialLocalStorage: {
        authUser: "", // blank setting (legacy Chrome storage before local-config authUser backfill)
        usageMonitorStore: {
          version: 1,
          scanIntervalMinutes: 60,
          bySlot: {
            "0": {
              authSlot: "0",
              lastScanAt: nowMs - 60_000,
              lastSuccessAt: nowMs - 60_000,
              lastError: null,
              latest: {
                ok: true,
                subscriptionTier: "TIER0",
                windows: [{ name: "7 days", poolType: "GXU_WEEKLY", percentUsed: 5, spanSeconds: 604800 }],
                fetchedAt: nowMs - 60_000,
              },
              history: [],
            },
          },
        },
      },
      fetchImpl: async (url: string) => {
        const m = url.match(/\/u\/(\d+)\//);
        const slot = m ? m[1] : "0";
        fetchedSlots.push(slot);
        if (slot === "0" || slot === "2") {
          return {
            ok: true,
            status: 200,
            type: "basic",
            text: async () =>
              makeUsageResponse({
                tier: "TIER0",
                p5: 0,
                reset5: new Date(nowMs + 5 * 3_600_000).toISOString(),
                p7: 0.05,
                reset7: new Date(nowMs + 6 * 86_400_000).toISOString(),
              }),
          };
        }
        if (slot === "1") {
          return {
            ok: true,
            status: 200,
            type: "basic",
            text: async () =>
              makeUsageResponse({
                tier: "TIER2",
                p5: 0.14,
                reset5: new Date(nowMs + 2.5 * 3_600_000).toISOString(),
                p7: 0.222,
                reset7: new Date(nowMs + 5.1 * 86_400_000).toISOString(),
              }),
          };
        }
        return { ok: false, status: 401, type: "basic", text: async () => "Unauthorized" };
      },
    });
    vm.runInContext(source, harness.context);

    // Before scan: stale TIER0 Free data in storage must NOT be surfaced
    const initialState = await harness.sendPopupMessage({ type: "popup_get_state" });
    const initialMon = initialState.usageMonitor as { latest: unknown; isStale: boolean };
    expect(initialMon.latest).toBeNull();
    expect(initialMon.isStale).toBe(true);

    // Trigger scan: starts on slot 0 (TIER0 Free), automatically discovers slot 1 (TIER2 Ultra) and purges slot 0
    const scanRes = await harness.sendPopupMessage({ type: "popup_scan_usage", forceRefresh: true });
    expect(scanRes.ok).toBe(true);
    const mon = scanRes.usageMonitor as {
      authSlot: string;
      historyCount: number;
      latest: { subscriptionTier: string; windows: Array<{ percentUsed: number }> };
    };
    expect(mon.authSlot).toBe("1");
    expect(mon.latest.subscriptionTier).toBe("TIER2");
    expect(mon.latest.windows[0].percentUsed).toBe(14);
    expect(mon.historyCount).toBe(1);

    // Storage must contain ONLY slot 1 (Ultra), zero Free slots!
    const stored = harness.localStore.usageMonitorStore as {
      preferredPaidSlot: string;
      bySlot: Record<string, unknown>;
    };
    expect(stored.preferredPaidSlot).toBe("1");
    expect(Object.keys(stored.bySlot)).toEqual(["1"]);

    // Subsequent hourly alarm scans ONLY slot 1 (Ultra), zero requests to Free slots 0/2!
    fetchedSlots.length = 0;
    nowMs += 60 * 60_000;
    harness.fireAlarm("gemini-mcp-usage-scan");
    await new Promise((r) => setTimeout(r, 25));
    expect(fetchedSlots).toEqual(["1"]);

    // Direct MCP get_usage probe on Free slot 0 must NOT pollute usageMonitorStore
    await vm.runInContext(`handleRpcMethod("get_usage", { authUser: "0", forceRefresh: true })`, harness.context);
    const storedAfter = harness.localStore.usageMonitorStore as { bySlot: Record<string, unknown> };
    expect(Object.keys(storedAfter.bySlot)).toEqual(["1"]);
  });

  it("reports NO_PAID_ACCOUNT without storing Free data when all signed-in slots are Free (TIER0)", async () => {
    const source = await readWorkerSource();
    const nowMs = Date.parse("2026-12-10T04:30:00.000Z");
    const harness = createBackgroundHarness({
      nowMs: () => nowMs,
      initialLocalStorage: { authUser: "" },
      fetchImpl: async (url: string) => {
        const m = url.match(/\/u\/(\d+)\//);
        const slot = m ? m[1] : "0";
        if (slot === "0") {
          return {
            ok: true,
            status: 200,
            type: "basic",
            text: async () =>
              makeUsageResponse({
                tier: "TIER0",
                p5: 0,
                reset5: new Date(nowMs + 5 * 3_600_000).toISOString(),
              }),
          };
        }
        return { ok: false, status: 401, type: "basic", text: async () => "Unauthorized" };
      },
    });
    vm.runInContext(source, harness.context);

    const scanRes = await harness.sendPopupMessage({ type: "popup_scan_usage", forceRefresh: true });
    expect(scanRes.ok).toBe(false);
    expect(scanRes.error).toBe("NO_PAID_ACCOUNT");
    const mon = scanRes.usageMonitor as { latest: unknown; lastError: string | null };
    expect(mon.latest).toBeNull();
    expect(mon.lastError).toBe("NO_PAID_ACCOUNT");
  });

  it("discovers and switches between multiple paid accounts via scanAll, refreshes all known paid slots on alarm, and persists authUserPool", async () => {
    const source = await readWorkerSource();
    let nowMs = Date.parse("2026-12-10T10:00:00.000Z");
    const fetchedSlots: string[] = [];

    const harness = createBackgroundHarness({
      nowMs: () => nowMs,
      initialLocalStorage: { authUser: "", authUserPool: ["0", "2"] },
      fetchImpl: async (url: string) => {
        const m = url.match(/\/u\/(\d+)\//);
        const slot = m ? m[1] : "0";
        fetchedSlots.push(slot);
        if (slot === "0") {
          return {
            ok: true,
            status: 200,
            type: "basic",
            text: async () =>
              makeUsageResponse({
                tier: "TIER2",
                p5: 0.12,
                reset5: new Date(nowMs + 4 * 3_600_000).toISOString(),
                p7: 0.2,
                reset7: new Date(nowMs + 5 * 86_400_000).toISOString(),
              }),
          };
        }
        if (slot === "1") {
          return {
            ok: true,
            status: 200,
            type: "basic",
            text: async () => makeUsageResponse({ tier: "TIER0", p5: 0 }),
          };
        }
        if (slot === "2") {
          return {
            ok: true,
            status: 200,
            type: "basic",
            text: async () =>
              makeUsageResponse({
                tier: "TIER1",
                p5: 0.45,
                reset5: new Date(nowMs + 3 * 3_600_000).toISOString(),
                p7: 0.35,
                reset7: new Date(nowMs + 4 * 86_400_000).toISOString(),
              }),
          };
        }
        return { ok: false, status: 401, type: "basic", text: async () => "Unauthorized" };
      },
    });
    vm.runInContext(source, harness.context);

    // 1. scanAll discovers BOTH slot 0 (TIER2) and slot 2 (TIER1), ignoring slot 1 (TIER0)
    const scanRes = await harness.sendPopupMessage({
      type: "popup_scan_usage",
      forceRefresh: true,
      scanAll: true,
    });
    expect(scanRes.ok).toBe(true);
    const mon = scanRes.usageMonitor as {
      authSlot: string;
      paidSlots: Array<{ authSlot: string; tier: string }>;
      slotsSummary: Array<{ authSlot: string; subscriptionTier: string; fiveHourUsed: number; isSelected: boolean }>;
    };
    expect(mon.authSlot).toBe("0");
    expect(mon.paidSlots.map((p) => p.authSlot)).toEqual(["0", "2"]);
    expect(mon.slotsSummary).toEqual([
      expect.objectContaining({ authSlot: "0", subscriptionTier: "TIER2", fiveHourUsed: 12, isSelected: true }),
      expect.objectContaining({ authSlot: "2", subscriptionTier: "TIER1", fiveHourUsed: 45, isSelected: false }),
    ]);

    // 2. Switching popup view to slot 2 returns slot 2 data with slotsSummary preserved
    const state2 = await harness.sendPopupMessage({ type: "popup_get_state", authUser: "2" });
    const mon2 = state2.usageMonitor as {
      authSlot: string;
      latest: { subscriptionTier: string; windows: Array<{ percentUsed: number }> };
      slotsSummary: Array<{ authSlot: string; isSelected: boolean }>;
    };
    expect(mon2.authSlot).toBe("2");
    expect(mon2.latest.subscriptionTier).toBe("TIER1");
    expect(mon2.latest.windows[0].percentUsed).toBe(45);
    expect(mon2.slotsSummary.find((s) => s.authSlot === "2")?.isSelected).toBe(true);

    // 3. Hourly alarm refreshes BOTH known paid slots (0 & 2) with zero Free-slot requests!
    fetchedSlots.length = 0;
    nowMs += 60 * 60_000;
    harness.fireAlarm("gemini-mcp-usage-scan");
    await new Promise((r) => setTimeout(r, 30));
    expect(fetchedSlots.sort()).toEqual(["0", "2"]);

    // 4. Saving settings persists authUserPool
    const saveRes = await harness.sendPopupMessage({
      type: "popup_save_settings",
      enabled: false,
      port: 17321,
      authUser: "0",
      authUserPool: ["0", "2", "3"],
      token: "",
    });
    expect(saveRes.ok).toBe(true);
    expect(harness.localStore.authUserPool).toEqual(["0", "2", "3"]);
  });

  it("deduplicates Google fallback phantom clones (/u/2,/u/3,/u/4 mirroring /u/0) and toggles primary slot", async () => {
    const source = await readWorkerSource();
    const nowMs = Date.parse("2026-12-14T08:40:00.000Z");
    const slot0Reset5 = "2026-12-14T13:28:33.111Z";
    const slot0Reset7 = "2026-12-15T08:28:33.111Z";
    const slot1Reset5 = "2026-12-14T13:33:30.151Z";
    const slot1Reset7 = "2026-12-19T09:33:30.151Z";

    const harness = createBackgroundHarness({
      nowMs: () => nowMs,
      initialLocalStorage: { authUser: "0" },
      fetchImpl: async (url: string) => {
        const m = url.match(/\/u\/(\d+)\//);
        const slot = m ? m[1] : "0";
        if (slot === "1") {
          return {
            ok: true,
            status: 200,
            type: "basic",
            text: async () =>
              makeUsageResponse({
                tier: "TIER2",
                p5: 0,
                reset5: slot1Reset5,
                p7: 0.004,
                reset7: slot1Reset7,
              }),
          };
        }
        // Slots 0, 2, 3, 4 all return slot 0's exact fallback response!
        return {
          ok: true,
          status: 200,
          type: "basic",
          text: async () =>
            makeUsageResponse({
              tier: "TIER2",
              p5: 0.03,
              reset5: slot0Reset5,
              p7: 0.533,
              reset7: slot0Reset7,
            }),
        };
      },
    });
    vm.runInContext(source, harness.context);

    const scanRes = await harness.sendPopupMessage({
      type: "popup_scan_usage",
      forceRefresh: true,
      scanAll: true,
    });
    expect(scanRes.ok).toBe(true);
    const mon = scanRes.usageMonitor as {
      paidSlots: Array<{ authSlot: string }>;
      slotsSummary: Array<{ authSlot: string; isPrimary: boolean }>;
      primarySlot: string | null;
      routingMode: string;
    };
    // Phantom clones 2, 3, 4 MUST be eliminated — only real accounts 0 and 1 remain!
    expect(mon.paidSlots.map((p) => p.authSlot)).toEqual(["0", "1"]);
    expect(mon.slotsSummary.map((s) => s.authSlot)).toEqual(["0", "1"]);
    expect(mon.primarySlot).toBeNull();
    expect(mon.routingMode).toBe("quota_proportional");

    // Set primary slot = "1"
    const setRes = await harness.sendPopupMessage({
      type: "popup_set_primary_slot",
      primarySlot: "1",
      viewSlot: "1",
    });
    expect(setRes.ok).toBe(true);
    expect(setRes.primarySlot).toBe("1");
    expect(setRes.routingMode).toBe("primary");
    expect(harness.localStore.primarySlot).toBe("1");

    // Clear primary slot -> returns to quota_proportional
    const clearRes = await harness.sendPopupMessage({
      type: "popup_set_primary_slot",
      primarySlot: "",
      viewSlot: "1",
    });
    expect(clearRes.ok).toBe(true);
    expect(clearRes.primarySlot).toBeNull();
    expect(clearRes.routingMode).toBe("quota_proportional");
    expect(harness.localStore.primarySlot).toBe("");
  });
});
