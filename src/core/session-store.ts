import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { extractCanonicalConversationId } from "./cleanup-queue.js";
import type { GeminiFeature } from "../types.js";

export interface RpcCursor {
  rid: string;
  rcid: string;
  updatedAt: string;
}

export interface ManagedSessionRecord {
  sessionKey: string;
  conversationId: string;
  url: string;
  title: string | null;
  lastModel: string | null;
  lastFeature: GeminiFeature;
  authUser?: string;
  rpcCursor?: RpcCursor;
  origin?: "mcp" | "user_bound" | "legacy";
  createdAt: string;
  updatedAt: string;
}

interface SessionStoreData {
  version: 1 | 2;
  sessions: Record<string, ManagedSessionRecord>;
}

/**
 * Local registry mapping logical Agent `sessionKey` names to MCP-created Gemini
 * conversation IDs, keeping Agent conversations isolated from the user's own chats.
 */
export class SessionStore {
  private cache: SessionStoreData | null = null;
  private cacheMtimeMs = 0;
  private mutationTail = Promise.resolve();

  constructor(readonly filePath: string) {}

  private async load(forceFresh = false, forWrite = false): Promise<SessionStoreData> {
    if (this.cache && !forceFresh) {
      const st = await fs.stat(this.filePath).catch(() => null);
      if (st && st.mtimeMs === this.cacheMtimeMs) return this.cache;
    }
    try {
      const st = await fs.stat(this.filePath);
      const raw = await fs.readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<SessionStoreData>;
      if (parsed && parsed.sessions && typeof parsed.sessions === "object") {
        const sessions = Object.fromEntries(Object.entries(parsed.sessions).map(([key, record]) => [
          key, { ...record, origin: record.origin ?? "legacy" },
        ]));
        this.cache = { version: 2, sessions };
        this.cacheMtimeMs = st.mtimeMs;
        return this.cache;
      }
      if (forWrite) {
        const backupPath = `${this.filePath}.corrupt.${Date.now()}`;
        await fs.rename(this.filePath, backupPath);
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") {
        // File does not exist yet -> safe to initialize empty store
      } else if (code) {
        // Non-ENOENT filesystem error (e.g. EACCES/EBUSY): never overwrite existing
        // sessions file with an empty map during a write mutation.
        if (forWrite) throw err;
      } else {
        // Corrupted JSON -> preserve backup before starting clean; if backup fails
        // on a write path, abort rather than silently destroying existing sessions.
        const backupPath = `${this.filePath}.corrupt.${Date.now()}`;
        if (forWrite) {
          await fs.rename(this.filePath, backupPath);
        } else {
          await fs.rename(this.filePath, backupPath).catch(() => {});
        }
      }
    }
    this.cache = { version: 2, sessions: {} };
    this.cacheMtimeMs = 0;
    return this.cache;
  }

  private async save(data: SessionStoreData): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    const nextData: SessionStoreData = { version: 2, sessions: data.sessions };
    try {
      await fs.writeFile(tmpPath, JSON.stringify(nextData, null, 2), { encoding: "utf8", mode: 0o600 });
      await fs.rename(tmpPath, this.filePath);
      const st = await fs.stat(this.filePath).catch(() => null);
      this.cache = nextData;
      this.cacheMtimeMs = st?.mtimeMs ?? Date.now();
    } catch (err) {
      await fs.unlink(tmpPath).catch(() => {});
      throw err;
    }
  }

  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.mutationTail.then(operation);
    this.mutationTail = next.then(() => {}, () => {});
    return next;
  }

  async list(): Promise<ManagedSessionRecord[]> {
    const data = await this.load();
    return Object.values(data.sessions).sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt),
    );
  }

  async get(sessionKey: string): Promise<ManagedSessionRecord | null> {
    const data = await this.load();
    return Object.hasOwn(data.sessions, sessionKey) ? data.sessions[sessionKey]! : null;
  }

  upsert(params: {
    sessionKey: string;
    conversationId: string;
    url: string;
    title: string | null;
    lastModel: string | null;
    lastFeature: GeminiFeature;
    authUser?: string;
    rpcCursor?: RpcCursor | null;
    origin?: "mcp" | "user_bound";
    touch?: boolean;
  }): Promise<ManagedSessionRecord> {
    return this.mutate(async () => {
      const data = await this.load(true, true);
      const existing = Object.hasOwn(data.sessions, params.sessionKey) ? data.sessions[params.sessionKey] : undefined;
      const existingCanon = extractCanonicalConversationId(existing?.conversationId);
      const nextCanon = extractCanonicalConversationId(params.conversationId);
      const sameConversation = Boolean(
        existing &&
          ((existingCanon && nextCanon && existingCanon === nextCanon) ||
            existing.conversationId === params.conversationId),
      );
      const origin =
        existing?.origin === "user_bound" && sameConversation
          ? "user_bound"
          : sameConversation && params.origin !== "user_bound"
            ? existing?.origin ?? "legacy"
            : params.origin ?? "legacy";
      const title = params.title ?? existing?.title ?? null;
      const lastModel = params.lastModel ?? existing?.lastModel ?? null;
      const authUser = params.authUser || (sameConversation ? existing?.authUser : undefined);
      const nextCursor =
        params.rpcCursor === null
          ? undefined
          : params.rpcCursor !== undefined
            ? params.rpcCursor
            : sameConversation
              ? existing?.rpcCursor
              : undefined;
      const cursorSame =
        existing?.rpcCursor?.rid === nextCursor?.rid &&
        existing?.rpcCursor?.rcid === nextCursor?.rcid;
      if (!params.touch && existing && existing.conversationId === params.conversationId &&
          existing.url === params.url && existing.title === title && existing.lastModel === lastModel &&
          existing.lastFeature === params.lastFeature && existing.authUser === authUser &&
          existing.origin === origin && cursorSame) return existing;

      const now = new Date().toISOString();
      const record: ManagedSessionRecord = {
        sessionKey: params.sessionKey,
        conversationId: params.conversationId,
        url: params.url,
        title,
        lastModel,
        lastFeature: params.lastFeature,
        origin,
        ...(authUser ? { authUser } : {}),
        ...(nextCursor ? { rpcCursor: nextCursor } : {}),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      await this.save({ ...data, sessions: { ...data.sessions, [params.sessionKey]: record } });
      return record;
    });
  }

  sweepExpired(
    ttlMs: number,
    nowMs: number,
    isProtected: (record: ManagedSessionRecord) => boolean,
    beforeRemove?: (records: ManagedSessionRecord[]) => Promise<void>,
  ): Promise<ManagedSessionRecord[]> {
    return this.mutate(async () => {
      if (ttlMs <= 0) return [];
      const data = await this.load(true, true);
      const expired = Object.values(data.sessions).filter((record) =>
        record.origin === "mcp" &&
        nowMs - Date.parse(record.updatedAt) >= ttlMs &&
        !isProtected(record),
      );
      if (expired.length === 0) return expired;
      await beforeRemove?.(expired);
      // Re-check protection after async beforeRemove so a session leased during
      // the await is never deleted out from under an active job.
      const stillExpired = expired.filter((record) => !isProtected(record));
      if (stillExpired.length === 0) return [];
      const sessions = { ...data.sessions };
      for (const record of stillExpired) delete sessions[record.sessionKey];
      await this.save({ ...data, sessions });
      return stillExpired;
    });
  }

  delete(
    sessionKey: string,
    beforeRemove?: (record: ManagedSessionRecord, records: ManagedSessionRecord[]) => Promise<void>,
  ): Promise<boolean> {
    return this.mutate(async () => {
      const data = await this.load(true, true);
      if (!Object.hasOwn(data.sessions, sessionKey)) return false;
      await beforeRemove?.(data.sessions[sessionKey]!, Object.values(data.sessions));
      const sessions = { ...data.sessions };
      delete sessions[sessionKey];
      await this.save({ ...data, sessions });
      return true;
    });
  }

  clear(beforeRemove?: (records: ManagedSessionRecord[]) => Promise<void>): Promise<number> {
    return this.mutate(async () => {
      const data = await this.load(true, true);
      const records = Object.values(data.sessions);
      if (records.length > 0) {
        await beforeRemove?.(records);
        await this.save({ ...data, sessions: {} });
      }
      return records.length;
    });
  }
}
