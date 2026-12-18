import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CleanupQueue } from "../src/core/cleanup-queue.js";
import { SlotCapabilityRouter } from "../src/core/slot-capabilities.js";
import type { GeminiDriver } from "../src/drivers/types.js";
import type { UsageSnapshot } from "../src/types.js";

function makeUsage(tier: string | null, fiveHourUsed = 10, ok = true): UsageSnapshot {
  if (!ok) return { ok: false, windows: [], fetchedAt: Date.now(), error: "not signed in" };
  return {
    ok: true,
    subscriptionTier: tier,
    windows: [
      { name: "5 hours", poolType: "GXU_FIVE_HOURLY", percentUsed: fiveHourUsed, spanSeconds: 18000 },
      { name: "7 days", poolType: "GXU_WEEKLY", percentUsed: 10, spanSeconds: 604800 },
    ],
    fetchedAt: Date.now(),
  };
}

describe("Wave 12 SlotCapabilityRouter & CleanupQueue guards", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    while (dirs.length > 0) {
      await fs.rm(dirs.pop()!, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("never re-selects an excluded default slot when all pool slots are excluded", async () => {
    const offlineRouter = new SlotCapabilityRouter(
      {
        connectionMode: "cdp",
        config: {
          appUrl: "https://gemini.google.com/u/0/app",
          quiescenceMs: 50,
          authUser: "0",
          authUserPool: ["0"],
        },
      } as unknown as GeminiDriver,
      () => 0,
      () => 0,
    );
    const res = await offlineRouter.resolveSlotForAsk({ model: "Carbon", excludeSlots: ["0"] });
    expect(res.authUser).toBeUndefined();
    expect(res.blockedReason).toContain("QUOTA_EXHAUSTED");

    const failingProbeRouter = new SlotCapabilityRouter(
      {
        connectionMode: "extension",
        config: {
          appUrl: "https://gemini.google.com/u/0/app",
          quiescenceMs: 50,
          authUser: "0",
          authUserPool: ["0"],
        },
        getUsage: vi.fn(async () => makeUsage(null, 0, false)),
      } as unknown as GeminiDriver,
      () => 0,
      () => 0,
    );
    const res2 = await failingProbeRouter.resolveSlotForAsk({ model: "Carbon", excludeSlots: ["0"] });
    expect(res2.authUser).toBeUndefined();
    expect(res2.blockedReason).toContain("QUOTA_EXHAUSTED");
  });

  it("discovers an uncooled healthy slot instead of sticking to a cooled/exhausted configured slot", async () => {
    const router = new SlotCapabilityRouter(
      {
        connectionMode: "extension",
        config: {
          appUrl: "https://gemini.google.com/u/0/app",
          quiescenceMs: 50,
          authUser: "0",
          authUserPool: ["0"],
        },
        getUsage: vi.fn(async ({ authUser }: { authUser?: string }) => {
          if (authUser === "0") return makeUsage("TIER2", 100); // exhausted!
          if (authUser === "1") return makeUsage("TIER2", 15); // healthy uncooled alternative!
          return makeUsage(null, 0, false);
        }),
      } as unknown as GeminiDriver,
      () => 0,
      () => 0,
    );

    const res = await router.resolveSlotForAsk({ model: "Carbon" });
    expect(res.authUser).toBe("1");
    expect(res.blockedReason).toBeUndefined();
  });

  it("CleanupQueue preserves URL-embedded /u/<slot>/ identity, rejects conflicting authUser, and guards untrackInFlight by ownerId", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-w12-cleanup-"));
    dirs.push(dir);
    const queue = new CleanupQueue(path.join(dir, "cleanup.json"));

    const r1 = await queue.enqueue({
      conversationId: "https://gemini.google.com/u/2/app/conv_abc",
      reason: "temp",
      ownerType: "job",
      ownerId: "job_1",
    });
    expect(r1.key).toBe("2:conv_abc");
    expect(r1.authUser).toBe("2");

    await expect(
      queue.enqueue({
        conversationId: "https://gemini.google.com/u/2/app/conv_abc",
        authUser: "0",
        reason: "temp",
        ownerType: "job",
        ownerId: "job_1",
      }),
    ).rejects.toThrow(/Conflicting cleanup account slot/i);

    await queue.trackInFlight({
      conversationId: "https://gemini.google.com/u/1/app/conv_xyz",
      reason: "temp",
      ownerId: "job_old",
    });
    await queue.trackInFlight({
      conversationId: "https://gemini.google.com/u/1/app/conv_xyz",
      reason: "temp",
      ownerId: "job_new",
    });

    // Late untrack from job_old must NOT erase job_new's tracking
    await queue.untrackInFlight(["1:conv_xyz"], { expectedOwnerId: "job_old" });
    expect(await queue.listInFlight()).toHaveLength(1);
    expect((await queue.listInFlight())[0]!.ownerId).toBe("job_new");

    // Matching ownerId untracks cleanly
    await queue.untrackInFlight(["1:conv_xyz"], { expectedOwnerId: "job_new" });
    expect(await queue.listInFlight()).toHaveLength(0);
  });
});
