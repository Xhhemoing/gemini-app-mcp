import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JobManager } from "../src/core/job-manager.js";
import { SessionStore } from "../src/core/session-store.js";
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
});
