import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { CleanupQueue } from "../src/core/cleanup-queue.js";
import { SessionStore } from "../src/core/session-store.js";

const directories: string[] = [];
async function fixture() {
  const dir = await fs.mkdtemp(path.join("test", ".cleanup-"));
  directories.push(dir);
  const file = path.join(dir, "cleanup-queue.json");
  return { queue: new CleanupQueue(file), file, dir };
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

const item = { reason: "job_finished", ownerType: "job" as const, ownerId: "job_1" };

it("serializes concurrent changes and persists deduplicated bare IDs per account", async () => {
  const { queue, file, dir } = await fixture();
  await Promise.all([
    queue.enqueue({ ...item, conversationId: "c_abc", authUser: "1" }),
    queue.enqueue({ ...item, conversationId: "abc", authUser: "1" }),
    queue.enqueue({ ...item, conversationId: "abc", authUser: "2" }),
  ]);
  expect((await new CleanupQueue(file).list()).map((record) => record.key)).toEqual(["1:abc", "2:abc"]);
  await queue.markSucceeded(["1:abc"]);
  expect((await new CleanupQueue(file).list()).map((record) => record.key)).toEqual(["2:abc"]);
  expect(await fs.readdir(dir)).toEqual(["cleanup-queue.json"]);
});

it("backs off, retains exhausted items and excludes them from due work", async () => {
  const { queue } = await fixture();
  const record = await queue.enqueue({ ...item, conversationId: "abc" });
  const now = Date.now();
  const backoff = [5_000, 15_000, 45_000, 120_000, 300_000, 900_000, 1_800_000, 3_600_000];
  for (let i = 0; i < backoff.length; i++) {
    await queue.markFailed(record.key, "network failure", now);
    expect((await queue.list())[0]).toMatchObject({
      attempts: i + 1,
      nextAttemptAt: now + backoff[i]!,
      lastError: "network failure",
    });
    expect(await queue.getDue(now + backoff[i]! - 1)).toEqual([]);
  }
  expect(await queue.getDue(Infinity)).toEqual([]);
  expect(await queue.getStats()).toMatchObject({ total: 1, exhausted: 1 });
});

it("backs up corrupt JSON before accepting new work", async () => {
  const { queue, file, dir } = await fixture();
  await fs.writeFile(file, "{broken");
  expect(await queue.list()).toEqual([]);
  await queue.enqueue({ ...item, conversationId: "abc" });
  const backup = (await fs.readdir(dir)).find((entry) => entry.startsWith("cleanup-queue.json.corrupt."));
  expect(backup).toBeDefined();
  await expect(fs.readFile(path.join(dir, backup!), "utf8")).resolves.toBe("{broken");
});

it("SessionStore.sweepExpired re-checks protection after async beforeRemove and preserves newly leased sessions", async () => {
  const { dir } = await fixture();
  const store = new SessionStore(path.join(dir, "sessions.json"));
  await store.upsert({
    sessionKey: "active-race",
    conversationId: "c_race",
    url: "https://gemini.google.com/app/race",
    title: "race",
    lastModel: "Carbon",
    lastFeature: "default",
    origin: "mcp",
  });
  let leased = false;
  const removed = await store.sweepExpired(
    1,
    Date.now() + 60_000,
    () => leased,
    async () => {
      leased = true;
    },
  );
  expect(removed).toEqual([]);
  expect(await store.get("active-race")).not.toBeNull();
});
