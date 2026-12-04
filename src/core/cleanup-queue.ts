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

export class CleanupQueue {
  private mutationTail = Promise.resolve();

  constructor(private readonly filePath: string) {}

  private async load(): Promise<CleanupRecord[]> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    try {
      const data = JSON.parse(raw);
      if (data?.version !== 1 || !Array.isArray(data.records)) {
        throw new Error("Invalid cleanup queue format.");
      }
      return data.records;
    } catch {
      await fs.rename(this.filePath, `${this.filePath}.corrupt.${Date.now()}.${randomUUID()}`);
      return [];
    }
  }

  private async save(records: CleanupRecord[]): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const temporary = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporary, JSON.stringify({ version: 1, records }, null, 2), {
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

  enqueue(target: CleanupTarget): Promise<CleanupRecord> {
    const conversationId = extractCanonicalConversationId(target.conversationId);
    if (!conversationId) return Promise.reject(new Error("Invalid cleanup conversation ID."));
    const key = `${target.authUser ?? ""}:${conversationId}`;
    return this.serialize(async () => {
      const records = await this.load();
      const existing = records.find((record) => record.key === key);
      if (existing) {
        if (existing.exhausted) {
          const now = Date.now();
          existing.attempts = 0;
          existing.exhausted = false;
          existing.nextAttemptAt = now;
          existing.lastError = undefined;
          existing.reason = target.reason;
          await this.save(records);
        }
        return existing;
      }
      const now = Date.now();
      const record = { ...target, conversationId, key, createdAt: now, attempts: 0, nextAttemptAt: now };
      await this.save([...records, record]);
      return record;
    });
  }

  list(): Promise<CleanupRecord[]> {
    return this.serialize(() => this.load());
  }

  async getDue(now = Date.now()): Promise<CleanupRecord[]> {
    return (await this.list()).filter((record) => !record.exhausted && record.nextAttemptAt <= now);
  }

  markSucceeded(keys: string[]): Promise<void> {
    const removed = new Set(keys);
    return this.serialize(async () => {
      const records = await this.load();
      const remaining = records.filter((record) => !removed.has(record.key));
      if (remaining.length !== records.length) await this.save(remaining);
    });
  }

  markFailed(
    key: string,
    error: string,
    now = Date.now(),
    opts?: { countAttempt?: boolean; retryAfterMs?: number },
  ): Promise<void> {
    return this.serialize(async () => {
      const records = await this.load();
      const record = records.find((entry) => entry.key === key);
      if (!record || record.exhausted) return;
      record.lastError = error;
      if (opts?.countAttempt === false) {
        record.nextAttemptAt = now + (opts.retryAfterMs ?? 60_000);
        await this.save(records);
        return;
      }
      record.nextAttemptAt = now + BACKOFF_MS[record.attempts]!;
      record.attempts++;
      if (record.attempts >= MAX_ATTEMPTS) record.exhausted = true;
      await this.save(records);
    });
  }

  async getStats() {
    const records = await this.list();
    const now = Date.now();
    return {
      total: records.length,
      due: records.filter((record) => !record.exhausted && record.nextAttemptAt <= now).length,
      exhausted: records.filter((record) => record.exhausted).length,
    };
  }
}
