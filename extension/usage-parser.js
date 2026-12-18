const USAGE_POOLS = [
  { poolType: "GXU_FIVE_HOURLY", name: "5 hours", spanSeconds: 5 * 3600 },
  { poolType: "GXU_WEEKLY", name: "7 days", spanSeconds: 7 * 24 * 3600 },
];
function round1(value) { return Math.round(value * 10) / 10; }
function clampPercent(value) {
  const num = Number(value);
  return Number.isFinite(num) ? Math.min(100, Math.max(0, num)) : 0;
}

export function computeWindowPace(win, nowMs = Date.now()) {
  const actualRaw = typeof win?.percentUsedExact === "number" && Number.isFinite(win.percentUsedExact)
    ? win.percentUsedExact
    : Number(win?.percentUsed);
  const actualPercent = round1(clampPercent(actualRaw));
  const spanSeconds = Number(win?.spanSeconds);
  const spanMs = Number.isFinite(spanSeconds) && spanSeconds > 0 ? spanSeconds * 1000 : 0;
  const resetsAtMs = win?.resetsAt ? Date.parse(win.resetsAt) : NaN;
  if (!spanMs || !Number.isFinite(resetsAtMs)) {
    const status = actualPercent >= 98 ? "critical" : actualPercent >= 80 ? "ahead" : "unknown";
    return {
      actualPercent, expectedPercent: null, deltaPercent: null, paceRatio: null,
      elapsedSeconds: null, remainingSeconds: null, windowStartAt: null,
      windowExpired: false, safeHourlyBudgetPct: null, status,
    };
  }
  const windowStartMs = resetsAtMs - spanMs;
  const rawRemainingMs = resetsAtMs - nowMs;
  const windowExpired = rawRemainingMs <= 0;
  const remainingMs = Math.max(0, Math.min(spanMs, rawRemainingMs));
  const elapsedMs = Math.max(0, Math.min(spanMs, spanMs - remainingMs));
  const expectedPercent = round1((elapsedMs / spanMs) * 100);
  const deltaPercent = round1(actualPercent - expectedPercent);
  const paceRatio = expectedPercent >= 1 ? Math.round((actualPercent / expectedPercent) * 100) / 100 : null;
  const remainingHours = remainingMs / 3_600_000;
  const safeHourlyBudgetPct = !windowExpired && remainingHours >= 0.05
    ? round1(Math.max(0, 100 - actualPercent) / remainingHours)
    : null;
  let status = "on_pace";
  if (actualPercent >= 98 || deltaPercent >= 20 || (actualPercent >= 90 && deltaPercent > 0)) status = "critical";
  else if (deltaPercent >= 5) status = "ahead";
  else if (deltaPercent <= -5) status = "under";
  return {
    actualPercent, expectedPercent, deltaPercent, paceRatio,
    elapsedSeconds: Math.round(elapsedMs / 1000), remainingSeconds: Math.round(remainingMs / 1000),
    windowStartAt: new Date(windowStartMs).toISOString(), windowExpired, safeHourlyBudgetPct, status,
  };
}

export function enrichUsageSnapshotWithPace(snapshot, nowMs = Date.now()) {
  if (!snapshot || typeof snapshot !== "object") return snapshot;
  const windows = Array.isArray(snapshot.windows)
    ? snapshot.windows.map((win) => ({ ...win, pace: computeWindowPace(win, nowMs) }))
    : [];
  return { ...snapshot, windows };
}

function collectGetUsageInfoObjects(node, out = [], depth = 0) {
  if (!node || typeof node !== "object" || depth > 12) return out;
  if (Array.isArray(node)) {
    for (const entry of node) collectGetUsageInfoObjects(entry, out, depth + 1);
    return out;
  }
  if (node.getUsageInfo && typeof node.getUsageInfo === "object") {
    out.push(node.getUsageInfo);
  }
  for (const key of Object.keys(node)) {
    if (key === "getUsageInfo" || key === "errors") continue;
    const val = node[key];
    if (val && typeof val === "object") {
      collectGetUsageInfoObjects(val, out, depth + 1);
    }
  }
  return out;
}

function mergeUsageInfoObjects(infos) {
  if (!Array.isArray(infos) || infos.length === 0) return null;
  let subscriptionTier = null;
  let useOverageAiCredits;
  const poolsByType = new Map();
  for (const info of infos) {
    if (!info || typeof info !== "object") continue;
    if (subscriptionTier === null && info.subscriptionTier != null) {
      subscriptionTier = info.subscriptionTier;
    }
    if (typeof info.useOverageAiCredits === "boolean") {
      useOverageAiCredits = info.useOverageAiCredits;
    }
    if (Array.isArray(info.pools)) {
      for (const p of info.pools) {
        if (!p || typeof p !== "object" || !p.poolType) continue;
        const prev = poolsByType.get(p.poolType) || {};
        poolsByType.set(p.poolType, {
          ...prev,
          ...p,
          ...(prev.gxu || p.gxu ? { gxu: { ...(prev.gxu || {}), ...(p.gxu || {}) } } : {}),
        });
      }
    }
  }
  return {
    subscriptionTier,
    pools: Array.from(poolsByType.values()),
    ...(useOverageAiCredits !== undefined ? { useOverageAiCredits } : {}),
  };
}

export function parseGeminiUsagePayload(rawText, fetchedAt) {
  const text = String(rawText || "");
  const start = text.indexOf("[");
  let payloads = null;
  if (start >= 0) {
    try {
      const parsed = JSON.parse(text.slice(start));
      if (Array.isArray(parsed)) payloads = parsed;
    } catch {
      // Fall back to line-by-line chunk parsing for multipart GraphQL responses
    }
  }
  if (!payloads) {
    const chunks = [];
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith("[") && !line.startsWith("{")) continue;
      try {
        const parsedLine = JSON.parse(line);
        if (Array.isArray(parsedLine)) chunks.push(...parsedLine);
        else if (parsedLine && typeof parsedLine === "object") chunks.push(parsedLine);
      } catch {
        // ignore non-JSON framing lines
      }
    }
    if (chunks.length === 0) {
      throw new Error("Gemini returned unreadable usage response (expected JSON array).");
    }
    payloads = chunks;
  }

  let firstError = null;
  const collectedInfos = [];
  for (const item of payloads) {
    collectGetUsageInfoObjects(item?.data ?? item, collectedInfos);
    if (Array.isArray(item?.incremental)) {
      collectGetUsageInfoObjects(item.incremental, collectedInfos);
    }
    if (!firstError && Array.isArray(item?.errors) && item.errors.length > 0) {
      firstError = new Error(
        `Gemini rejected usage query: ${item.errors[0]?.message || "unknown error"}`,
      );
    }
  }
  const info = mergeUsageInfoObjects(collectedInfos);
  if (info) {
    const rawPools = Array.isArray(info.pools) ? info.pools : [];
    const windows = [];
    for (const spec of USAGE_POOLS) {
      const match = rawPools.find((p) => p?.poolType === spec.poolType);
      if (typeof match?.percentageUsed !== "number" || !(match.percentageUsed >= 0)) continue;
      const rawPct = clampPercent(match.percentageUsed * 100);
      const win = {
        name: spec.name,
        poolType: spec.poolType,
        percentUsed: Math.min(100, Math.round(rawPct)),
        percentUsedExact: round1(rawPct),
        spanSeconds: spec.spanSeconds,
      };
      const resetMs = Date.parse(match.gxu?.windowRefreshesAt ?? "");
      if (Number.isFinite(resetMs)) {
        win.resetsAt = new Date(resetMs).toISOString();
      }
      win.pace = computeWindowPace(win, fetchedAt);
      windows.push(win);
    }
    const overagePool = rawPools.find((p) => p?.poolType === "OVERAGE_CREDITS");
    const overageCreditsRemaining =
      typeof overagePool?.remainingCredits === "number" && Number.isFinite(overagePool.remainingCredits)
        ? overagePool.remainingCredits
        : undefined;
    return {
      ok: true,
      subscriptionTier: info.subscriptionTier ?? null,
      windows,
      ...(overageCreditsRemaining !== undefined ? { overageCreditsRemaining } : {}),
      ...(typeof info.useOverageAiCredits === "boolean"
        ? { useOverageAiCredits: info.useOverageAiCredits }
        : {}),
      fetchedAt,
    };
  }
  if (firstError) throw firstError;
  throw new Error("Gemini usage reply did not include getUsageInfo.");
}

export function classifyUsageTierRank(tier) {
  const norm = String(tier || "").trim().toUpperCase();
  if (!norm) return -1;
  if (norm === "TIER2" || norm.includes("ULTRA")) return 3;
  if (norm === "TIER1" || norm.includes("PRO") || norm.includes("ADVANCED")) return 2;
  if (norm.includes("PLUS")) return 1;
  if (norm === "TIER0" || norm.includes("FREE")) return 0;
  return 0;
}

export function isFreeUsageTier(tier) {
  return classifyUsageTierRank(tier) === 0;
}

export function isPaidUsageTier(tier) {
  return classifyUsageTierRank(tier) >= 1;
}
