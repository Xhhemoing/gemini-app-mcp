import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const BACKOFF_MS = [5_000, 15_000, 45_000, 120_000, 300_000, 900_000, 1_800_000, 3_600_000];
export const MAX_ATTEMPTS = BACKOFF_MS.length;

export interface CleanupRecord {
  key: string;
  conversationId: string;
  authUser?: string;
  reason: string;
  ownerType: "job" | "session";
  ownerId?: string;
  createdAt: number;
  attempts: number;
  nextAttemptAt: number;
  lastError?: string;
  exhausted?: boolean;
}

export interface InFlightCleanupRecord {
  key: string;
  conversationId: string;
  authUser?: string;
  reason: string;
  ownerType: "job";
  ownerId: string;
  createdAt: number;
}

export interface VerifyCleanupRecord {
  key: string;
  conversationId: string;
  authUser?: string;
  reason: string;
  deletedAt: number;
  nextCheckAt: number;
  checksRemaining: number;
}

interface CleanupQueueData {
  records: CleanupRecord[];
  inFlight: InFlightCleanupRecord[];
  verify: VerifyCleanupRecord[];
}

export type CleanupTarget = Pick<CleanupRecord, "conversationId" | "authUser" | "reason" | "ownerType" | "ownerId">;

export function normalizeConversationId(raw: string): string | null {
  const id = raw.trim().replace(/^c_/, "");
  return /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id) ? id : null;
}

export function extractCanonicalConversationId(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/[?#].*$/, "").replace(/\/+$/, "");
  if (!trimmed) return null;
  const urlMatch = trimmed.match(
    /^(?:https?:\/\/[^/]+)?\/?(?:u\/\d+\/)?(?:app|gem\/[^/?#]+)\/([^/?#]+)$/i,
  );
  return normalizeConversationId(urlMatch?.[1] ?? trimmed);
}

export function extractAuthUserFromUrl(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.match(/^(?:https?:\/\/[^/]+)?\/?u\/(\d+)\//i)?.[1];
}

function resolveCleanupIdentity(
  rawConversationId: string,
  explicitAuthUser?: string,
): { conversationId: string; authUser?: string; key: string } | null {
  const conversationId = extractCanonicalConversationId(rawConversationId);
  if (!conversationId) return null;
  const urlSlot = extractAuthUserFromUrl(rawConversationId);
  if (urlSlot !== undefined && explicitAuthUser !== undefined && urlSlot !== explicitAuthUser) {
    throw new Error(
      `Conflicting cleanup account slot: URL targets "/u/${urlSlot}/" but authUser="${explicitAuthUser}" was passed.`,
    );
  }
  const authUser = explicitAuthUser ?? urlSlot;
  return { conversationId, authUser, key: `${authUser ?? ""}:${conversationId}` };
}

export class CleanupQueue {
  private mutationTail = Promise.resolve();

  constructor(private readonly filePath: string) {}

  private async loadData(): Promise<CleanupQueueData> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { records: [], inFlight: [], verify: [] };
      }
      throw err;
    }
    try {
      const data = JSON.parse(raw);
      if (data?.version !== 1 || !Array.isArray(data.records)) {
        throw new Error("Invalid cleanup queue format.");
      }
      return {
        records: data.records,
        inFlight: Array.isArray(data.inFlight) ? data.inFlight : [],
        verify: Array.isArray(data.verify) ? data.verify : [],
      };
    } catch {
      await fs.rename(this.filePath, `${this.filePath}.corrupt.${Date.now()}.${randomUUID()}`);
      return { records: [], inFlight: [], verify: [] };
    }
  }

  private async saveData(data: CleanupQueueData): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const temporary = `${this.filePath}.${randomUUID()}.tmp`;
    const payload: Record<string, unknown> = { version: 1, records: data.records };
    if (data.inFlight.length > 0) payload.inFlight = data.inFlight;
    if (data.verify.length > 0) payload.verify = data.verify;
    try {
      await fs.writeFile(temporary, JSON.stringify(payload, null, 2), {
        encoding: "utf8",
        mode: 0o600,
      });
      await fs.rename(temporary, this.filePath);
    } catch (err) {
      await fs.unlink(temporary).catch(() => {});
      throw err;
    }
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.mutationTail.then(operation);
    this.mutationTail = next.then(() => {}, () => {});
    return next;
  }

  flush(): Promise<void> {
    return this.mutationTail;
  }

  enqueue(target: CleanupTarget): Promise<CleanupRecord> {
    let identity: { conversationId: string; authUser?: string; key: string } | null;
    try {
      identity = resolveCleanupIdentity(target.conversationId, target.authUser);
    } catch (err) {
      return Promise.reject(err);
    }
    if (!identity) return Promise.reject(new Error("Invalid cleanup conversation ID."));
    const { conversationId, authUser, key } = identity;
    return this.serialize(async () => {
      const data = await this.loadData();
      const existing = data.records.find((record) => record.key === key);
      if (existing) {
        let dirty = false;
        if (target.ownerId && existing.ownerId !== target.ownerId) {
          existing.ownerId = target.ownerId;
          existing.ownerType = target.ownerType;
          dirty = true;
        }
        if (existing.exhausted) {
          const now = Date.now();
          existing.attempts = 0;
          existing.exhausted = false;
          existing.nextAttemptAt = now;
          existing.lastError = undefined;
          existing.reason = target.reason;
          dirty = true;
        }
        if (dirty) {
          await this.saveData(data);
        }
        return existing;
      }
      const now = Date.now();
      const record = { ...target, authUser, conversationId, key, createdAt: now, attempts: 0, nextAttemptAt: now };
      data.records.push(record);
      await this.saveData(data);
      return record;
    });
  }

  list(): Promise<CleanupRecord[]> {
    return this.serialize(async () => (await this.loadData()).records);
  }

  async getDue(now = Date.now()): Promise<CleanupRecord[]> {
    return (await this.list()).filter((record) => !record.exhausted && record.nextAttemptAt <= now);
  }

  markSucceeded(keys: string[], opts?: { expectedOwnerId?: string }): Promise<void> {
    const removed = new Set(keys);
    return this.serialize(async () => {
      const data = await this.loadData();
      const remaining = data.records.filter((record) => {
        if (!removed.has(record.key)) return true;
        if (opts?.expectedOwnerId !== undefined && record.ownerId !== opts.expectedOwnerId) {
          return true;
        }
        return false;
      });
      if (remaining.length !== data.records.length) {
        data.records = remaining;
        await this.saveData(data);
      }
    });
  }

  markFailed(
    key: string,
    error: string,
    now = Date.now(),
    opts?: { countAttempt?: boolean; retryAfterMs?: number },
  ): Promise<void> {
    return this.serialize(async () => {
      const data = await this.loadData();
      const record = data.records.find((entry) => entry.key === key);
      if (!record || record.exhausted) return;
      record.lastError = error;
      if (opts?.countAttempt === false) {
        record.nextAttemptAt = now + (opts.retryAfterMs ?? 60_000);
        await this.saveData(data);
        return;
      }
      record.nextAttemptAt = now + BACKOFF_MS[record.attempts]!;
      record.attempts++;
      if (record.attempts >= MAX_ATTEMPTS) record.exhausted = true;
      await this.saveData(data);
    });
  }

  trackInFlight(target: {
    conversationId: string;
    authUser?: string;
    reason: string;
    ownerId: string;
  }): Promise<InFlightCleanupRecord | null> {
    let identity: { conversationId: string; authUser?: string; key: string } | null;
    try {
      identity = resolveCleanupIdentity(target.conversationId, target.authUser);
    } catch (err) {
      return Promise.reject(err);
    }
    if (!identity) return Promise.resolve(null);
    const { conversationId, authUser, key } = identity;
    return this.serialize(async () => {
      const data = await this.loadData();
      const existing = data.inFlight.find((entry) => entry.key === key);
      if (existing) {
        if (existing.ownerId !== target.ownerId) {
          existing.ownerId = target.ownerId;
          await this.saveData(data);
        }
        return existing;
      }
      const record: InFlightCleanupRecord = {
        key,
        conversationId,
        authUser,
        reason: target.reason,
        ownerType: "job",
        ownerId: target.ownerId,
        createdAt: Date.now(),
      };
      data.inFlight.push(record);
      await this.saveData(data);
      return record;
    });
  }

  untrackInFlight(keys: string[], opts?: { expectedOwnerId?: string }): Promise<void> {
    if (keys.length === 0) return Promise.resolve();
    const removed = new Set(keys);
    return this.serialize(async () => {
      const data = await this.loadData();
      const remaining = data.inFlight.filter((entry) => {
        if (!removed.has(entry.key)) return true;
        if (opts?.expectedOwnerId !== undefined && entry.ownerId !== opts.expectedOwnerId) {
          return true;
        }
        return false;
      });
      if (remaining.length !== data.inFlight.length) {
        data.inFlight = remaining;
        await this.saveData(data);
      }
    });
  }

  listInFlight(): Promise<InFlightCleanupRecord[]> {
    return this.serialize(async () => (await this.loadData()).inFlight);
  }

  promoteOrphanedInFlight(
    isActiveOwner: (ownerId: string) => boolean,
    now = Date.now(),
  ): Promise<CleanupRecord[]> {
    return this.serialize(async () => {
      const data = await this.loadData();
      if (data.inFlight.length === 0) return [];
      const kept: InFlightCleanupRecord[] = [];
      const promoted: CleanupRecord[] = [];
      let changed = false;
      for (const entry of data.inFlight) {
        if (isActiveOwner(entry.ownerId)) {
          kept.push(entry);
          continue;
        }
        changed = true;
        const existing = data.records.find((r) => r.key === entry.key);
        if (existing) {
          if (existing.exhausted) {
            existing.attempts = 0;
            existing.exhausted = false;
            existing.nextAttemptAt = now;
            existing.lastError = undefined;
            existing.reason = entry.reason;
            promoted.push(existing);
          }
        } else {
          const rec: CleanupRecord = {
            key: entry.key,
            conversationId: entry.conversationId,
            authUser: entry.authUser,
            reason: entry.reason,
            ownerType: "job",
            ownerId: entry.ownerId,
            createdAt: entry.createdAt,
            attempts: 0,
            nextAttemptAt: now,
          };
          data.records.push(rec);
          promoted.push(rec);
        }
      }
      if (changed) {
        data.inFlight = kept;
        await this.saveData(data);
      }
      return promoted;
    });
  }

  scheduleVerify(
    targets: Array<{ conversationId: string; authUser?: string; reason: string }>,
    delayMs = 8_000,
    checks = 2,
    now = Date.now(),
  ): Promise<void> {
    if (targets.length === 0 || checks <= 0) return Promise.resolve();
    return this.serialize(async () => {
      const data = await this.loadData();
      let changed = false;
      for (const target of targets) {
        const identity = resolveCleanupIdentity(target.conversationId, target.authUser);
        if (!identity) continue;
        const { conversationId, authUser, key } = identity;
        const existing = data.verify.find((entry) => entry.key === key);
        if (existing) {
          existing.deletedAt = now;
          existing.nextCheckAt = now + delayMs;
          existing.checksRemaining = Math.max(existing.checksRemaining, checks);
          existing.reason = target.reason;
          changed = true;
        } else {
          data.verify.push({
            key,
            conversationId,
            authUser,
            reason: target.reason,
            deletedAt: now,
            nextCheckAt: now + delayMs,
            checksRemaining: checks,
          });
          changed = true;
        }
      }
      if (changed) await this.saveData(data);
    });
  }

  listVerify(): Promise<VerifyCleanupRecord[]> {
    return this.serialize(async () => (await this.loadData()).verify);
  }

  async getDueVerify(now = Date.now()): Promise<VerifyCleanupRecord[]> {
    return (await this.listVerify()).filter((entry) => entry.nextCheckAt <= now);
  }

  advanceVerify(updates: {
    removeKeys?: string[];
    expectedDeletedAt?: Record<string, number>;
    reschedule?: Array<{ key: string; nextCheckAt: number; checksRemaining: number; expectedDeletedAt?: number }>;
  }): Promise<void> {
    const removeSet = new Set(updates.removeKeys ?? []);
    const expectedMap = updates.expectedDeletedAt ?? {};
    const rescheduleMap = new Map((updates.reschedule ?? []).map((item) => [item.key, item]));
    if (removeSet.size === 0 && rescheduleMap.size === 0) return Promise.resolve();
    return this.serialize(async () => {
      const data = await this.loadData();
      let changed = false;
      const nextVerify: VerifyCleanupRecord[] = [];
      for (const entry of data.verify) {
        if (removeSet.has(entry.key)) {
          const expected = expectedMap[entry.key];
          if (expected === undefined || entry.deletedAt === expected) {
            changed = true;
            continue;
          }
        }
        const patch = rescheduleMap.get(entry.key);
        if (patch && (patch.expectedDeletedAt === undefined || entry.deletedAt === patch.expectedDeletedAt)) {
          entry.nextCheckAt = patch.nextCheckAt;
          entry.checksRemaining = patch.checksRemaining;
          changed = true;
        }
        nextVerify.push(entry);
      }
      if (changed) {
        data.verify = nextVerify;
        await this.saveData(data);
      }
    });
  }

  async getStats() {
    const data = await this.serialize(() => this.loadData());
    const now = Date.now();
    return {
      total: data.records.length,
      due: data.records.filter((record) => !record.exhausted && record.nextAttemptAt <= now).length,
      exhausted: data.records.filter((record) => record.exhausted).length,
      ...(data.inFlight.length > 0 ? { inFlight: data.inFlight.length } : {}),
      ...(data.verify.length > 0 ? { pendingVerify: data.verify.length } : {}),
    };
  }
}
