import type { GeminiFeature, ModelOption, UsageSnapshot } from "../types.js";

const USAGE_RPC_UNSUPPORTED_RE = /field does not exist|ViewerRpcs|UNIMPLEMENTED|INVALID_ARGUMENT/i;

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
  accountIdentity?: string;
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
  unsupportedModels?: Map<string, { until: number; reason: string }>;
}

export interface SlotCapabilityPublicSummary {
  authUser: string;
  accountIdentity?: string;
  signedIn: boolean;
  subscriptionTier: string | null;
  supportsAdvancedModels: boolean;
  maxSupportedRank: number;
  fiveHourUsed: number | null;
  weeklyUsed: number | null;
  quotaExhausted: boolean;
  models?: string[];
  reason?: string;
  inPool?: boolean;
  isDefault?: boolean;
  isPrimary?: boolean;
  disabled?: boolean;
  inFlight?: number;
  quotaWeight?: number;
  cooldownRemainingMs?: number;
  downgradedCapRank?: number;
  downgradedRemainingMs?: number;
  unavailableModels?: string[];
}

export interface SlotPublicRuntimeMeta {
  inPool?: boolean;
  isDefault?: boolean;
  isPrimary?: boolean;
  disabled?: boolean;
  inFlight?: number;
  cooldownUntil?: number;
}

export function computeRemainingQuotaWeight(cap: SlotCapability): number {
  if (!cap.signedIn || cap.quotaExhausted) return 0;
  const rem5h = cap.fiveHourUsed !== null ? Math.max(0, 100 - cap.fiveHourUsed) : 50;
  const rem7d = cap.weeklyUsed !== null ? Math.max(0, 100 - cap.weeklyUsed) : 50;
  return Math.max(1, Math.round(0.6 * rem5h + 0.4 * rem7d));
}

export interface SlotResolutionResult {
  authUser?: string;
  blockedReason?: string;
  eligibleAlternatives?: string[];
}

export function isUsageRpcSchemaUnsupportedError(error?: string): boolean {
  return Boolean(error && USAGE_RPC_UNSUPPORTED_RE.test(error));
}

export function isNotSignedInError(errMsg?: string): boolean {
  return Boolean(errMsg && /not signed in|expired|needs_login|sign in|unauthenticated/i.test(errMsg));
}

export function buildSignedOutCapability(authUser: string, checkedAt: number, reason?: string): SlotCapability {
  return {
    authUser, checkedAt, signedIn: false, subscriptionTier: null,
    supportsAdvancedModels: false, maxSupportedRank: 0, tierPriority: -1,
    fiveHourUsed: null, weeklyUsed: null, quotaExhausted: false,
    reason: reason || "not signed in",
  };
}

export function resolveEffectiveRequestedModel(model?: string, feature?: GeminiFeature): string {
  const clean = (model ?? "").trim();
  if (!clean || /^(?:auto|gemini-auto)$/i.test(clean)) return feature === "create_image" ? "Neon" : "Carbon";
  return clean;
}

export function normalizeModelKey(model?: string, feature?: GeminiFeature): string {
  const eff = resolveEffectiveRequestedModel(model, feature).toLowerCase();
  return eff.replace(/-(?:thinking(?:-(?:high|medium|low))?|high|medium|low|xhigh|no-think)$/i, "").trim();
}

export function requiredModelRank(model?: string, feature?: GeminiFeature): number {
  if (feature === "deep_research") return 3;
  const base = normalizeModelKey(model, feature);
  if (!base || base.includes("carbon") || base.includes("argon")) return 3;
  if (base.includes("neon") || base.includes("pro")) return 2;
  if (["hydrogen", "fast", "flash-lite", "flash lite", "flash"].some((k) => base.includes(k))) return 1;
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

export function inferMaxRankFromCatalog(models?: ModelOption[]): number | null {
  if (!models || models.length === 0) return null;
  let best = -1;
  for (const m of models) {
    if (m.disabled) continue;
    const rank = classifyReportedModelRank(`${m.label} ${m.description ?? ""}`);
    if (rank > best) best = rank;
  }
  return best >= 0 ? best : null;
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
  if (partial.length === 0) return { matched: false, disabled: false };
  const enabled = partial.find((m) => !m.disabled);
  if (enabled) return { matched: true, disabled: false, matchedLabel: enabled.label };
  return { matched: false, disabled: true, matchedLabel: partial[0].label };
}

export function classifySubscriptionTier(tier: string | null | undefined) {
  const norm = (tier ?? "").trim().toUpperCase();
  if (norm === "TIER2") return { maxSupportedRank: 3, tierPriority: 3, supportsAdvancedModels: true };
  if (norm === "TIER1") return { maxSupportedRank: 3, tierPriority: 2, supportsAdvancedModels: true };
  if (norm === "TIER0") {
    return { maxSupportedRank: 1, tierPriority: 0, supportsAdvancedModels: false, reason: "subscriptionTier=TIER0 (no Ultra/Pro)" };
  }
  return { maxSupportedRank: 3, tierPriority: 1, supportsAdvancedModels: true };
}

export function extractQuotaWindows(usage: UsageSnapshot) {
  const windows = Array.isArray(usage.windows) ? usage.windows : [];
  const w5 = windows.find((w) => w.poolType === "GXU_FIVE_HOURLY");
  const w7 = windows.find((w) => w.poolType === "GXU_WEEKLY");
  const fiveHourUsed = typeof w5?.percentUsed === "number" && Number.isFinite(w5.percentUsed) ? w5.percentUsed : null;
  const weeklyUsed = typeof w7?.percentUsed === "number" && Number.isFinite(w7.percentUsed) ? w7.percentUsed : null;
  const quotaExhausted = (fiveHourUsed !== null && fiveHourUsed >= 100) || (weeklyUsed !== null && weeklyUsed >= 100);
  return { fiveHourUsed, weeklyUsed, quotaExhausted };
}

export function effectiveMaxRank(cap: SlotCapability, now = Date.now()): number {
  if (!cap.signedIn) return 0;
  let rank = cap.maxSupportedRank;
  const catalogRank = inferMaxRankFromCatalog(cap.availableModels);
  if (catalogRank !== null) {
    rank = Math.min(rank, catalogRank);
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
  if (!cap.signedIn) return { supported: false, reason: cap.reason || "not signed in" };
  const reqRank = requiredModelRank(model, feature);
  const modelLabel = resolveEffectiveRequestedModel(model, feature);
  const modelKey = normalizeModelKey(model, feature);

  const block = cap.unsupportedModels?.get(modelKey);
  if (block && now < block.until) {
    return {
      supported: false,
      reason: block.reason,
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

export function toPublicSlotSummary(
  cap: SlotCapability,
  now = Date.now(),
  meta?: SlotPublicRuntimeMeta,
): SlotCapabilityPublicSummary {
  const effRank = effectiveMaxRank(cap, now);
  const unavailableModels = [...(cap.unsupportedModels ?? [])]
    .filter(([, block]) => block.until > now).map(([key]) => key);
  const enabledModels = cap.availableModels?.filter((m) => !m.disabled).map((m) => m.label);
  const downgradedRemainingMs =
    typeof cap.downgradedUntil === "number" && now < cap.downgradedUntil
      ? cap.downgradedUntil - now
      : 0;
  const downgradedActive =
    downgradedRemainingMs > 0 &&
    typeof cap.downgradedCapRank === "number" &&
    cap.downgradedCapRank < cap.maxSupportedRank;
  const cooldownRemainingMs =
    meta && typeof meta.cooldownUntil === "number" && now < meta.cooldownUntil
      ? meta.cooldownUntil - now
      : 0;
  return {
    authUser: cap.authUser,
    ...(cap.accountIdentity ? { accountIdentity: cap.accountIdentity } : {}),
    signedIn: cap.signedIn,
    subscriptionTier: cap.subscriptionTier,
    supportsAdvancedModels: cap.signedIn && effRank >= 2,
    maxSupportedRank: effRank,
    fiveHourUsed: cap.fiveHourUsed,
    weeklyUsed: cap.weeklyUsed,
    quotaExhausted: cap.quotaExhausted,
    ...(enabledModels && enabledModels.length > 0 ? { models: enabledModels } : {}),
    ...(unavailableModels.length ? { unavailableModels } : {}),
    ...(downgradedActive && cap.reason ? { reason: cap.reason } : cap.reason && effRank < 2 ? { reason: cap.reason } : {}),
    ...(meta?.inPool !== undefined ? { inPool: meta.inPool } : {}),
    ...(meta?.isDefault !== undefined ? { isDefault: meta.isDefault } : {}),
    ...(meta?.isPrimary ? { isPrimary: true } : {}),
    ...(meta?.disabled ? { disabled: true } : {}),
    ...(typeof meta?.inFlight === "number" && meta.inFlight > 0 ? { inFlight: meta.inFlight } : {}),
    ...(cap.signedIn ? { quotaWeight: computeRemainingQuotaWeight(cap) } : {}),
    ...(cooldownRemainingMs > 0 ? { cooldownRemainingMs } : {}),
    ...(downgradedActive && typeof cap.downgradedCapRank === "number"
      ? { downgradedCapRank: cap.downgradedCapRank, downgradedRemainingMs }
      : {}),
  };
}
