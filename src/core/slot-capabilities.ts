import type { GeminiDriver } from "../drivers/types.js";
import type { GeminiFeature, ModelOption } from "../types.js";
import {
  buildSignedOutCapability,
  checkSlotSupportsModel,
  classifyReportedModelRank,
  classifySubscriptionTier,
  computeRemainingQuotaWeight,
  effectiveMaxRank,
  extractQuotaWindows,
  inferMaxRankFromCatalog,
  isNotSignedInError,
  isUsageRpcSchemaUnsupportedError,
  matchModelInCatalog,
  normalizeModelKey,
  requiredModelRank,
  resolveEffectiveRequestedModel,
  toPublicSlotSummary,
  type SlotCapability,
  type SlotCapabilityPublicSummary,
  type SlotResolutionResult,
} from "./slot-model-catalog.js";

export {
  checkSlotSupportsModel,
  classifyReportedModelRank,
  effectiveMaxRank,
  matchModelInCatalog,
  requiredModelRank,
  resolveEffectiveRequestedModel,
  toPublicSlotSummary,
  type SlotCapability,
  type SlotCapabilityPublicSummary,
  type SlotResolutionResult,
};

const HEALTHY_PROBE_TTL_MS = 5 * 60_000;
const UNSUPPORTED_PROBE_TTL_MS = 10 * 60_000;
const DOWNGRADE_COOLDOWN_MS = 30 * 60_000;
const AUTO_DISCOVERY_SLOTS = ["0", "1", "2", "3", "4"];

export class SlotCapabilityRouter {
  private readonly capabilities = new Map<string, SlotCapability>();
  private readonly inFlightProbes = new Map<string, Promise<SlotCapability | null>>();
  private readonly latestProbeSeq = new Map<string, number>();
  private readonly disabledSlots = new Set<string>();
  private readonly swrrWeights = new Map<string, Map<string, number>>();
  private probeSeqCounter = 0;
  private generation = 0;
  private cursor = 0;
  private usageRpcUnsupportedUntil = 0;

  constructor(
    private readonly driver: GeminiDriver,
    private readonly getInFlightCount: (slot: string) => number,
    private readonly getQuotaCooldownUntil: (slot: string) => number,
  ) {}

  invalidateAll(): void {
    this.generation += 1;
    this.capabilities.clear();
    this.inFlightProbes.clear();
    this.swrrWeights.clear();
    this.usageRpcUnsupportedUntil = 0;
  }

  private deduplicateByIdentity(caps: SlotCapability[]): SlotCapability[] {
    const primarySlot = this.driver.config?.primarySlot?.trim();
    const poolSet = new Set(this.getConfiguredCandidates());
    const rankSlot = (s: string) => (primarySlot && s === primarySlot ? 0 : poolSet.has(s) ? 1 : 2);
    const sorted = [...caps].sort((a, b) => {
      const rDiff = rankSlot(a.authUser) - rankSlot(b.authUser);
      return rDiff !== 0 ? rDiff : Number(a.authUser) - Number(b.authUser);
    });
    const seenIds = new Set<string>();
    const out: SlotCapability[] = [];
    for (const c of sorted) {
      if (c.signedIn && c.accountIdentity) {
        if (seenIds.has(c.accountIdentity)) continue;
        seenIds.add(c.accountIdentity);
      }
      out.push(c);
    }
    return out.sort((a, b) => Number(a.authUser) - Number(b.authUser));
  }

  disableSlot(authUser: string): void {
    const slot = authUser.trim();
    if (slot && /^\d+$/.test(slot)) {
      this.disabledSlots.add(String(Number(slot)));
      this.swrrWeights.clear();
    }
  }

  enableSlot(authUser: string): void {
    const slot = authUser.trim();
    if (slot && /^\d+$/.test(slot)) {
      this.disabledSlots.delete(String(Number(slot)));
      this.swrrWeights.clear();
    }
  }

  isSlotDisabled(authUser: string): boolean {
    const clean = authUser.trim();
    return /^\d+$/.test(clean) ? this.disabledSlots.has(String(Number(clean))) : false;
  }

  getDisabledSlots(): string[] {
    return Array.from(this.disabledSlots).sort((a, b) => Number(a) - Number(b));
  }

  clearSlotPenalties(authUser?: string): void {
    const clean = authUser?.trim();
    this.usageRpcUnsupportedUntil = 0;
    const clearOne = (cap: SlotCapability) => {
      delete cap.downgradedUntil;
      delete cap.downgradedCapRank;
      cap.unsupportedModels?.clear();
      cap.checkedAt = 0;
      if (cap.signedIn) {
        cap.quotaExhausted = false;
        if (cap.subscriptionTier === null && !cap.availableModels) {
          cap.maxSupportedRank = 3;
        }
        cap.supportsAdvancedModels = effectiveMaxRank(cap, Date.now()) >= 2;
        if (cap.reason && /downgraded|unavailable/i.test(cap.reason)) {
          delete cap.reason;
        }
      }
    };
    this.swrrWeights.clear();
    if (clean && /^\d+$/.test(clean)) {
      const cap = this.capabilities.get(String(Number(clean)));
      if (cap) clearOne(cap);
    } else {
      for (const cap of this.capabilities.values()) {
        clearOne(cap);
      }
    }
  }

  hasMultipleSignedInOrConfiguredSlots(): boolean {
    const configured = this.getConfiguredCandidates().filter((s) => !this.disabledSlots.has(s));
    if (configured.length > 1) return true;
    let signedInCount = 0;
    for (const cap of this.capabilities.values()) {
      if (cap.signedIn && !this.disabledSlots.has(cap.authUser)) {
        signedInCount += 1;
        if (signedInCount > 1) return true;
      }
    }
    return false;
  }

  recordAccountIdentity(authUser: string | undefined, accountIdentity: string | undefined): void {
    const slot = authUser?.trim();
    const id = accountIdentity?.trim();
    if (!slot || !id) return;
    const prev = this.capabilities.get(slot);
    if (prev) {
      prev.accountIdentity = id;
    }
  }

  getAccountIdentity(authUser: string | undefined): string | undefined {
    const slot = authUser?.trim() || this.driver.config?.authUser?.trim() || "0";
    return this.capabilities.get(slot)?.accountIdentity;
  }

  /**
   * Returns an immutable per-account mutex key (`gaia/email` identity hash when known,
   * otherwise canonical slot key) so distinct Google accounts never block each other on
   * a global Carbon semaphore and `/u/N` index drift is detected.
   */
  getCanonicalAccountKey(authUser: string | undefined): string {
    const slot = authUser?.trim() || this.driver.config?.authUser?.trim() || "0";
    const id = this.capabilities.get(slot)?.accountIdentity;
    return id ? `acct:${id}` : `slot:${slot}`;
  }

  /**
   * Zero-tolerance identity check before cross-channel/DOM fallback: returns false if
   * the slot's observed accountIdentity drifted away from the job's bound identity.
   */
  verifySlotIdentity(authUser: string | undefined, expectedIdentity: string | undefined): boolean {
    if (!expectedIdentity) return true;
    const slot = authUser?.trim() || this.driver.config?.authUser?.trim() || "0";
    const observed = this.capabilities.get(slot)?.accountIdentity;
    if (!observed) return true;
    return observed === expectedIdentity;
  }

  getConfiguredCandidates(): string[] {
    const out: string[] = [];
    const add = (s?: string) => {
      const clean = s?.trim();
      if (clean && /^\d+$/.test(clean)) {
        const canonical = String(Number(clean));
        if (!out.includes(canonical)) out.push(canonical);
      }
    };
    add(this.driver.config?.primarySlot);
    for (const s of this.driver.config?.authUserPool ?? []) add(s);
    add(this.driver.config?.authUser);
    return out;
  }

  private getDiscoveryCandidates(): string[] {
    const out = this.getConfiguredCandidates();
    for (const s of AUTO_DISCOVERY_SLOTS) {
      if (!out.includes(s)) out.push(s);
    }
    return out;
  }

  private canProbeSlot(): boolean {
    return typeof this.driver.getUsage === "function";
  }

  async probeSlot(authUser: string, forceRefresh = false): Promise<SlotCapability | null> {
    if (!this.canProbeSlot()) return null;
    const now = Date.now();
    const existing = this.capabilities.get(authUser);
    if (!forceRefresh && existing) {
      const ttl = existing.signedIn && existing.supportsAdvancedModels ? HEALTHY_PROBE_TTL_MS : UNSUPPORTED_PROBE_TTL_MS;
      if (now - existing.checkedAt < ttl) {
        return existing;
      }
    }
    const inflight = this.inFlightProbes.get(authUser);
    if (inflight && !forceRefresh) return inflight;

    const startGeneration = this.generation;
    const probeSeq = ++this.probeSeqCounter;
    this.latestProbeSeq.set(authUser, probeSeq);
    const isCurrentProbe = (): boolean =>
      this.generation === startGeneration && this.latestProbeSeq.get(authUser) === probeSeq;

    let task!: Promise<SlotCapability | null>;
    task = (async (): Promise<SlotCapability | null> => {
      try {
        const skipUsageRpc = !forceRefresh && Date.now() < this.usageRpcUnsupportedUntil;
        const usage = skipUsageRpc
          ? { ok: false as const, error: "cached ViewerRpcs unsupported" }
          : await this.driver.getUsage!({ authUser, forceRefresh });
        if (!isCurrentProbe()) {
          return this.capabilities.get(authUser) ?? null;
        }
        const checkedAt = Date.now();
        const prev = this.capabilities.get(authUser);

        let usageRpcUnsupported = skipUsageRpc;
        if (!usage?.ok) {
          if (isNotSignedInError(usage?.error)) {
            const cap = buildSignedOutCapability(authUser, checkedAt, usage?.error);
            if (!isCurrentProbe()) return this.capabilities.get(authUser) ?? null;
            this.capabilities.set(authUser, cap);
            return cap;
          }
          if (isUsageRpcSchemaUnsupportedError(usage?.error)) {
            usageRpcUnsupported = true;
            if (isCurrentProbe()) {
              this.usageRpcUnsupportedUntil = checkedAt + UNSUPPORTED_PROBE_TTL_MS;
            }
          } else {
            // Transient error (extension disconnected, timeout, etc.) — don't falsely blacklist slot
            return prev ?? null;
          }
        }

        // Also fetch per-account real model catalog zero-tab (otAQ7b) when available
        let availableModels: ModelOption[] | undefined = prev?.availableModels;
        let freshCatalogLoaded = false;
        if (typeof this.driver.listModels === "function") {
          try {
            const lm = await this.driver.listModels({ authUser, forceRefresh, fastOnly: true });
            if (!isCurrentProbe()) {
              return this.capabilities.get(authUser) ?? null;
            }
            if (lm?.gateSnapshot?.status === "needs_login") {
              const cap = buildSignedOutCapability(authUser, Date.now(), lm.gateSnapshot.actionRequired);
              this.capabilities.set(authUser, cap);
              return cap;
            }
            if (Array.isArray(lm?.models) && lm.models.length > 0) {
              availableModels = lm.models;
              freshCatalogLoaded = true;
            }
          } catch (err) {
            if (!isCurrentProbe()) {
              return this.capabilities.get(authUser) ?? null;
            }
            if (usageRpcUnsupported && isNotSignedInError(err instanceof Error ? err.message : String(err))) {
              const cap = buildSignedOutCapability(authUser, checkedAt, err instanceof Error ? err.message : undefined);
              this.capabilities.set(authUser, cap);
              return cap;
            }
            // Non-fatal: retain previous catalog if any, tier & runtime checks still guard
          }
        }

        if (!isCurrentProbe()) {
          return this.capabilities.get(authUser) ?? null;
        }
        // Anti-phantom-revival guard: if usage RPC failed/unsupported AND listModels yielded
        // no live signed-in catalog proof, refuse to fabricate signedIn=true or revive a signed-out slot.
        if (!usage?.ok && !freshCatalogLoaded) {
          return this.capabilities.get(authUser) ?? prev ?? null;
        }
        // Re-read live slot state after all awaits so concurrent recordModelDowngrade /
        // recordModelUnavailable mutations recorded while listModels was in flight are preserved.
        const latest = this.capabilities.get(authUser);
        const nowCommit = Date.now();
        const preserveDowngrade =
          latest && typeof latest.downgradedUntil === "number" && nowCommit < latest.downgradedUntil
            ? { downgradedUntil: latest.downgradedUntil, downgradedCapRank: latest.downgradedCapRank }
            : {};
        const preserveUnsupported = latest?.unsupportedModels
          ? { unsupportedModels: new Map(latest.unsupportedModels) }
          : {};
        if (!availableModels && latest?.availableModels) {
          availableModels = latest.availableModels;
        }

        const tierInfo = usage?.ok
          ? classifySubscriptionTier(usage.subscriptionTier)
          : (() => {
              const catalogRank = inferMaxRankFromCatalog(availableModels);
              const maxRank = catalogRank ?? 3;
              return {
                maxSupportedRank: maxRank,
                tierPriority: maxRank >= 3 ? 2 : maxRank >= 2 ? 1 : 0,
                supportsAdvancedModels: maxRank >= 2,
                reason: undefined as string | undefined,
              };
            })();
        const quota = usage?.ok
          ? extractQuotaWindows(usage)
          : { fiveHourUsed: null, weeklyUsed: null, quotaExhausted: false };
        const accountIdentity =
          (usage?.ok && usage.accountIdentity) || latest?.accountIdentity || prev?.accountIdentity;
        const cap: SlotCapability = {
          authUser,
          ...(accountIdentity ? { accountIdentity } : {}),
          checkedAt: nowCommit,
          signedIn: true,
          subscriptionTier: usage?.ok ? (usage.subscriptionTier ?? null) : null,
          supportsAdvancedModels: tierInfo.supportsAdvancedModels,
          maxSupportedRank: tierInfo.maxSupportedRank,
          tierPriority: tierInfo.tierPriority,
          fiveHourUsed: quota.fiveHourUsed,
          weeklyUsed: quota.weeklyUsed,
          quotaExhausted: quota.quotaExhausted,
          ...(availableModels ? { availableModels } : {}),
          ...(tierInfo.reason ? { reason: tierInfo.reason } : {}),
          ...preserveDowngrade,
          ...preserveUnsupported,
        };
        // Recompute supportsAdvancedModels using both tier and actual model catalog
        cap.supportsAdvancedModels = effectiveMaxRank(cap, nowCommit) >= 2;
        this.capabilities.set(authUser, cap);
        return cap;
      } catch {
        return this.capabilities.get(authUser) ?? null;
      } finally {
        if (this.inFlightProbes.get(authUser) === task) {
          this.inFlightProbes.delete(authUser);
        }
      }
    })();

    this.inFlightProbes.set(authUser, task);
    return task;
  }

  async probeSlots(slots: string[], forceRefresh = false): Promise<SlotCapability[]> {
    if (!this.canProbeSlot() || slots.length === 0) return [];
    const results = await Promise.all(slots.map((s) => this.probeSlot(s, forceRefresh)));
    return results.filter((c): c is SlotCapability => c !== null);
  }

  recordModelDowngrade(
    authUser: string | undefined,
    requestedModel: string | null | undefined,
    reportedModel: string | null | undefined,
  ): void {
    const slot = authUser?.trim() || this.driver.config?.authUser?.trim();
    if (!slot || !/^\d+$/.test(slot)) return;
    const now = Date.now();
    const repRank = classifyReportedModelRank(reportedModel);
    const capRank = repRank >= 0 ? repRank : 1;
    const prev = this.capabilities.get(slot);
    const reason = `model downgraded (${requestedModel || "advanced"} -> ${reportedModel || "lower tier"})`;
    const unsupportedModels = new Map(prev?.unsupportedModels ?? []);
    if (requestedModel) {
      unsupportedModels.set(normalizeModelKey(requestedModel), { until: now + DOWNGRADE_COOLDOWN_MS, reason });
    }
    const next: SlotCapability = prev
      ? {
          ...prev,
          downgradedUntil: now + DOWNGRADE_COOLDOWN_MS,
          downgradedCapRank:
            typeof prev.downgradedCapRank === "number" &&
            typeof prev.downgradedUntil === "number" &&
            now < prev.downgradedUntil
              ? Math.min(prev.downgradedCapRank, capRank)
              : capRank,
          unsupportedModels,
          reason,
        }
      : {
          authUser: slot,
          checkedAt: now,
          signedIn: true,
          subscriptionTier: null,
          supportsAdvancedModels: capRank >= 2,
          maxSupportedRank: capRank,
          tierPriority: capRank >= 2 ? 1 : 0,
          fiveHourUsed: null,
          weeklyUsed: null,
          quotaExhausted: false,
          downgradedUntil: now + DOWNGRADE_COOLDOWN_MS,
          downgradedCapRank: capRank,
          unsupportedModels,
          reason,
        };
    this.capabilities.set(slot, next);

    // Refresh live subscriptionTier & model catalog in background so expired Ultra is picked up immediately
    if (this.canProbeSlot()) {
      void this.probeSlot(slot, true).catch(() => {});
    }
  }

  recordSlotSignedOut(authUser: string | undefined, reason?: string): void {
    const slot = authUser?.trim() || this.driver.config?.authUser?.trim();
    if (!slot || !/^\d+$/.test(slot)) return;
    this.latestProbeSeq.set(slot, ++this.probeSeqCounter);
    this.inFlightProbes.delete(slot);
    this.capabilities.set(slot, buildSignedOutCapability(slot, Date.now(), reason));
  }

  recordModelUnavailable(authUser: string | undefined, requestedModel: string): void {
    const slot = authUser?.trim() || this.driver.config?.authUser?.trim();
    if (!slot || !/^\d+$/.test(slot)) return;
    const now = Date.now();
    const prev = this.capabilities.get(slot);
    const unsupportedModels = new Map(prev?.unsupportedModels ?? []);
    unsupportedModels.set(normalizeModelKey(requestedModel), {
      until: now + DOWNGRADE_COOLDOWN_MS, reason: `model "${requestedModel}" explicitly disabled on slot ${slot}`,
    });
    if (prev) {
      if (!prev.signedIn) return;
      this.capabilities.set(slot, {
        ...prev,
        unsupportedModels,
        reason: `model "${requestedModel}" unavailable on slot ${slot}`,
      });
    } else {
      this.capabilities.set(slot, {
        authUser: slot,
        checkedAt: now,
        signedIn: true,
        subscriptionTier: null,
        supportsAdvancedModels: true,
        maxSupportedRank: 3,
        tierPriority: 1,
        fiveHourUsed: null,
        weeklyUsed: null,
        quotaExhausted: false,
        unsupportedModels,
        reason: `model "${requestedModel}" unavailable on slot ${slot}`,
      });
    }
  }

  async getAllSummaries(opts?: { forceRefresh?: boolean; includeDiscovery?: boolean }): Promise<SlotCapabilityPublicSummary[]> {
    const configured = this.getConfiguredCandidates();
    const configuredSet = new Set(configured);
    const defaultSlot = this.driver.config?.authUser?.trim();
    const primarySlot = this.driver.config?.primarySlot?.trim();
    const base = opts?.includeDiscovery ? this.getDiscoveryCandidates() : configured;
    const targetSet = new Set<string>(base.length > 0 ? base : [...AUTO_DISCOVERY_SLOTS]);
    for (const disabled of this.disabledSlots) targetSet.add(disabled);
    if (primarySlot && /^\d+$/.test(primarySlot)) targetSet.add(primarySlot);
    const targets = Array.from(targetSet).sort((a, b) => Number(a) - Number(b));
    const rawCaps = await this.probeSlots(targets, Boolean(opts?.forceRefresh));
    const caps = this.deduplicateByIdentity(rawCaps);
    const now = Date.now();
    return caps.map((c) =>
      toPublicSlotSummary(c, now, {
        inPool: configuredSet.has(c.authUser),
        isDefault: defaultSlot !== undefined && defaultSlot === c.authUser,
        isPrimary: primarySlot !== undefined && primarySlot !== "" && primarySlot === c.authUser,
        disabled: this.disabledSlots.has(c.authUser),
        inFlight: this.getInFlightCount(c.authUser),
        cooldownUntil: this.getQuotaCooldownUntil(c.authUser),
      }),
    );
  }

  async selectBestDefaultSlot(minRank = 2): Promise<string | undefined> {
    const res = await this.resolveSlotForAsk({
      model: minRank >= 3 ? "Carbon" : minRank >= 2 ? "Neon" : "Hydrogen",
    });
    return res.authUser;
  }

  private pickBestFromCandidates(
    candidates: SlotCapability[],
    model: string | undefined,
    feature: GeminiFeature | undefined,
    now: number,
    requireUncooled = false,
  ): SlotCapability | undefined {
    const deduped = this.deduplicateByIdentity(candidates);
    const capable = deduped.filter(
      (c) => !this.disabledSlots.has(c.authUser) && checkSlotSupportsModel(c, model, feature, now).supported,
    );
    if (capable.length === 0) return undefined;

    const notCooled = capable.filter(
      (c) => !c.quotaExhausted && this.getQuotaCooldownUntil(c.authUser) <= now,
    );
    if (requireUncooled && notCooled.length === 0) return undefined;
    const active = notCooled.length > 0 ? notCooled : capable;

    // 1. Primary-first mode: if a primarySlot is configured and healthy/uncooled, always prefer it first
    const primarySlot = this.driver.config?.primarySlot?.trim();
    if (primarySlot) {
      const primaryCandidate = active.find((c) => c.authUser === primarySlot);
      if (primaryCandidate) {
        return primaryCandidate;
      }
    }

    if (active.length === 1) return active[0];

    // 2. Quota-proportional mode (Smooth Weighted Round-Robin among highest tierPriority candidates)
    const maxTier = Math.max(...active.map((c) => c.tierPriority));
    const topTier = active.filter((c) => c.tierPriority === maxTier);
    if (topTier.length === 1) return topTier[0];

    // Prefer least-loaded slots first when concurrency differs; among tied load, use SWRR by remaining quota
    const minInFlight = Math.min(...topTier.map((c) => this.getInFlightCount(c.authUser)));
    const leastLoaded = topTier.filter((c) => this.getInFlightCount(c.authUser) === minInFlight);
    if (leastLoaded.length === 1) return leastLoaded[0];

    const setKey = leastLoaded.map((c) => c.authUser).sort((a, b) => Number(a) - Number(b)).join(",");
    let bucket = this.swrrWeights.get(setKey);
    if (!bucket) {
      bucket = new Map<string, number>();
      this.swrrWeights.set(setKey, bucket);
    }
    let totalWeight = 0;
    let best: SlotCapability = leastLoaded[0];
    let bestCurrent = Number.NEGATIVE_INFINITY;
    for (const c of leastLoaded) {
      const w = Math.max(1, computeRemainingQuotaWeight(c));
      totalWeight += w;
      const nextCurrent = (bucket.get(c.authUser) ?? 0) + w;
      bucket.set(c.authUser, nextCurrent);
      if (nextCurrent > bestCurrent) {
        bestCurrent = nextCurrent;
        best = c;
      }
    }
    bucket.set(best.authUser, bestCurrent - totalWeight);
    return best;
  }

  async resolveSlotForAsk(opts: {
    explicitAuthUser?: string;
    sessionAuthUser?: string;
    model?: string;
    feature?: GeminiFeature;
    excludeSlots?: string[];
  }): Promise<SlotResolutionResult> {
    const reqRank = requiredModelRank(opts.model, opts.feature);
    const modelLabel = resolveEffectiveRequestedModel(opts.model, opts.feature);
    const excluded = new Set(opts.excludeSlots ?? []);
    const now = Date.now();
    const canProbe = this.canProbeSlot();

    // Case 1: Explicit authUser or pinned existing session
    const pinned = opts.explicitAuthUser ?? opts.sessionAuthUser;
    if (pinned) {
      if (canProbe) {
        const cap = await this.probeSlot(pinned, false);
        if (cap) {
          const check = checkSlotSupportsModel(cap, opts.model, opts.feature, now);
          if (!check.supported) {
            const allCaps = await this.probeSlots(this.getDiscoveryCandidates(), false);
            const alts = allCaps
              .filter((c) => c.authUser !== pinned && checkSlotSupportsModel(c, opts.model, opts.feature, now).supported)
              .map((c) => c.authUser);
            const altHint =
              alts.length > 0
                ? ` Eligible slots for "${modelLabel}": [${alts.join(", ")}]. Omit authUser to auto-route.`
                : ` No other signed-in slot supports "${modelLabel}".`;
            return {
              authUser: pinned,
              eligibleAlternatives: alts,
              blockedReason: `UNSUPPORTED_ACCOUNT_MODEL: Account slot "${pinned}" cannot select model "${modelLabel}" (${check.reason}).${altHint}`,
            };
          }
        }
      }
      return { authUser: pinned };
    }

    // Case 2: Auto-routed request
    const configured = this.getConfiguredCandidates();
    if (!canProbe) {
      // Offline/mock fallback: round-robin configured pool while still respecting recorded runtime downgrades
      const pool = configured.filter((s) => !excluded.has(s) && !this.disabledSlots.has(s));
      if (pool.length === 0) {
        const defaultSlot = this.driver.config?.authUser;
        if (defaultSlot !== undefined && !excluded.has(defaultSlot) && !this.disabledSlots.has(defaultSlot)) {
          return { authUser: defaultSlot };
        }
        if (excluded.size > 0 || this.disabledSlots.size > 0) {
          return {
            blockedReason: `QUOTA_EXHAUSTED: All candidate Google account slots have been excluded or disabled ([${Array.from(new Set([...excluded, ...this.disabledSlots])).join(", ")}]).`,
          };
        }
        return { authUser: undefined };
      }
      const viable = pool.filter((slot) => {
        const cap = this.capabilities.get(slot);
        return !cap || checkSlotSupportsModel(cap, opts.model, opts.feature, now).supported;
      });
      const working = viable.length > 0 ? viable : pool;
      const notCooled = working.filter((s) => this.getQuotaCooldownUntil(s) <= now);
      const active = notCooled.length > 0 ? notCooled : working;
      const primaryOffline = this.driver.config?.primarySlot?.trim();
      if (primaryOffline && active.includes(primaryOffline)) {
        return { authUser: primaryOffline };
      }
      if (active.length === 1) return { authUser: active[0] };
      let best = active[0];
      let bestScore = Number.POSITIVE_INFINITY;
      const startIdx = this.cursor % active.length;
      for (let i = 0; i < active.length; i++) {
        const slot = active[(startIdx + i) % active.length];
        const inFlight = this.getInFlightCount(slot);
        if (inFlight < bestScore) {
          bestScore = inFlight;
          best = slot;
        }
      }
      this.cursor = (this.cursor + 1) % active.length;
      return { authUser: best };
    }

    // Probe configured slots first; prefer an uncooled slot before skipping discovery
    const initialTargets = configured.length > 0 ? configured : [...AUTO_DISCOVERY_SLOTS];
    let probed = await this.probeSlots(initialTargets, false);
    const filterNotExcluded = (list: SlotCapability[]) => {
      const excludedIds = new Set(
        list.filter((c) => excluded.has(c.authUser) && c.accountIdentity).map((c) => c.accountIdentity!),
      );
      return list.filter((c) => !excluded.has(c.authUser) && (!c.accountIdentity || !excludedIds.has(c.accountIdentity)));
    };
    let eligible = this.pickBestFromCandidates(
      filterNotExcluded(probed),
      opts.model,
      opts.feature,
      now,
      true,
    );

    // Auto-discovery fallback: if no uncooled configured slot can serve the model, scan Chrome slots 0..4
    if (!eligible) {
      const discoveryTargets = this.getDiscoveryCandidates().filter((s) => !initialTargets.includes(s));
      if (discoveryTargets.length > 0) {
        const extra = await this.probeSlots(discoveryTargets, false);
        probed = [...probed, ...extra];
      }
      const candidatesAfterDiscovery = filterNotExcluded(probed);
      eligible =
        this.pickBestFromCandidates(candidatesAfterDiscovery, opts.model, opts.feature, now, true) ??
        this.pickBestFromCandidates(candidatesAfterDiscovery, opts.model, opts.feature, now, false);
    }

    if (eligible) return { authUser: eligible.authUser };

    // If all probed enabled signed-in slots were confirmed unable to select the requested model, block explicitly
    const signedInProbed = filterNotExcluded(probed).filter(
      (c) => c.signedIn && !this.disabledSlots.has(c.authUser),
    );
    if (
      signedInProbed.length > 0 &&
      signedInProbed.every((c) => !checkSlotSupportsModel(c, opts.model, opts.feature, now).supported)
    ) {
      const summary = signedInProbed
        .map((c) => {
          const r = checkSlotSupportsModel(c, opts.model, opts.feature, now).reason || c.subscriptionTier || "unsupported";
          return `slot ${c.authUser}: ${r}`;
        })
        .join("; ");
      return {
        blockedReason:
          `UNSUPPORTED_ACCOUNT_MODEL: No signed-in Google account can select model "${modelLabel}" (${summary}).` +
          (reqRank >= 2 ? ` Sign in to an Ultra/Pro account in Chrome, or pass model="Hydrogen".` : ""),
      };
    }

    // Transient probe failure (e.g. extension offline) — fall back only to a non-excluded, non-disabled default
    const defaultSlot = this.driver.config?.authUser;
    const fallback =
      configured.find((s) => !excluded.has(s) && !this.disabledSlots.has(s)) ??
      (defaultSlot !== undefined && !excluded.has(defaultSlot) && !this.disabledSlots.has(defaultSlot)
        ? defaultSlot
        : undefined);
    if (fallback === undefined && (excluded.size > 0 || this.disabledSlots.size > 0)) {
      return { blockedReason: `QUOTA_EXHAUSTED: No remaining enabled Google account slot for "${modelLabel}".` };
    }
    return { authUser: fallback };
  }
}
