import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JobManager } from "../src/core/job-manager.js";
import { SessionStore } from "../src/core/session-store.js";
import { SlotCapabilityRouter } from "../src/core/slot-capabilities.js";
import type { GeminiDriver } from "../src/drivers/types.js";
import type { UsageSnapshot } from "../src/types.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    await rm(d, { recursive: true, force: true }).catch(() => {});
  }
});

async function makeStore(): Promise<SessionStore> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gemini-slot-cap-"));
  tempDirs.push(dir);
  return new SessionStore(path.join(dir, "sessions.json"));
}

function makeUsage(tier: string | null, fiveHourUsed = 10, ok = true, error?: string): UsageSnapshot {
  if (!ok) {
    return { ok: false, windows: [], fetchedAt: Date.now(), error: error || "Google session is not signed in or expired in Chrome." };
  }
  return {
    ok: true,
    subscriptionTier: tier,
    windows: [
      { name: "5 hours", poolType: "GXU_FIVE_HOURLY", percentUsed: fiveHourUsed, spanSeconds: 18000 },
      { name: "7 days", poolType: "GXU_WEEKLY", percentUsed: 15, spanSeconds: 604800 },
    ],
    fetchedAt: Date.now(),
  };
}

describe("SlotCapabilityRouter & JobManager auto-detection of unsupported accounts", () => {
  it.each([
    ["temporary", "Model switcher menu overlay did not open.", true],
    ["session", "select_model timed out", true],
    ["session", 'Model "4 Neon" is currently disabled/unavailable in Gemini App.', false],
  ] as const)("keeps Neon availability accurate after %s selection error: %s", async (isolation, error, usable) => {
    const selectModel = vi.fn().mockRejectedValueOnce(new Error(error));
    const fastGenerate = vi.fn(async () => ({
      text: "verified", reportedModel: "4 Neon High", authUser: "1",
      conversationId: null, temporaryActive: true, url: "https://gemini.google.com/u/1/app",
    }));
    const driver = {
      connectionMode: "extension",
      config: { appUrl: "https://gemini.google.com/app", authUserPool: ["0","1"], quiescenceMs: 50 },
      getUsage: async () => makeUsage("TIER2"),
      ensureReady: async () => {},
      startNewChat: async () => ({ temporaryActive: false }),
      inspectSession: async () => ({ status: "ready", url: "https://gemini.google.com/u/1/app",
        conversationId: null, currentModel: "4 Carbon", temporaryActive: false }),
      selectModel,
    };
    const manager = new JobManager(driver as unknown as GeminiDriver, await makeStore());
    const ask = { authUser: "1", prompt: "check model", model: "Neon", wait: true };
    try {
      await expect(manager.submitAsk({ ...ask, isolation })).rejects.toThrow(error);
      Object.assign(driver, { fastGenerate });
      const result = await manager.submitAsk(ask);
      expect(result.ok).toBe(usable);
      expect(fastGenerate).toHaveBeenCalledTimes(usable ? 1 : 0);
      const slot = (await manager.getAccountCapabilities()).find(s => s.authUser === "1");
      expect(slot?.unavailableModels ?? []).toEqual(usable ? [] : ["neon"]);
      if (!usable) expect(result.job?.error).toContain("explicitly disabled");
    } finally { manager.dispose(); }
  });

  it("rejects lower-tier Neon output and confines the penalty to the reporting slot", async () => {
    const driver = {
      connectionMode: "extension",
      config: { appUrl: "https://gemini.google.com/app", authUserPool: ["0","1"], quiescenceMs: 50 },
      getUsage: async () => makeUsage("TIER2"),
      fastGenerate: vi.fn(async ({authUser}: {authUser: string}) => ({
        text: "answer", reportedModel: authUser === "1" ? "Everyday help" : "4 Neon High",
        modelDowngraded: false, authUser, conversationId: null, temporaryActive: true,
        url: "https://gemini.google.com/app",
      })),
    };
    const manager = new JobManager(driver as unknown as GeminiDriver, await makeStore());
    const ask = { authUser: "1", prompt: "check model", model: "Neon", wait: true };
    try {
      const first = await manager.submitAsk(ask);
      expect(first.job?.error).toContain("MODEL_MISMATCH");
      expect(first.job?.response).toBeUndefined();
      const blocked = await manager.submitAsk(ask);
      expect(blocked.job?.error).toContain("Neon -> Everyday help");
      const other = await manager.submitAsk({...ask,authUser:"0"});
      expect(other.ok).toBe(true);
      expect(driver.fastGenerate).toHaveBeenCalledTimes(2);
    } finally { manager.dispose(); }
  });

  it("skips TIER0 slot in authUserPool and routes Carbon/Neon strictly to TIER2", async () => {
    const seen: Array<string | undefined> = [];
    const manager = new JobManager(
      {
        connectionMode: "extension",
        config: {
          appUrl: "https://gemini.google.com/app",
          quiescenceMs: 50,
          authUserPool: ["0", "1"],
        },
        getUsage: vi.fn(async ({ authUser }: { authUser?: string }) => {
          if (authUser === "0") return makeUsage("TIER0", 5);
          if (authUser === "1") return makeUsage("TIER2", 12);
          return makeUsage(null, 0, false);
        }),
        fastGenerate: vi.fn(async (params: { authUser?: string }) => {
          seen.push(params.authUser);
          return {
            text: "ok",
            requestedModel: "Carbon",
            reportedModel: "4 Carbon",
            conversationId: null,
            remoteConversationId: "cid_1",
            authUser: params.authUser ?? "1",
            temporaryActive: true,
            url: "https://gemini.google.com/u/1/app",
          };
        }),
        deleteConversations: vi.fn(async (ids: string[]) => ({ deleted: ids, failed: [] })),
      } as unknown as GeminiDriver,
      await makeStore(),
    );

    try {
      for (let i = 0; i < 3; i++) {
        const res = await manager.submitAsk({ prompt: `q${i}`, model: "Carbon", wait: true });
        expect(res.ok).toBe(true);
      }
      expect(seen).toEqual(["1", "1", "1"]);
    } finally {
      manager.dispose();
    }
  });

  it("auto-discovers a healthy TIER2 account even when configured slot is TIER0", async () => {
    const seen: Array<string | undefined> = [];
    const manager = new JobManager(
      {
        connectionMode: "extension",
        config: {
          appUrl: "https://gemini.google.com/u/0/app",
          quiescenceMs: 50,
          authUser: "0",
        },
        getUsage: vi.fn(async ({ authUser }: { authUser?: string }) => {
          if (authUser === "0") return makeUsage("TIER0", 3);
          if (authUser === "1") return makeUsage("TIER2", 20);
          return makeUsage(null, 0, false);
        }),
        fastGenerate: vi.fn(async (params: { authUser?: string }) => {
          seen.push(params.authUser);
          return {
            text: "discovered",
            requestedModel: "Neon",
            reportedModel: "4 Neon",
            conversationId: null,
            remoteConversationId: "cid_2",
            authUser: params.authUser ?? "1",
            temporaryActive: true,
            url: "https://gemini.google.com/u/1/app",
          };
        }),
        deleteConversations: vi.fn(async (ids: string[]) => ({ deleted: ids, failed: [] })),
      } as unknown as GeminiDriver,
      await makeStore(),
    );

    try {
      const res = await manager.submitAsk({ prompt: "hello", model: "Neon", wait: true });
      expect(res.ok).toBe(true);
      expect(seen).toEqual(["1"]);
    } finally {
      manager.dispose();
    }
  });

  it("blocks explicit TIER0 slot for Carbon without sending request, but allows Hydrogen", async () => {
    const fastGenerate = vi.fn(async (params: { authUser?: string; model?: string }) => ({
      text: "basic ok",
      requestedModel: params.model ?? "Hydrogen",
      reportedModel: "4 Hydrogen",
      conversationId: null,
      remoteConversationId: "cid_h",
      authUser: params.authUser ?? "0",
      temporaryActive: true,
      url: "https://gemini.google.com/app",
    }));

    const manager = new JobManager(
      {
        connectionMode: "extension",
        config: {
          appUrl: "https://gemini.google.com/app",
          quiescenceMs: 50,
          authUserPool: ["0", "1"],
        },
        getUsage: vi.fn(async ({ authUser }: { authUser?: string }) => {
          if (authUser === "0") return makeUsage("TIER0", 5);
          if (authUser === "1") return makeUsage("TIER2", 10);
          return makeUsage(null, 0, false);
        }),
        fastGenerate,
        deleteConversations: vi.fn(async (ids: string[]) => ({ deleted: ids, failed: [] })),
      } as unknown as GeminiDriver,
      await makeStore(),
    );

    try {
      const blocked = await manager.submitAsk({ prompt: "carbon on tier0", authUser: "0", model: "Carbon", wait: true });
      expect(blocked.ok).toBe(false);
      expect(blocked.job?.status).toBe("quota_limited");
      expect(blocked.job?.error).toContain("UNSUPPORTED_ACCOUNT_MODEL");
      expect(blocked.job?.error).toContain('Eligible slots for "Carbon": [1]');
      expect(fastGenerate).toHaveBeenCalledTimes(0);

      const allowed = await manager.submitAsk({ prompt: "hydrogen on tier0", authUser: "0", model: "Hydrogen", wait: true });
      expect(allowed.ok).toBe(true);
      expect(fastGenerate).toHaveBeenCalledTimes(1);
    } finally {
      manager.dispose();
    }
  });

  it("blocks advanced request cleanly when all signed-in accounts are TIER0", async () => {
    const fastGenerate = vi.fn();
    const manager = new JobManager(
      {
        connectionMode: "extension",
        config: {
          appUrl: "https://gemini.google.com/app",
          quiescenceMs: 50,
          authUserPool: ["0", "1"],
        },
        getUsage: vi.fn(async ({ authUser }: { authUser?: string }) => {
          if (authUser === "0" || authUser === "1") return makeUsage("TIER0", 2);
          return makeUsage(null, 0, false);
        }),
        fastGenerate,
      } as unknown as GeminiDriver,
      await makeStore(),
    );

    try {
      const res = await manager.submitAsk({ prompt: "need carbon", model: "Carbon", wait: true });
      expect(res.ok).toBe(false);
      expect(res.job?.status).toBe("quota_limited");
      expect(res.job?.error).toContain("UNSUPPORTED_ACCOUNT_MODEL");
      expect(fastGenerate).toHaveBeenCalledTimes(0);
    } finally {
      manager.dispose();
    }
  });

  it("detects runtime modelDowngraded, reroutes once to healthy slot, and remembers degraded slot", async () => {
    const seen: Array<string | undefined> = [];
    const deleted: Array<{ ids: string[]; authUser?: string }> = [];
    const manager = new JobManager(
      {
        connectionMode: "extension",
        config: {
          appUrl: "https://gemini.google.com/app",
          quiescenceMs: 50,
          authUserPool: ["0", "1"],
        },
        getUsage: vi.fn(async ({ authUser }: { authUser?: string }) => {
          // Simulate stale TIER2 cache on slot 0 while slot 1 is truly healthy
          if (authUser === "0") return makeUsage("TIER2", 5);
          if (authUser === "1") return makeUsage("TIER2", 25);
          return makeUsage(null, 0, false);
        }),
        fastGenerate: vi.fn(async (params: { authUser?: string }) => {
          seen.push(params.authUser);
          if (params.authUser === "0") {
            return {
              text: "downgraded reply",
              requestedModel: "Carbon",
              reportedModel: "4 Hydrogen",
              modelDowngraded: true,
              conversationId: null,
              remoteConversationId: "cid_downgraded_0",
              authUser: "0",
              temporaryActive: true,
              url: "https://gemini.google.com/app",
            };
          }
          return {
            text: "true carbon reply",
            requestedModel: "Carbon",
            reportedModel: "4 Carbon",
            conversationId: null,
            remoteConversationId: "cid_healthy_1",
            authUser: "1",
            temporaryActive: true,
            url: "https://gemini.google.com/u/1/app",
          };
        }),
        deleteConversations: vi.fn(async (ids: string[], opts?: { authUser?: string }) => {
          deleted.push({ ids, authUser: opts?.authUser });
          return { deleted: ids, failed: [] };
        }),
      } as unknown as GeminiDriver,
      await makeStore(),
    );

    try {
      // First request hits slot 0 (lower 5h usage), gets downgraded -> auto-retries on slot 1!
      const res1 = await manager.submitAsk({ prompt: "first", model: "Carbon", wait: true });
      expect(res1.ok).toBe(true);
      expect(res1.job?.modelDowngraded).toBeFalsy();
      expect(res1.job?.session.currentModel).toBe("4 Carbon");
      expect(res1.job?.response?.markdown).toContain("true carbon reply");
      expect(seen).toEqual(["0", "1"]);
      expect(deleted).toContainEqual({ ids: ["cid_downgraded_0"], authUser: "0" });

      // Second request remembers slot 0 is degraded -> goes directly to slot 1!
      const res2 = await manager.submitAsk({ prompt: "second", model: "Carbon", wait: true });
      expect(res2.ok).toBe(true);
      expect(seen).toEqual(["0", "1", "1"]);
    } finally {
      manager.dispose();
    }
  });

  it("verifies requested model against each account's actual listModels catalog (even on TIER1/TIER2)", async () => {
    const seen: Array<{ authUser?: string; model?: string }> = [];
    const manager = new JobManager(
      {
        connectionMode: "extension",
        config: {
          appUrl: "https://gemini.google.com/app",
          quiescenceMs: 50,
          authUserPool: ["0", "1"],
        },
        getUsage: vi.fn(async ({ authUser }: { authUser?: string }) => {
          if (authUser === "0") return makeUsage("TIER1", 5);
          if (authUser === "1") return makeUsage("TIER2", 20);
          return makeUsage(null, 0, false);
        }),
        listModels: vi.fn(async (opts?: { authUser?: string }) => {
          if (opts?.authUser === "0") {
            return {
              currentModel: null,
              models: [
                { label: "4 Neon", description: "Deeper analysis", selected: false, disabled: false },
                { label: "4 Hydrogen", description: "Everyday help", selected: false, disabled: false },
              ],
            };
          }
          return {
            currentModel: null,
            models: [
              { label: "4 Carbon", description: "Code & complex", selected: false, disabled: false },
              { label: "4 Neon", description: "Deeper analysis", selected: false, disabled: false },
              { label: "4 Hydrogen", description: "Everyday help", selected: false, disabled: false },
            ],
          };
        }),
        fastGenerate: vi.fn(async (params: { authUser?: string; model?: string }) => {
          seen.push({ authUser: params.authUser, model: params.model });
          return {
            text: "ok",
            requestedModel: params.model ?? "Carbon",
            reportedModel: params.model === "Neon" ? "4 Neon" : "4 Carbon",
            conversationId: null,
            remoteConversationId: "cid_cat",
            authUser: params.authUser ?? "1",
            temporaryActive: true,
            url: `https://gemini.google.com/u/${params.authUser ?? "1"}/app`,
          };
        }),
        deleteConversations: vi.fn(async (ids: string[]) => ({ deleted: ids, failed: [] })),
      } as unknown as GeminiDriver,
      await makeStore(),
    );

    try {
      // Explicit Carbon on slot 0 (which lacks Carbon in its catalog) must be blocked locally
      const blocked = await manager.submitAsk({ prompt: "c0", authUser: "0", model: "Carbon", wait: true });
      expect(blocked.ok).toBe(false);
      expect(blocked.job?.error).toContain("UNSUPPORTED_ACCOUNT_MODEL");
      expect(blocked.job?.error).toContain("not found in slot 0 catalog");
      expect(seen).toEqual([]);

      // Auto-routed Carbon picks slot 1 (only slot with Carbon)
      const autoCarbon = await manager.submitAsk({ prompt: "c-auto", model: "Carbon", wait: true });
      expect(autoCarbon.ok).toBe(true);
      expect(seen).toEqual([{ authUser: "1", model: "Carbon" }]);

      // Explicit Neon on slot 0 succeeds because slot 0's catalog includes 4 Neon
      const neon0 = await manager.submitAsk({ prompt: "n0", authUser: "0", model: "Neon", wait: true });
      expect(neon0.ok).toBe(true);
      expect(seen).toEqual([
        { authUser: "1", model: "Carbon" },
        { authUser: "0", model: "Neon" },
      ]);
    } finally {
      manager.dispose();
    }
  });

  it("propagates resolved authUser to DOM fallback ensureReady/startNewChat before selectModel", async () => {
    const ensureReadyCalls: Array<string | undefined> = [];
    const startNewChatCalls: Array<string | undefined> = [];
    const selectModelCalls: string[] = [];

    const manager = new JobManager(
      {
        connectionMode: "extension",
        config: {
          appUrl: "https://gemini.google.com/app",
          quiescenceMs: 50,
          authUserPool: ["0", "1"],
        },
        getUsage: vi.fn(async ({ authUser }: { authUser?: string }) => {
          if (authUser === "0") return makeUsage("TIER0", 5);
          if (authUser === "1") return makeUsage("TIER2", 15);
          return makeUsage(null, 0, false);
        }),
        ensureReady: vi.fn(async (opts?: { authUser?: string }) => {
          ensureReadyCalls.push(opts?.authUser);
        }),
        inspectSession: vi.fn(async () => ({
          status: "ready",
          url: "https://gemini.google.com/u/1/app",
          conversationId: null,
          title: null,
          currentModel: "4 Carbon",
          temporaryActive: false,
          connectionMode: "extension",
        })),
        startNewChat: vi.fn(async (opts?: { authUser?: string }) => {
          startNewChatCalls.push(opts?.authUser);
          return { temporaryActive: false };
        }),
        selectModel: vi.fn(async (model: string) => {
          selectModelCalls.push(model);
          return { previousModel: "4 Hydrogen", selectedModel: "4 Carbon" };
        }),
        setFeature: vi.fn(async () => ({})),
        submitPrompt: vi.fn(async () => ({
          prevUserCount: 0,
          prevResponseCount: 0,
          prevLastResponseHtmlLength: 0,
        })),
        pollTurnState: vi.fn(async () => ({
          session: {
            status: "ready",
            url: "https://gemini.google.com/u/1/app/domcid1",
            conversationId: "domcid1",
            title: "t",
            currentModel: "4 Carbon",
            temporaryActive: false,
            connectionMode: "extension",
          },
          probe: { userCount: 1, responseCount: 1, lastResponseHtmlLength: 50, stopButtonVisible: false },
        })),
        extractRawTurn: vi.fn(async () => ({
          html: "<p>canvas output</p>",
          plainText: "canvas output",
          codeBlocks: [],
          sources: [],
          images: [],
        })),
        deleteConversations: vi.fn(async (ids: string[]) => ({ deleted: ids, failed: [] })),
      } as unknown as GeminiDriver,
      await makeStore(),
    );

    try {
      const res = await manager.submitAsk({
        prompt: "build canvas",
        model: "Carbon",
        feature: "canvas",
        wait: false,
      });
      expect(res.ok).toBe(true);
      expect(ensureReadyCalls).toEqual(["1"]);
      expect(startNewChatCalls).toEqual(["1"]);
      expect(selectModelCalls).toEqual(["Carbon"]);
    } finally {
      manager.dispose();
    }
  });

  it("matches real Gemini Web otAQ7b display names (Auto / Everyday help / Deeper analysis / Code & complex work)", async () => {
    const manager = new JobManager(
      {
        connectionMode: "extension",
        config: {
          appUrl: "https://gemini.google.com/app",
          quiescenceMs: 50,
          authUserPool: ["0", "1"],
        },
        getUsage: vi.fn(async ({ authUser }: { authUser?: string }) => {
          if (authUser === "0") return makeUsage("TIER0", 11);
          if (authUser === "1") return makeUsage("TIER2", 13);
          return makeUsage(null, 0, false);
        }),
        listModels: vi.fn(async (opts?: { authUser?: string }) => {
          if (opts?.authUser === "0") {
            return {
              currentModel: null,
              models: [{ label: "Auto", selected: false, disabled: false }],
            };
          }
          return {
            currentModel: null,
            models: [
              { label: "Auto", selected: false, disabled: false },
              { label: "Everyday help", selected: false, disabled: false },
              { label: "Deeper analysis", selected: false, disabled: false },
              { label: "Code & complex work", selected: false, disabled: false },
            ],
          };
        }),
      } as unknown as GeminiDriver,
      await makeStore(),
    );

    try {
      const summaries = await manager.getAccountCapabilities({ includeDiscovery: true });
      const s0 = summaries.find((s) => s.authUser === "0");
      const s1 = summaries.find((s) => s.authUser === "1");
      expect(s0?.supportsAdvancedModels).toBe(false);
      expect(s0?.models).toEqual(["Auto"]);
      expect(s1?.supportsAdvancedModels).toBe(true);
      expect(s1?.maxSupportedRank).toBe(3);
      expect(s1?.models).toEqual(["Auto", "Everyday help", "Deeper analysis", "Code & complex work"]);
    } finally {
      manager.dispose();
    }
  });

  it("falls back to listModels catalog when getUsage fails with ViewerRpcs schema error and caches cooldown", async () => {
    const getUsage = vi.fn(async () => ({
      authUser: "1",
      ok: false,
      windows: [],
      fetchedAt: Date.now(),
      error: "Gemini rejected usage query: field does not exist: ViewerRpcs.getUserStatus",
    }));
    const listModels = vi.fn(async () => ({
      currentModel: null,
      models: [
        { label: "4 Carbon", description: "Code & complex", selected: false, disabled: false },
        { label: "4 Neon", description: "Deeper analysis", selected: false, disabled: false },
      ],
    }));
    const manager = new JobManager(
      {
        connectionMode: "extension",
        config: {
          appUrl: "https://gemini.google.com/u/1/app",
          quiescenceMs: 50,
          authUser: "1",
          authUserPool: ["1"],
        },
        getUsage,
        listModels,
        fastGenerate: vi.fn(async () => ({
          text: "ok",
          requestedModel: "Carbon",
          reportedModel: "4 Carbon",
          conversationId: null,
          remoteConversationId: "cid_fallback",
          authUser: "1",
          temporaryActive: true,
          url: "https://gemini.google.com/u/1/app",
        })),
      } as unknown as GeminiDriver,
      await makeStore(),
    );

    try {
      const summaries = await manager.getAccountCapabilities();
      expect(summaries).toHaveLength(1);
      expect(summaries[0]).toMatchObject({
        authUser: "1",
        signedIn: true,
        supportsAdvancedModels: true,
        maxSupportedRank: 3,
        models: ["4 Carbon", "4 Neon"],
      });
      // Subsequent ask reuses cached capability and never retries broken getUsage RPC
      const res = await manager.submitAsk({ prompt: "hello", model: "Carbon", wait: true });
      expect(res.ok).toBe(true);
      expect(getUsage).toHaveBeenCalledTimes(1);
      expect(listModels).toHaveBeenCalledTimes(1);
    } finally {
      manager.dispose();
    }
  });

  it("drops stale probe commits after invalidateAll and preserves concurrent downgrades during listModels", async () => {
    let releaseStaleUsage!: () => void;
    let releaseListModels!: () => void;
    let usageCalls = 0;
    let listModelCalls = 0;
    const getUsage = vi.fn(async (opts?: { authUser?: string }) => {
      if (opts?.authUser && opts.authUser !== "1") {
        return {
          authUser: opts.authUser,
          ok: false,
          windows: [],
          fetchedAt: Date.now(),
          error: "NEEDS_LOGIN: not signed in",
        };
      }
      usageCalls += 1;
      if (usageCalls === 1) {
        await new Promise<void>((resolve) => {
          releaseStaleUsage = resolve;
        });
      }
      return {
        authUser: "1",
        ok: true,
        subscriptionTier: "GOOGLE_AI_ULTRA",
        windows: [],
        fetchedAt: Date.now(),
      };
    });
    const listModels = vi.fn(async () => {
      listModelCalls += 1;
      if (listModelCalls === 1) {
        await new Promise<void>((resolve) => {
          releaseListModels = resolve;
        });
      }
      return {
        currentModel: null,
        models: [
          { label: "4 Carbon", description: "Code", selected: false, disabled: false },
          { label: "4 Neon", description: "Analysis", selected: false, disabled: false },
        ],
      };
    });

    const router = new SlotCapabilityRouter(
      {
        connectionMode: "extension",
        config: {
          appUrl: "https://gemini.google.com/u/1/app",
          quiescenceMs: 50,
          authUser: "1",
          authUserPool: ["1"],
        },
        getUsage,
        listModels,
      } as unknown as GeminiDriver,
      () => 0,
      () => 0,
    );

    // 1. Start probe, then invalidateAll before it resolves -> stale result must NOT repopulate cache
    const staleProbe = router.probeSlot("1", true);
    router.invalidateAll();
    releaseStaleUsage();
    const staleRes = await staleProbe;
    expect(staleRes).toBeNull();

    // 2. Subsequent non-forced probe must miss cache (calls getUsage again); while awaiting listModels,
    // recordModelUnavailable runs and must be preserved when the probe commits.
    const liveProbe = router.probeSlot("1", false);
    await new Promise((r) => setTimeout(r, 10));
    expect(getUsage).toHaveBeenCalledTimes(2);
    router.recordModelUnavailable("1", "Carbon");
    releaseListModels();
    const liveRes = await liveProbe;
    expect(liveRes?.unsupportedModels?.has("carbon")).toBe(true);
    const decision = await router.resolveSlotForAsk({ model: "Carbon" });
    expect(decision.blockedReason).toContain("UNSUPPORTED_ACCOUNT_MODEL");
  });

  it("marks slot signedIn=false when listModels returns needs_login gateSnapshot or fastGenerate throws NEEDS_LOGIN, failing over cleanly", async () => {
    const seen: Array<string | undefined> = [];
    const manager = new JobManager(
      {
        connectionMode: "extension",
        config: {
          appUrl: "https://gemini.google.com/app",
          quiescenceMs: 50,
          authUserPool: ["0", "2"],
        },
        // Simulate Google multi-login redirect where getUsage("2") returns cached default TIER2
        getUsage: vi.fn(async () => makeUsage("TIER2", 5)),
        listModels: vi.fn(async ({ authUser }: { authUser?: string }) => {
          if (authUser === "2") {
            return {
              currentModel: null,
              models: [],
              gateSnapshot: {
                status: "needs_login" as const,
                url: "https://gemini.google.com/u/2/app",
                conversationId: null,
                title: null,
                currentModel: null,
                connectionMode: "extension" as const,
                actionRequired: "Google session is not signed in or expired in Chrome.",
              },
            };
          }
          return {
            currentModel: "4 Carbon",
            models: [{ label: "4 Carbon", selected: true, disabled: false }],
          };
        }),
        fastGenerate: vi.fn(async (params: { authUser?: string }) => {
          seen.push(params.authUser);
          if (params.authUser === "2") {
            throw new Error("NEEDS_LOGIN: Google session is not signed in or expired in Chrome.");
          }
          return {
            text: "healthy-slot-0",
            requestedModel: "Carbon",
            reportedModel: "4 Carbon",
            conversationId: null,
            remoteConversationId: "cid_ok",
            authUser: params.authUser ?? "0",
            temporaryActive: true,
            url: "https://gemini.google.com/u/0/app",
          };
        }),
        deleteConversations: vi.fn(async (ids: string[]) => ({ deleted: ids, failed: [] })),
      } as unknown as GeminiDriver,
      await makeStore(),
    );

    try {
      for (let i = 0; i < 3; i++) {
        const res = await manager.submitAsk({ prompt: `ask-${i}`, model: "Carbon", wait: true });
        expect(res.ok).toBe(true);
      }
      expect(seen).toEqual(["0", "0", "0"]);
    } finally {
      manager.dispose();
    }
  });

  it("invalidates in-flight probeSlot when recordSlotSignedOut fires concurrently so signed-out slots cannot resurrect", async () => {
    let resolveUsage!: (val: UsageSnapshot) => void;
    const router = new SlotCapabilityRouter(
      {
        config: { appUrl: "https://gemini.google.com/app", authUserPool: ["0"] },
        getUsage: vi.fn(
          () =>
            new Promise<UsageSnapshot>((resolve) => {
              resolveUsage = resolve;
            }),
        ),
        listModels: vi.fn(async () => ({
          currentModel: null,
          models: [{ label: "4 Carbon", description: "Code", selected: false, disabled: false }],
        })),
      } as unknown as GeminiDriver,
      () => 0,
      () => 0,
    );

    const inflight = router.probeSlot("0", true);
    router.recordSlotSignedOut("0", "NEEDS_LOGIN");
    resolveUsage(makeUsage("TIER2", 10));
    await inflight;

    const cached = await router.probeSlot("0", false);
    expect(cached?.signedIn).toBe(false);
  });

  it("refuses to phantom-revive a signed-out slot when usage RPC is unsupported and listModels returns no fresh models", async () => {
    const router = new SlotCapabilityRouter(
      {
        config: { appUrl: "https://gemini.google.com/app", authUserPool: ["2"] },
        getUsage: vi.fn(async () => ({
          ok: false,
          error: "ViewerRpcs schema unsupported",
        })),
        listModels: vi.fn(async () => ({
          currentModel: null,
          models: [],
        })),
      } as unknown as GeminiDriver,
      () => 0,
      () => 0,
    );

    router.recordSlotSignedOut("2", "NEEDS_LOGIN");
    const probed = await router.probeSlot("2", true);
    expect(probed?.signedIn).toBe(false);
    router.recordModelUnavailable("2", "Carbon");
    const afterUnavail = await router.probeSlot("2", false);
    expect(afterUnavail?.signedIn).toBe(false);
  });
});
