import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGeminiMcpServer } from "../src/server.js";
import type { GeminiDriver } from "../src/drivers/types.js";
import type { AppConfig, UsageSnapshot } from "../src/types.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    await rm(d, { recursive: true, force: true }).catch(() => {});
  }
});

function makeUsage(tier: string | null, fiveHourUsed = 10, ok = true): UsageSnapshot {
  if (!ok) {
    return {
      ok: false,
      windows: [],
      fetchedAt: Date.now(),
      error: "Google session is not signed in or expired in Chrome.",
    };
  }
  return {
    ok: true,
    subscriptionTier: tier,
    windows: [
      { name: "5 hours", poolType: "GXU_FIVE_HOURLY", percentUsed: fiveHourUsed, spanSeconds: 18000 },
      { name: "7 days", poolType: "GXU_WEEKLY", percentUsed: 20, spanSeconds: 604800 },
    ],
    fetchedAt: Date.now(),
  };
}

function parseToolJson(res: { content?: unknown }): Record<string, unknown> {
  const blocks = Array.isArray(res.content) ? res.content : [];
  const textBlock = blocks.find(
    (b): b is { type: string; text: string } =>
      typeof b === "object" && b !== null && (b as { type?: string }).type === "text",
  );
  return JSON.parse(textBlock?.text ?? "{}");
}

async function createTestHarness(opts: {
  authUser?: string;
  authUserPool?: string[];
  usageBySlot: Record<string, UsageSnapshot>;
  fastGenerateImpl?: (params: { authUser?: string; model?: string }) => Promise<unknown>;
}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gemini-accounts-"));
  tempDirs.push(dir);
  const bridgeConfigPath = path.join(dir, "bridge.json");
  await writeFile(
    bridgeConfigPath,
    JSON.stringify({
      port: 17321,
      token: "a".repeat(64),
      authUser: opts.authUser ?? "",
      authUserPool: opts.authUserPool ?? [],
      createdAt: "2026-12-14T00:00:00.000Z",
    }),
    "utf8",
  );

  const config: AppConfig = {
    driver: "extension",
    legacyDomTools: false,
    appUrl: "https://gemini.google.com/app",
    authUser: opts.authUser,
    ...(opts.authUserPool ? { authUserPool: [...opts.authUserPool] } : {}),
    userDataDir: path.join(dir, "profile"),
    browserChannel: "chrome",
    headless: false,
    allowLocalUrl: false,
    quiescenceMs: 50,
    debug: false,
    extensionPort: 17321,
    extensionToken: "a".repeat(64),
    bridgeConfigPath,
    sessionsPath: path.join(dir, "sessions.json"),
    cleanupQueuePath: path.join(dir, "cleanup.json"),
    sessionTtlMs: 86_400_000,
  };

  const driver = {
    connectionMode: "extension",
    config,
    inspectSession: vi.fn(),
    submitPrompt: vi.fn(),
    stopGeneration: vi.fn(),
    listModels: vi.fn(async () => ({ models: [] })),
    selectModel: vi.fn(),
    newChat: vi.fn(),
    getConversation: vi.fn(),
    listConversations: vi.fn(),
    openConversation: vi.fn(),
    deleteConversations: vi.fn(async (ids: string[]) => ({ deleted: ids, failed: [] })),
    getUsage: vi.fn(async ({ authUser }: { authUser?: string }) => {
      const slot = authUser ?? "0";
      return opts.usageBySlot[slot] ?? makeUsage(null, 0, false);
    }),
    fastGenerate: vi.fn(
      opts.fastGenerateImpl ??
        (async ({ authUser, model }: { authUser?: string; model?: string }) => ({
          text: `ok from slot ${authUser}`,
          requestedModel: model || "Carbon",
          reportedModel: "4 Carbon",
          conversationId: null,
          remoteConversationId: `cid_${authUser}`,
          authUser: authUser ?? "0",
          temporaryActive: true,
          url: `https://gemini.google.com/u/${authUser ?? "0"}/app`,
        })),
    ),
    close: vi.fn(),
  } as unknown as GeminiDriver;

  const { server, jobManager } = createGeminiMcpServer(driver);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "accounts-test-client", version: "1.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  return {
    dir,
    bridgeConfigPath,
    driver,
    jobManager,
    client,
    cleanup: async () => {
      jobManager.dispose();
      await client.close();
      await server.close();
    },
  };
}

describe("gemini_accounts multi-account management", () => {
  it("discovers slots 0..4, manages pool & default slot with bridge.json persistence", async () => {
    const h = await createTestHarness({
      authUser: "0",
      authUserPool: ["0", "1"],
      usageBySlot: {
        "0": makeUsage("TIER0", 5),
        "1": makeUsage("TIER2", 18),
        "2": makeUsage(null, 0, false),
        "3": makeUsage("TIER1", 30),
        "4": makeUsage(null, 0, false),
      },
    });

    try {
      // 1. Discover across 0..4 (finds slot 3 TIER1 as well!)
      const disc = parseToolJson(
        await h.client.callTool({ name: "gemini_accounts", arguments: { action: "discover" } }),
      );
      expect(disc.ok).toBe(true);
      expect(disc.recommendedSlot).toBe("1");
      const accounts = disc.accounts as Array<{
        authUser: string;
        signedIn: boolean;
        subscriptionTier: string | null;
        inPool?: boolean;
        isDefault?: boolean;
      }>;
      expect(accounts.map((a) => a.authUser)).toEqual(["0", "1", "2", "3", "4"]);
      expect(accounts.find((a) => a.authUser === "0")).toMatchObject({ inPool: true, isDefault: true, subscriptionTier: "TIER0" });
      expect(accounts.find((a) => a.authUser === "1")).toMatchObject({ inPool: true, isDefault: false, subscriptionTier: "TIER2" });
      expect(accounts.find((a) => a.authUser === "3")).toMatchObject({ inPool: false, signedIn: true, subscriptionTier: "TIER1" });

      // 2. Update pool to ["1", "3"] and persist to bridge.json
      const poolRes = parseToolJson(
        await h.client.callTool({
          name: "gemini_accounts",
          arguments: { action: "set_pool", authUserPool: ["1", "3", "1"], persist: true },
        }),
      );
      expect(poolRes.ok).toBe(true);
      expect(poolRes.persisted).toBe(true);
      expect(h.driver.config.authUserPool).toEqual(["1", "3"]);

      // 3. Update default slot to "1", then clear default slot
      const defRes = parseToolJson(
        await h.client.callTool({
          name: "gemini_accounts",
          arguments: { action: "set_default", authUser: "1", persist: true },
        }),
      );
      expect(defRes.ok).toBe(true);
      expect(h.driver.config.authUser).toBe("1");

      const persisted = JSON.parse(await readFile(h.bridgeConfigPath, "utf8"));
      expect(persisted.token).toBe("a".repeat(64));
      expect(persisted.port).toBe(17321);
      expect(persisted.authUser).toBe("1");
      expect(persisted.authUserPool).toEqual(["1", "3"]);

      const clearDef = parseToolJson(
        await h.client.callTool({
          name: "gemini_accounts",
          arguments: { action: "set_default", authUser: "", persist: true },
        }),
      );
      expect(clearDef.ok).toBe(true);
      expect(h.driver.config.authUser).toBeUndefined();
    } finally {
      await h.cleanup();
    }
  });

  it("excludes disabled slots from auto-routing and restores them on enable", async () => {
    const seen: Array<string | undefined> = [];
    const h = await createTestHarness({
      authUserPool: ["1", "2"],
      usageBySlot: {
        "1": makeUsage("TIER2", 10),
        "2": makeUsage("TIER2", 25),
      },
      fastGenerateImpl: async ({ authUser }) => {
        seen.push(authUser);
        return {
          text: `ok ${authUser}`,
          requestedModel: "Carbon",
          reportedModel: "4 Carbon",
          conversationId: null,
          remoteConversationId: `cid_${authUser}`,
          authUser: authUser ?? "1",
          temporaryActive: true,
          url: `https://gemini.google.com/u/${authUser ?? "1"}/app`,
        };
      },
    });

    try {
      // Disable slot "1"
      const dis = parseToolJson(
        await h.client.callTool({
          name: "gemini_accounts",
          arguments: { action: "disable", authUser: "1" },
        }),
      );
      expect(dis.ok).toBe(true);
      expect(dis.disabledSlots).toEqual(["1"]);

      // Auto-routed asks must go strictly to slot "2"
      for (let i = 0; i < 2; i++) {
        const res = await h.jobManager.submitAsk({ prompt: `q${i}`, model: "Carbon", wait: true });
        expect(res.ok).toBe(true);
      }
      expect(seen).toEqual(["2", "2"]);

      // List shows slot "1" marked disabled: true
      const list = parseToolJson(
        await h.client.callTool({ name: "gemini_accounts", arguments: { action: "list" } }),
      );
      const s1 = (list.accounts as Array<{ authUser: string; disabled?: boolean }>).find(
        (a) => a.authUser === "1",
      );
      expect(s1?.disabled).toBe(true);

      // Re-enable slot "1" -> now lower 5h usage (10% vs 25%) wins again
      await h.client.callTool({
        name: "gemini_accounts",
        arguments: { action: "enable", authUser: "1" },
      });
      seen.length = 0;
      const resAfter = await h.jobManager.submitAsk({ prompt: "after", model: "Carbon", wait: true });
      expect(resAfter.ok).toBe(true);
      expect(seen).toEqual(["1"]);
    } finally {
      await h.cleanup();
    }
  });

  it("resets slot cooldown & downgrade penalties via reset_cooldown", async () => {
    let failSlot1Quota = true;
    const seen: Array<string | undefined> = [];
    const h = await createTestHarness({
      // No explicit authUserPool — tests auto-discovered multi-account cooldown too!
      usageBySlot: {
        "0": makeUsage("TIER2", 10),
        "1": makeUsage("TIER2", 30),
      },
      fastGenerateImpl: async ({ authUser }) => {
        seen.push(authUser);
        if (authUser === "0" && failSlot1Quota) {
          throw new Error("QUOTA_LIMITED: 429 rate limit reached");
        }
        return {
          text: `ok ${authUser}`,
          requestedModel: "Carbon",
          reportedModel: "4 Carbon",
          conversationId: null,
          remoteConversationId: `cid_${authUser}`,
          authUser: authUser ?? "0",
          temporaryActive: true,
          url: `https://gemini.google.com/u/${authUser ?? "0"}/app`,
        };
      },
    });

    try {
      // First ask hits slot 0 -> quota error -> auto-failover to slot 1 -> slot 0 enters cooldown
      const first = await h.jobManager.submitAsk({ prompt: "first", model: "Carbon", wait: true });
      expect(first.ok).toBe(true);
      expect(seen).toEqual(["0", "1"]);

      // List shows slot 0 has cooldownRemainingMs > 0
      const listBefore = parseToolJson(
        await h.client.callTool({ name: "gemini_accounts", arguments: { action: "list" } }),
      );
      const slot0Before = (
        listBefore.accounts as Array<{ authUser: string; cooldownRemainingMs?: number }>
      ).find((a) => a.authUser === "0");
      expect((slot0Before?.cooldownRemainingMs ?? 0) > 0).toBe(true);

      // Reset cooldown for slot 0
      failSlot1Quota = false;
      const resetRes = parseToolJson(
        await h.client.callTool({
          name: "gemini_accounts",
          arguments: { action: "reset_cooldown", authUser: "0" },
        }),
      );
      expect(resetRes.ok).toBe(true);
      expect(resetRes.cleared).toBe("0");

      // Next ask immediately routes back to slot 0 (lower 5h usage)
      seen.length = 0;
      const second = await h.jobManager.submitAsk({ prompt: "second", model: "Carbon", wait: true });
      expect(second.ok).toBe(true);
      expect(seen).toEqual(["0"]);
    } finally {
      await h.cleanup();
    }
  });

  it("supports primary slot priority and quota-proportional SWRR distribution when primary is cleared", async () => {
    const seen: Array<string | undefined> = [];
    const h = await createTestHarness({
      authUserPool: ["0", "1"],
      usageBySlot: {
        // Slot 0: 80% used on both 5h and 7d -> remaining weight = 20
        "0": {
          ok: true,
          subscriptionTier: "TIER2",
          accountIdentity: "gaia_slot_0",
          windows: [
            { name: "5 hours", poolType: "GXU_FIVE_HOURLY", percentUsed: 80, spanSeconds: 18000 },
            { name: "7 days", poolType: "GXU_WEEKLY", percentUsed: 80, spanSeconds: 604800 },
          ],
          fetchedAt: Date.now(),
        },
        // Slot 1: 20% used on both 5h and 7d -> remaining weight = 80
        "1": {
          ok: true,
          subscriptionTier: "TIER2",
          accountIdentity: "gaia_slot_1",
          windows: [
            { name: "5 hours", poolType: "GXU_FIVE_HOURLY", percentUsed: 20, spanSeconds: 18000 },
            { name: "7 days", poolType: "GXU_WEEKLY", percentUsed: 20, spanSeconds: 604800 },
          ],
          fetchedAt: Date.now(),
        },
        // Slot 2: phantom duplicate of slot 0 (same accountIdentity)
        "2": {
          ok: true,
          subscriptionTier: "TIER2",
          accountIdentity: "gaia_slot_0",
          windows: [
            { name: "5 hours", poolType: "GXU_FIVE_HOURLY", percentUsed: 80, spanSeconds: 18000 },
            { name: "7 days", poolType: "GXU_WEEKLY", percentUsed: 80, spanSeconds: 604800 },
          ],
          fetchedAt: Date.now(),
        },
      },
      fastGenerateImpl: async ({ authUser }) => {
        seen.push(authUser);
        return {
          text: `ok ${authUser}`,
          requestedModel: "Carbon",
          reportedModel: "4 Carbon",
          conversationId: null,
          remoteConversationId: `cid_${authUser}_${seen.length}`,
          authUser: authUser ?? "0",
          temporaryActive: true,
          url: `https://gemini.google.com/u/${authUser ?? "0"}/app`,
        };
      },
    });

    try {
      // 1. Discover deduplicates phantom slot 2 (same accountIdentity as slot 0)
      const disc = parseToolJson(
        await h.client.callTool({ name: "gemini_accounts", arguments: { action: "discover" } }),
      );
      const discSlots = (disc.accounts as Array<{ authUser: string }>).map((a) => a.authUser);
      expect(discSlots).not.toContain("2");

      // 2. Set primary slot = "0" (even though slot 0 has less remaining quota, primary wins!)
      const setPri = parseToolJson(
        await h.client.callTool({
          name: "gemini_accounts",
          arguments: { action: "set_primary", authUser: "0", persist: true },
        }),
      );
      expect(setPri.ok).toBe(true);
      expect((setPri.config as { primarySlot: string; routingMode: string })).toMatchObject({
        primarySlot: "0",
        routingMode: "primary",
      });
      const persisted = JSON.parse(await readFile(h.bridgeConfigPath, "utf8"));
      expect(persisted.primarySlot).toBe("0");

      for (let i = 0; i < 4; i++) {
        await h.jobManager.submitAsk({ prompt: `pri_${i}`, model: "Carbon", wait: true });
      }
      expect(seen).toEqual(["0", "0", "0", "0"]);

      // 3. Clear primary slot -> quota-proportional SWRR (weight 20 vs 80 => 2:8 over 10 asks)
      const clearPri = parseToolJson(
        await h.client.callTool({
          name: "gemini_accounts",
          arguments: { action: "set_primary", authUser: "", persist: true },
        }),
      );
      expect((clearPri.config as { primarySlot: string | null; routingMode: string })).toMatchObject({
        primarySlot: null,
        routingMode: "quota_proportional",
      });

      seen.length = 0;
      for (let i = 0; i < 10; i++) {
        await h.jobManager.submitAsk({ prompt: `prop_${i}`, model: "Carbon", wait: true });
      }
      const count0 = seen.filter((s) => s === "0").length;
      const count1 = seen.filter((s) => s === "1").length;
      expect(count0).toBe(2);
      expect(count1).toBe(8);
    } finally {
      await h.cleanup();
    }
  });
});
