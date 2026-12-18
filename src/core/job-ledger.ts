import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { GeminiFeature } from "../types.js";

export type JobAcceptState =
  | "QUEUED_LOCAL"
  | "ACCEPTED_REMOTE"
  | "ACCEPT_UNKNOWN"
  | "COMPLETED"
  | "FAILED"
  | "STOPPED";

export interface DurableJobLedgerEntry {
  jobId: string;
  acceptState: JobAcceptState;
  status: string;
  feature: GeminiFeature;
  requestedModel?: string;
  reportedModel?: string | null;
  modelDowngraded?: boolean;
  authUser?: string;
  accountIdentity?: string;
  conversationId?: string | null;
  responseId?: string;
  turnIndex?: number | null;
  disposable: boolean;
  saveToFile?: string;
  overwriteSaveFile?: boolean;
  maxResponseChars?: number;
  startedAt: number;
  updatedAt: number;
  savedFile?: { path: string; bytes: number };
  error?: string;
  recoveryHandle?: string;
}

export interface StatelessTaskHandleClaims {
  j: string; // jobId
  u?: string; // authUser slot
  a?: string; // immutable accountIdentity hash
  c: string; // remote conversationId (cid)
  t?: number; // turnIndex
  f?: GeminiFeature;
  m?: string; // requested model, even when the local entry has expired
  d?: boolean; // disposable (delete on harvest)
  s: number; // startedAt epoch ms
  e: number; // expiresAt epoch ms
}

const LEDGER_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_LEDGER_ENTRIES = 400;
const HANDLE_PREFIX = "hdl_";

export function encodeStatelessTaskHandle(
  claims: Omit<StatelessTaskHandleClaims, "e"> & { ttlMs?: number },
  secret: string,
): string {
  const full: StatelessTaskHandleClaims = {
    j: claims.j,
    ...(claims.u ? { u: claims.u } : {}),
    ...(claims.a ? { a: claims.a } : {}),
    c: claims.c,
    ...(typeof claims.t === "number" ? { t: claims.t } : {}),
    ...(claims.f ? { f: claims.f } : {}),
    ...(claims.m ? { m: claims.m } : {}),
    ...(claims.d ? { d: true } : {}),
    s: claims.s,
    e: claims.s + Math.max(60_000, claims.ttlMs ?? LEDGER_TTL_MS),
  };
  const body = Buffer.from(JSON.stringify(full), "utf8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", secret)
    .update(`sep2663:${body}`, "utf8")
    .digest("hex")
    .slice(0, 32);
  return `${HANDLE_PREFIX}${body}.${sig}`;
}

export function decodeStatelessTaskHandle(
  token: string,
  secret: string,
  now = Date.now(),
): StatelessTaskHandleClaims | null {
  if (!token || !token.startsWith(HANDLE_PREFIX) || !secret) return null;
  const rest = token.slice(HANDLE_PREFIX.length);
  const dotIdx = rest.indexOf(".");
  if (dotIdx <= 0) return null;
  const body = rest.slice(0, dotIdx);
  const sig = rest.slice(dotIdx + 1);
  if (sig.length !== 32) return null;

  const expected = crypto
    .createHmac("sha256", secret)
    .update(`sep2663:${body}`, "utf8")
    .digest("hex")
    .slice(0, 32);
  try {
    if (!crypto.timingSafeEqual(Buffer.from(sig, "utf8"), Buffer.from(expected, "utf8"))) {
      return null;
    }
    const parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as StatelessTaskHandleClaims;
    if (!parsed || typeof parsed.j !== "string" || typeof parsed.c !== "string") return null;
    if (typeof parsed.e === "number" && now > parsed.e) return null;
    return parsed;
  } catch {
    return null;
  }
}

export class DurableJobLedger {
  private readonly entries = new Map<string, DurableJobLedgerEntry>();
  private loadPromise: Promise<void> | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private hmacSecret: string;
  private readonly explicitSecretProvided: boolean;

  constructor(
    public readonly filePath: string,
    secretSeed?: string,
  ) {
    if (secretSeed && secretSeed.trim().length >= 16) {
      this.hmacSecret = secretSeed.trim();
      this.explicitSecretProvided = true;
    } else {
      // Cryptographically random secret (persisted on first flush/load, never derived from predictable filePath!)
      this.hmacSecret = crypto.randomBytes(32).toString("hex");
      this.explicitSecretProvided = false;
    }
  }

  getSecret(): string {
    return this.hmacSecret;
  }

  private ensureLoaded(): Promise<void> {
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = (async () => {
      try {
        const raw = await fs.readFile(this.filePath, "utf8");
        const parsed = JSON.parse(raw) as { hmacSecret?: string; entries?: DurableJobLedgerEntry[] };
        if (!this.explicitSecretProvided && typeof parsed?.hmacSecret === "string" && parsed.hmacSecret.length >= 32) {
          this.hmacSecret = parsed.hmacSecret;
        }
        const now = Date.now();
        for (const item of parsed?.entries ?? []) {
          if (!item?.jobId || now - (item.updatedAt || 0) > LEDGER_TTL_MS) continue;
          if (item.acceptState === "QUEUED_LOCAL" && !item.conversationId) {
            this.entries.set(item.jobId, {
              ...item,
              acceptState: "ACCEPT_UNKNOWN",
              status: "failed",
              error:
                "ACCEPT_UNKNOWN: daemon restarted before upstream conversationId ACK was received; refusing blind replay to prevent duplicate execution.",
              updatedAt: now,
            });
          } else {
            this.entries.set(item.jobId, item);
          }
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return;
        this.loadPromise = null;
        throw err;
      }
    })();
    return this.loadPromise;
  }

  private scheduleFlush(): Promise<void> {
    const nextWrite = this.writeChain.then(async () => {
      const now = Date.now();
      const unexpired = Array.from(this.entries.values())
        .filter((e) => now - e.updatedAt <= LEDGER_TTL_MS)
        .sort((a, b) => b.updatedAt - a.updatedAt);

      // Protect all active jobs AND terminal tombstones with valid recovery handles from premature eviction
      const protectedEntries: DurableJobLedgerEntry[] = [];
      const evictableEntries: DurableJobLedgerEntry[] = [];
      for (const e of unexpired) {
        const isProtected =
          e.acceptState === "QUEUED_LOCAL" ||
          e.acceptState === "ACCEPTED_REMOTE" ||
          e.acceptState === "STOPPED" ||
          e.acceptState === "ACCEPT_UNKNOWN" ||
          Boolean(e.recoveryHandle);
        if (isProtected) protectedEntries.push(e);
        else evictableEntries.push(e);
      }
      // Protected entries can exceed the soft cap. Retain a bounded tail of results
      // without recovery handles, including failures before the first remote ACK.
      const budgetForEvictable = Math.max(32, MAX_LEDGER_ENTRIES - protectedEntries.length);
      const kept = [...protectedEntries, ...evictableEntries.slice(0, budgetForEvictable)];
      this.entries.clear();
      for (const e of kept) this.entries.set(e.jobId, e);

      await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
      const tmp = `${this.filePath}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
      const doc = {
        version: 1,
        ...(!this.explicitSecretProvided ? { hmacSecret: this.hmacSecret } : {}),
        entries: kept,
      };
      try {
        await fs.writeFile(tmp, JSON.stringify(doc, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
        await fs.chmod(tmp, 0o600).catch(() => {});
        await fs.rename(tmp, this.filePath);
        await fs.chmod(this.filePath, 0o600).catch(() => {});
      } catch (err) {
        await fs.unlink(tmp).catch(() => {});
        throw err;
      }
    });
    // Keep writeChain alive for subsequent operations while surfacing write failure to current caller
    this.writeChain = nextWrite.catch(() => {});
    return nextWrite;
  }

  async upsert(patch: Partial<DurableJobLedgerEntry> & { jobId: string }): Promise<DurableJobLedgerEntry> {
    await this.ensureLoaded();
    const prev = this.entries.get(patch.jobId);
    const now = Date.now();
    const merged: DurableJobLedgerEntry = {
      jobId: patch.jobId,
      acceptState: patch.acceptState ?? prev?.acceptState ?? "QUEUED_LOCAL",
      status: patch.status ?? prev?.status ?? "running",
      feature: patch.feature ?? prev?.feature ?? "default",
      requestedModel: prev?.requestedModel ?? patch.requestedModel,
      reportedModel: patch.reportedModel === undefined ? prev?.reportedModel : patch.reportedModel,
      modelDowngraded: patch.modelDowngraded ?? prev?.modelDowngraded,
      authUser: patch.authUser ?? prev?.authUser,
      accountIdentity: patch.accountIdentity ?? prev?.accountIdentity,
      conversationId: patch.conversationId !== undefined ? patch.conversationId : prev?.conversationId,
      responseId: patch.responseId ?? prev?.responseId,
      turnIndex: patch.turnIndex !== undefined ? patch.turnIndex : prev?.turnIndex,
      disposable: patch.disposable ?? prev?.disposable ?? true,
      saveToFile: patch.saveToFile ?? prev?.saveToFile,
      overwriteSaveFile: patch.overwriteSaveFile ?? prev?.overwriteSaveFile,
      maxResponseChars: patch.maxResponseChars ?? prev?.maxResponseChars,
      startedAt: patch.startedAt ?? prev?.startedAt ?? now,
      updatedAt: patch.updatedAt ?? now,
      savedFile: patch.savedFile ?? prev?.savedFile,
      error: patch.error !== undefined ? patch.error : prev?.error,
      recoveryHandle: prev?.recoveryHandle,
    };
    if (merged.conversationId) {
      merged.recoveryHandle = encodeStatelessTaskHandle(
        {
          j: merged.jobId,
          u: merged.authUser,
          a: merged.accountIdentity,
          c: merged.conversationId,
          t: merged.turnIndex ?? 0,
          f: merged.feature,
          m: merged.requestedModel,
          d: merged.disposable,
          s: merged.startedAt,
        },
        this.hmacSecret,
      );
      if (merged.acceptState === "QUEUED_LOCAL") {
        merged.acceptState = "ACCEPTED_REMOTE";
      }
    }
    this.entries.set(patch.jobId, merged);
    await this.scheduleFlush();
    return merged;
  }

  async get(jobIdOrHandle: string): Promise<DurableJobLedgerEntry | null> {
    await this.ensureLoaded();
    const direct = this.entries.get(jobIdOrHandle);
    if (direct) return direct;

    const claims = decodeStatelessTaskHandle(jobIdOrHandle, this.hmacSecret);
    if (!claims) return null;
    const byClaimId = this.entries.get(claims.j);
    if (byClaimId) return byClaimId;

    return {
      jobId: claims.j,
      acceptState: "ACCEPTED_REMOTE",
      status: "running",
      feature: claims.f ?? "default",
      requestedModel: claims.m,
      authUser: claims.u,
      accountIdentity: claims.a,
      conversationId: claims.c,
      turnIndex: claims.t ?? 0,
      disposable: Boolean(claims.d),
      startedAt: claims.s,
      updatedAt: claims.s,
      recoveryHandle: jobIdOrHandle,
    };
  }

  async flush(): Promise<void> {
    await this.writeChain;
  }
}
