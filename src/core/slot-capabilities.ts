import type { GeminiDriver } from "../drivers/types.js";
import type { GeminiFeature, ModelOption, UsageSnapshot } from "../types.js";

const HEALTHY_PROBE_TTL_MS = 5 * 60_000;
const UNSUPPORTED_PROBE_TTL_MS = 10 * 60_000;
const DOWNGRADE_COOLDOWN_MS = 30 * 60_000;
const AUTO_DISCOVERY_SLOTS = ["0", "1", "2"];
const USAGE_RPC_UNSUPPORTED_RE = /field does not exist|ViewerRpcs|UNIMPLEMENTED|INVALID_ARGUMENT/i;

function isUsageRpcSchemaUnsupportedError(error?: string): boolean {
  return Boolean(error && USAGE_RPC_UNSUPPORTED_RE.test(error));
}

function inferMaxRankFromCatalog(models?: ModelOption[]): number | null {
  if (!models || models.length === 0) return null;
  let best = -1;
  for (const m of models) {
    if (m.disabled) continue;
    const rank = classifyReportedModelRank(`${m.label} ${m.description ?? ""}`);
    if (rank > best) best = rank;
  }
  return best >= 0 ? best : null;
}

const MODEL_QUERY_ALIASES: Record<string, string[]> = {
  carbon: ["carbon", "code & complex", "4 carbon"],
  "gemini-4-carbon": ["carbon", "4 carbon", "code & complex"],
  "4-carbon": ["carbon", "4 carbon"],
  "4 carbon": ["carbon", "4 carbon"],
  argon: ["argon", "carbon", "4 carbon"],
  "gemini-4-argon": ["argon", "carbon", "4 carbon"],
  neon: ["neon", "4 neon", "deeper analysis"],
  "gemini-4-neon": ["neon", "4 neon", "deeper analysis"],
  "4-neon": ["neon", "4 neon"],
  "4 neon": ["neon", "4 neon"],
  pro: ["pro", "neon", "deeper analysis"],
  "gemini-3.1-pro": ["3.1 pro", "pro", "neon", "deeper analysis"],
  "3.1-pro": ["3.1 pro", "pro", "neon"],
  hydrogen: ["hydrogen", "4 hydrogen", "everyday help"],
  "gemini-4-hydrogen": ["hydrogen", "4 hydrogen", "everyday help"],
  "4-hydrogen": ["hydrogen", "4 hydrogen"],
  "4 hydrogen": ["hydrogen", "4 hydrogen"],
  fast: ["fast", "hydrogen", "flash", "everyday help"],
  "gemini-3.6-flash": ["flash", "hydrogen", "fast"],
  "gemini-3.8-flash": ["flash", "hydrogen", "fast"],
};

export interface SlotCapability {
  authUser: string;
  checkedAt: number;
  signedIn: boolean;
  subscriptionTier: string | null;
  supportsAdvancedModels: boolean;
  maxSupportedRank: number;
  tierPriority: number;
  fiveHourUsed: number | null;
  weeklyUsed: number | null;
  quotaExhausted: boolean;
  availableModels?: ModelOption[];
  reason?: string;
  downgradedUntil?: number;
  downgradedCapRank?: number;
  unsupportedModels?: Map<string, number>; // normalized model key -> expiresAtMs
}

export interface SlotCapabilityPublicSummary {
  authUser: string;
  signedIn: boolean;
  subscriptionTier: string | null;
  supportsAdvancedModels: boolean;
  maxSupportedRank: number;
  fiveHourUsed: number | null;
  weeklyUsed: number | null;
  quotaExhausted: boolean;
  models?: string[];
  reason?: string;
}

export interface SlotResolutionResult {
  authUser?: string;
  blockedReason?: string;
  eligibleAlternatives?: string[];
}

export function resolveEffectiveRequestedModel(model?: string, feature?: GeminiFeature): string {
  const clean = (model ?? "").trim();
  if (!clean || /^(?:auto|gemini-auto)$/i.test(clean)) {
    return feature === "create_image" ? "Neon" : "Carbon";
  }
  return clean;
}

function normalizeModelKey(model?: string, feature?: GeminiFeature): string {
  const eff = resolveEffectiveRequestedModel(model, feature).toLowerCase();
  return eff.replace(/-(?:thinking(?:-(?:high|medium|low))?|high|medium|low|xhigh|no-think)$/i, "").trim();
}

export function requiredModelRank(model?: string, feature?: GeminiFeature): number {
  if (feature === "deep_research") return 3;
  const base = normalizeModelKey(model, feature);
  if (!base || base.includes("carbon") || base.includes("argon")) return 3;
  if (base.includes("neon") || base.includes("pro")) return 2;
  if (
    base.includes("hydrogen") ||
    base.includes("fast") ||
    base.includes("flash-lite") ||
    base.includes("flash lite") ||
    base.includes("flash")
  ) {
    return 1;
  }
  return 2;
}

export function classifyReportedModelRank(label?: string | null): number {
  const s = String(label ?? "").trim().toLowerCase();
  if (!s) return -1;
  if (s.includes("carbon") || s.includes("argon") || s.includes("code & complex")) return 3;
  if (s.includes("neon") || s.includes("pro") || s.includes("deeper analysis")) return 2;
  if (s.includes("hydrogen") || s.includes("fast") || s.includes("everyday help")) return 1;
  if (s.includes("flash-lite") || s.includes("flash lite")) return 0;
  return -1;
}

export function matchModelInCatalog(
  models: ModelOption[],
  requestedModel?: string,
  feature?: GeminiFeature,
): { matched: boolean; disabled: boolean; matchedLabel?: string } {
  const effective = resolveEffectiveRequestedModel(requestedModel, feature);
  const raw = effective.toLowerCase();
  const base = normalizeModelKey(requestedModel, feature);
  const aliases = MODEL_QUERY_ALIASES[raw] ?? MODEL_QUERY_ALIASES[base] ?? [];
  const candidates = Array.from(new Set([raw, ...(base && base !== raw ? [base] : []), ...aliases]));

  const exact = models.find((m) => m.label.trim().toLowerCase() === raw || m.label.trim().toLowerCase() === base);
  if (exact) {
    return { matched: !exact.disabled, disabled: Boolean(exact.disabled), matchedLabel: exact.label };
  }

  const partial = models.filter((m) => {
    const hay = `${m.label} ${m.description ?? ""}`.toLowerCase();
    return candidates.some((c) => hay.includes(c));
  });
  if (partial.length === 0) {
    return { matched: false, disabled: false };
  }
  const enabled = partial.find((m) => !m.disabled);
  if (enabled) {
    return { matched: true, disabled: false, matchedLabel: enabled.label };
  }
  return { matched: false, disabled: true, matchedLabel: partial[0].label };
}

function classifySubscriptionTier(tier: string | null | undefined): {
  maxSupportedRank: number;
  tierPriority: number;
  supportsAdvancedModels: boolean;
  reason?: string;
} {
  const norm = (tier ?? "").trim().toUpperCase();
  if (norm === "TIER2") {
    return { maxSupportedRank: 3, tierPriority: 3, supportsAdvancedModels: true };
  }
  if (norm === "TIER1") {
    return { maxSupportedRank: 3, tierPriority: 2, supportsAdvancedModels: true };
  }
  if (norm === "TIER0") {
    return {
      maxSupportedRank: 1,
      tierPriority: 0,
      supportsAdvancedModels: false,
      reason: "subscriptionTier=TIER0 (no Ultra/Pro)",
    };
  }
  return { maxSupportedRank: 3, tierPriority: 1, supportsAdvancedModels: true };
}

function extractQuotaWindows(usage: UsageSnapshot): {
  fiveHourUsed: number | null;
  weeklyUsed: number | null;
  quotaExhausted: boolean;
} {
  const windows = Array.isArray(usage.windows) ? usage.windows : [];
  const w5 = windows.find((w) => w.poolType === "GXU_FIVE_HOURLY");
  const w7 = windows.find((w) => w.poolType === "GXU_WEEKLY");
  const fiveHourUsed = typeof w5?.percentUsed === "number" && Number.isFinite(w5.percentUsed) ? w5.percentUsed : null;
  const weeklyUsed = typeof w7?.percentUsed === "number" && Number.isFinite(w7.percentUsed) ? w7.percentUsed : null;
  const quotaExhausted =
    (fiveHourUsed !== null && fiveHourUsed >= 100) || (weeklyUsed !== null && weeklyUsed >= 100);
  return { fiveHourUsed, weeklyUsed, quotaExhausted };
}

function isNotSignedInError(errMsg?: string): boolean {
  if (!errMsg) return false;
  return /not signed in|expired|needs_login|sign in|unauthenticated/i.test(errMsg);
}

export function effectiveMaxRank(cap: SlotCapability, now = Date.now()): number {
  if (!cap.signedIn) return 0;
  let rank = cap.maxSupportedRank;
  if (cap.availableModels && cap.availableModels.length > 0) {
    const enabledRanks = cap.availableModels
      .filter((m) => !m.disabled)
      .map((m) => classifyReportedModelRank(`${m.label} ${m.description ?? ""}`))
      .filter((r) => r >= 0);
    if (enabledRanks.length > 0) {
      rank = Math.min(rank, Math.max(...enabledRanks));
    }
  }
  if (
    typeof cap.downgradedUntil === "number" &&
    now < cap.downgradedUntil &&
    typeof cap.downgradedCapRank === "number"
  ) {
    rank = Math.min(rank, cap.downgradedCapRank);
  }
  return rank;
}

export function checkSlotSupportsModel(
  cap: SlotCapability,
  model?: string,
  feature?: GeminiFeature,
  now = Date.now(),
): { supported: boolean; reason?: string } {
  if (!cap.signedIn) {
    return { supported: false, reason: cap.reason || "not signed in" };
  }
  const reqRank = requiredModelRank(model, feature);
  const modelLabel = resolveEffectiveRequestedModel(model, feature);
  const modelKey = normalizeModelKey(model, feature);

  const blockedUntil = cap.unsupportedModels?.get(modelKey);
  if (typeof blockedUntil === "number" && now < blockedUntil) {
    return {
      supported: false,
      reason: `model "${modelLabel}" recently unavailable/downgraded on slot ${cap.authUser}`,
    };
  }

  if (cap.availableModels && cap.availableModels.length > 0) {
    const catalogMatch = matchModelInCatalog(cap.availableModels, model, feature);
    if (!catalogMatch.matched) {
      const enabledLabels = cap.availableModels.filter((m) => !m.disabled).map((m) => m.label);
      return {
        supported: false,
        reason: catalogMatch.disabled
          ? `model "${catalogMatch.matchedLabel || modelLabel}" is disabled on slot ${cap.authUser}`
          : `model "${modelLabel}" not found in slot ${cap.authUser} catalog [${enabledLabels.join(", ")}]`,
      };
    }
  }

  const maxRank = effectiveMaxRank(cap, now);
  if (maxRank < reqRank) {
    return {
      supported: false,
      reason: cap.reason || `${cap.subscriptionTier || "tier"} maxRank=${maxRank} < required=${reqRank}`,
    };
  }

  return { supported: true };
}

export function toPublicSlotSummary(cap: SlotCapability, now = Date.now()): SlotCapabilityPublicSummary {
  const effRank = effectiveMaxRank(cap, now);
  const enabledModels = cap.availableModels?.filter((m) => !m.disabled).map((m) => m.label);
  const downgradedActive =
    typeof cap.downgradedUntil === "number" &&
    now < cap.downgradedUntil &&
    typeof cap.downgradedCapRank === "number" &&
    cap.downgradedCapRank < cap.maxSupportedRank;
  return {
    authUser: cap.authUser,
    signedIn: cap.signedIn,
    subscriptionTier: cap.subscriptionTier,
    supportsAdvancedModels: cap.signedIn && effRank >= 2,
    maxSupportedRank: effRank,
    fiveHourUsed: cap.fiveHourUsed,
    weeklyUsed: cap.weeklyUsed,
    quotaExhausted: cap.quotaExhausted,
    ...(enabledModels && enabledModels.length > 0 ? { models: enabledModels } : {}),
    ...(downgradedActive && cap.reason ? { reason: cap.reason } : cap.reason && effRank < 2 ? { reason: cap.reason } : {}),
  };
}

export class SlotCapabilityRouter {
  private readonly capabilities = new Map<string, SlotCapability>();
  private readonly inFlightProbes = new Map<string, Promise<SlotCapability | null>>();
  private cursor = 0;
  private usageRpcUnsupportedUntil = 0;

  constructor(
    private readonly driver: GeminiDriver,
    private readonly getInFlightCount: (slot: string) => number,
    private readonly getQuotaCooldownUntil: (slot: string) => number,
  ) {}

  invalidateAll(): void {
    this.capabilities.clear();
    this.usageRpcUnsupportedUntil = 0;
  }

  getConfiguredCandidates(): string[] {
    const out: string[] = [];
    const add = (s?: string) => {
      const clean = s?.trim();
      if (clean && /^\d+$/.test(clean) && !out.includes(clean)) out.push(clean);
    };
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

    let task!: Promise<SlotCapability | null>;
    task = (async (): Promise<SlotCapability | null> => {
      try {
        const skipUsageRpc = !forceRefresh && Date.now() < this.usageRpcUnsupportedUntil;
        const usage = skipUsageRpc
          ? { ok: false as const, error: "cached ViewerRpcs unsupported" }
          : await this.driver.getUsage!({ authUser, forceRefresh });
        const checkedAt = Date.now();
        const prev = this.capabilities.get(authUser);
        const preserveDowngrade =
          prev && typeof prev.downgradedUntil === "number" && checkedAt < prev.downgradedUntil
            ? { downgradedUntil: prev.downgradedUntil, downgradedCapRank: prev.downgradedCapRank }
            : {};
        const preserveUnsupported = prev?.unsupportedModels ? { unsupportedModels: prev.unsupportedModels } : {};

        let usageRpcUnsupported = skipUsageRpc;
        if (!usage?.ok) {
          if (isNotSignedInError(usage?.error)) {
            const cap: SlotCapability = {
              authUser,
              checkedAt,
              signedIn: false,
              subscriptionTier: null,
              supportsAdvancedModels: false,
              maxSupportedRank: 0,
              tierPriority: -1,
              fiveHourUsed: null,
              weeklyUsed: null,
              quotaExhausted: false,
              reason: usage?.error || "not signed in",
            };
            this.capabilities.set(authUser, cap);
            return cap;
          }
          if (isUsageRpcSchemaUnsupportedError(usage?.error)) {
            usageRpcUnsupported = true;
            this.usageRpcUnsupportedUntil = checkedAt + UNSUPPORTED_PROBE_TTL_MS;
          } else {
            // Transient error (extension disconnected, timeout, etc.) — don't falsely blacklist slot
            return prev ?? null;
          }
        }

        // Also fetch per-account real model catalog zero-tab (otAQ7b) when available
        let availableModels: ModelOption[] | undefined = prev?.availableModels;
        if (typeof this.driver.listModels === "function") {
          try {
            const lm = await this.driver.listModels({ authUser, forceRefresh, fastOnly: true });
            if (Array.isArray(lm?.models) && lm.models.length > 0) {
              availableModels = lm.models;
            }
          } catch (err) {
            if (usageRpcUnsupported && isNotSignedInError(err instanceof Error ? err.message : String(err))) {
              const cap: SlotCapability = {
                authUser,
                checkedAt,
                signedIn: false,
                subscriptionTier: null,
                supportsAdvancedModels: false,
                maxSupportedRank: 0,
                tierPriority: -1,
                fiveHourUsed: null,
                weeklyUsed: null,
                quotaExhausted: false,
                reason: err instanceof Error ? err.message : "not signed in",
              };
              this.capabilities.set(authUser, cap);
              return cap;
            }
            // Non-fatal: retain previous catalog if any, tier & runtime checks still guard
          }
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
        const cap: SlotCapability = {
          authUser,
          checkedAt,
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
        cap.supportsAdvancedModels = effectiveMaxRank(cap, checkedAt) >= 2;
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
      unsupportedModels.set(normalizeModelKey(requestedModel), now + DOWNGRADE_COOLDOWN_MS);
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

  recordModelUnavailable(authUser: string | undefined, requestedModel: string): void {
    const slot = authUser?.trim() || this.driver.config?.authUser?.trim();
    if (!slot || !/^\d+$/.test(slot)) return;
    const now = Date.now();
    const prev = this.capabilities.get(slot);
    const unsupportedModels = new Map(prev?.unsupportedModels ?? []);
    unsupportedModels.set(normalizeModelKey(requestedModel), now + DOWNGRADE_COOLDOWN_MS);
    if (prev) {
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
    const slots = opts?.includeDiscovery ? this.getDiscoveryCandidates() : this.getConfiguredCandidates();
    const targets = slots.length > 0 ? slots : [...AUTO_DISCOVERY_SLOTS];
    const caps = await this.probeSlots(targets, Boolean(opts?.forceRefresh));
    const now = Date.now();
    return caps.map((c) => toPublicSlotSummary(c, now));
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
  ): SlotCapability | undefined {
    const capable = candidates.filter((c) => checkSlotSupportsModel(c, model, feature, now).supported);
    if (capable.length === 0) return undefined;

    const notCooled = capable.filter(
      (c) => !c.quotaExhausted && this.getQuotaCooldownUntil(c.authUser) <= now,
    );
    const active = notCooled.length > 0 ? notCooled : capable;

    // Sort by: tierPriority DESC -> inFlight ASC -> significant 5h usage gap -> round-robin tie-break
    const len = active.length;
    const startIdx = this.cursor % len;
    const rotated = Array.from({ length: len }, (_, i) => active[(startIdx + i) % len]);

    rotated.sort((a, b) => {
      if (b.tierPriority !== a.tierPriority) return b.tierPriority - a.tierPriority;
      const inA = this.getInFlightCount(a.authUser);
      const inB = this.getInFlightCount(b.authUser);
      if (inA !== inB) return inA - inB;
      if (a.fiveHourUsed !== null && b.fiveHourUsed !== null && Math.abs(a.fiveHourUsed - b.fiveHourUsed) >= 10) {
        return a.fiveHourUsed - b.fiveHourUsed;
      }
      return 0;
    });

    const chosen = rotated[0];
    this.cursor = (this.cursor + 1) % Math.max(1, len);
    return chosen;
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
      const pool = configured.filter((s) => !excluded.has(s));
      if (pool.length === 0) return { authUser: this.driver.config?.authUser };
      const viable = pool.filter((slot) => {
        const cap = this.capabilities.get(slot);
        return !cap || checkSlotSupportsModel(cap, opts.model, opts.feature, now).supported;
      });
      const working = viable.length > 0 ? viable : pool;
      const notCooled = working.filter((s) => this.getQuotaCooldownUntil(s) <= now);
      const active = notCooled.length > 0 ? notCooled : working;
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

    // Probe configured slots first
    const initialTargets = configured.length > 0 ? configured : [...AUTO_DISCOVERY_SLOTS];
    let probed = await this.probeSlots(initialTargets, false);
    let eligible = this.pickBestFromCandidates(
      probed.filter((c) => !excluded.has(c.authUser)),
      opts.model,
      opts.feature,
      now,
    );

    // Auto-discovery fallback: if configured slot(s) cannot select the requested model, scan Chrome slots 0..2
    if (!eligible) {
      const discoveryTargets = this.getDiscoveryCandidates().filter((s) => !initialTargets.includes(s));
      if (discoveryTargets.length > 0) {
        const extra = await this.probeSlots(discoveryTargets, false);
        probed = [...probed, ...extra];
        eligible = this.pickBestFromCandidates(
          probed.filter((c) => !excluded.has(c.authUser)),
          opts.model,
          opts.feature,
          now,
        );
      }
    }

    if (eligible) {
      return { authUser: eligible.authUser };
    }

    // If all probed signed-in slots were confirmed unable to select the requested model, block explicitly
    const signedInProbed = probed.filter((c) => c.signedIn && !excluded.has(c.authUser));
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

    // Transient probe failure (e.g. extension offline) — fall back to configured default cleanly
    const fallback = configured.find((s) => !excluded.has(s)) ?? this.driver.config?.authUser;
    return { authUser: fallback };
  }
}
