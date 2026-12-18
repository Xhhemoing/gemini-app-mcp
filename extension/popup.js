const statusPill = document.getElementById("status-pill");
const langBtn = document.getElementById("lang-btn");
const enabledEl = document.getElementById("enabled");
const autoAllowEl = document.getElementById("auto-allow");
const autoAllowCountEl = document.getElementById("auto-allow-count");
const portEl = document.getElementById("port");
const authUserEl = document.getElementById("auth-user");
const authUserPoolEl = document.getElementById("auth-user-pool");
const tokenEl = document.getElementById("token");
const tabInfoEl = document.getElementById("tab-info");
const feedbackEl = document.getElementById("feedback");
const importFileEl = document.getElementById("import-file");

const quotaTierEl = document.getElementById("quota-tier");
const quotaSlotSwitcherEl = document.getElementById("quota-slot-switcher");
const quotaRoutingBarEl = document.getElementById("quota-routing-bar");
const quotaRoutingStatusEl = document.getElementById("quota-routing-status");
const quotaPrimaryBtn = document.getElementById("quota-primary-btn");
const scanUsageBtn = document.getElementById("scan-usage-btn");
const scanUsageLabelEl = document.getElementById("scan-usage-label");
const quotaWindowsEl = document.getElementById("quota-windows");
const quotaNoticeEl = document.getElementById("quota-notice");
const quotaMetaSummaryEl = document.getElementById("quota-meta-summary");
const quotaNextScanEl = document.getElementById("quota-next-scan");
const quotaSparklineBoxEl = document.getElementById("quota-sparkline-box");
const sparklineTitleEl = document.getElementById("sparkline-title");
const sparklineRangeEl = document.getElementById("sparkline-range");
const sparklineSvgEl = document.getElementById("quota-sparkline-svg");
const quotaHistoryListEl = document.getElementById("quota-history-list");
const quotaCreditsNoteEl = document.getElementById("quota-credits-note");

let currentLang = navigator.language?.toLowerCase().startsWith("zh") ? "zh" : "en";
let autoLoadAttempted = false;
let autoUsageScanAttempted = false;
let isUsageScanning = false;
let lastUsageMonitor = null;
let selectedUsageSlot = null;
let refreshSeq = 0;

function t() {
  return I18N[currentLang] || I18N.en;
}

function round1(val) {
  return Math.round(val * 10) / 10;
}

function clampPct(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Math.min(100, Math.max(0, n));
}

function formatPct(val) {
  const n = round1(clampPct(val));
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

function formatSignedDelta(delta) {
  const rounded = Math.round(delta);
  if (rounded > 0) return `+${rounded}%`;
  if (rounded < 0) return `${rounded}%`;
  return "0%";
}

function formatDuration(seconds, lang) {
  const s = Math.max(0, Math.round(seconds));
  const days = Math.floor(s / 86400);
  const hours = Math.floor((s % 86400) / 3600);
  const mins = Math.floor((s % 3600) / 60);
  if (days > 0) {
    return lang === "zh" ? `${days}天${hours}小时` : `${days}d ${hours}h`;
  }
  if (hours > 0) {
    return lang === "zh" ? `${hours}小时${mins}分` : `${hours}h ${mins}m`;
  }
  return lang === "zh" ? `${Math.max(1, mins)}分钟` : `${Math.max(1, mins)}m`;
}

function formatRelativeAgo(ts, dict, nowMs = Date.now()) {
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return dict.justNow;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return dict.minsAgo(diffMin);
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 48) return dict.hoursAgo(diffHr);
  return dict.daysAgo(Math.floor(diffHr / 24));
}

function formatClockTime(ts) {
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function formatShortTimestamp(ts) {
  if (!Number.isFinite(ts) || ts <= 0) return "--";
  const d = new Date(ts);
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  const da = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${mo}-${da} ${hh}:${mm}`;
}

function formatTierLabel(tier, authSlot) {
  const parts = [];
  const raw = String(tier || "").trim().toUpperCase();
  if (raw.includes("ULTRA") || raw === "TIER2") parts.push("Ultra");
  else if (raw.includes("PRO") || raw === "TIER1") parts.push("Pro");
  else if (raw.includes("PLUS")) parts.push("Plus");
  else if (raw === "TIER0" || raw.includes("FREE")) parts.push("Free");
  else if (raw) parts.push(raw.replace(/^GOOGLE_ONE_AI_/, ""));
  if (authSlot !== undefined && authSlot !== null && String(authSlot) !== "") {
    parts.push(`/u/${authSlot}`);
  }
  return parts.join(" · ");
}

function computeClientWindowPace(win, nowMs = Date.now()) {
  const actualRaw =
    typeof win?.percentUsedExact === "number" && Number.isFinite(win.percentUsedExact)
      ? win.percentUsedExact
      : Number(win?.percentUsed);
  const actualPercent = round1(clampPct(actualRaw));
  const spanSeconds = Number(win?.spanSeconds);
  const spanMs = Number.isFinite(spanSeconds) && spanSeconds > 0 ? spanSeconds * 1000 : 0;
  const resetsAtMs = win?.resetsAt ? Date.parse(win.resetsAt) : NaN;

  if (!spanMs || !Number.isFinite(resetsAtMs)) {
    return {
      actualPercent,
      expectedPercent: null,
      deltaPercent: null,
      paceRatio: null,
      remainingSeconds: null,
      windowExpired: false,
      safeHourlyBudgetPct: null,
      status: actualPercent >= 98 ? "critical" : actualPercent >= 80 ? "ahead" : "unknown",
    };
  }

  const rawRemainingMs = resetsAtMs - nowMs;
  const windowExpired = rawRemainingMs <= 0;
  const remainingMs = Math.max(0, Math.min(spanMs, rawRemainingMs));
  const elapsedMs = Math.max(0, Math.min(spanMs, spanMs - remainingMs));
  const expectedPercent = round1((elapsedMs / spanMs) * 100);
  const deltaPercent = round1(actualPercent - expectedPercent);
  const paceRatio =
    expectedPercent >= 1 ? Math.round((actualPercent / expectedPercent) * 100) / 100 : null;
  const remainingHours = remainingMs / 3_600_000;
  const safeHourlyBudgetPct =
    !windowExpired && remainingHours >= 0.05
      ? round1(Math.max(0, 100 - actualPercent) / remainingHours)
      : null;

  let status = "on_pace";
  if (actualPercent >= 98 || deltaPercent >= 20 || (actualPercent >= 90 && deltaPercent > 0)) {
    status = "critical";
  } else if (deltaPercent >= 5) {
    status = "ahead";
  } else if (deltaPercent <= -5) {
    status = "under";
  }

  return {
    actualPercent,
    expectedPercent,
    deltaPercent,
    paceRatio,
    remainingSeconds: Math.round(remainingMs / 1000),
    windowExpired,
    safeHourlyBudgetPct,
    status,
  };
}

function getWindowDisplayName(win, dict) {
  if (win?.poolType === "GXU_FIVE_HOURLY") return dict.window5h;
  if (win?.poolType === "GXU_WEEKLY") return dict.window7d;
  return win?.name || "Quota";
}

function setScanButtonBusy(busy) {
  isUsageScanning = busy;
  scanUsageBtn.disabled = busy;
  scanUsageBtn.classList.toggle("is-scanning", busy);
  scanUsageLabelEl.textContent = busy ? t().scanning : t().scanNow;
}

function renderSparkline(history, dict) {
  if (!Array.isArray(history) || history.length < 2) {
    quotaSparklineBoxEl.hidden = true;
    return;
  }
  const preferWeekly = history.some((h) =>
    (h.windows || []).some((w) => w.poolType === "GXU_WEEKLY"),
  );
  const targetPool = preferWeekly ? "GXU_WEEKLY" : "GXU_FIVE_HOURLY";
  const points = [];
  for (const sample of history) {
    const win = (sample.windows || []).find((w) => w.poolType === targetPool);
    if (!win) continue;
    const actual = clampPct(win.percentUsedExact ?? win.percentUsed);
    const expected =
      typeof win.expectedPercent === "number" && Number.isFinite(win.expectedPercent)
        ? clampPct(win.expectedPercent)
        : null;
    points.push({ actual, expected, scannedAt: sample.scannedAt });
  }
  if (points.length < 2) {
    quotaSparklineBoxEl.hidden = true;
    return;
  }

  quotaSparklineBoxEl.hidden = false;
  const winLabel = targetPool === "GXU_WEEKLY" ? dict.window7d : dict.window5h;
  sparklineTitleEl.textContent = dict.sparklineTitle(winLabel, points.length);
  const firstPt = points[0];
  const lastPt = points[points.length - 1];
  sparklineRangeEl.textContent = `${formatPct(firstPt.actual)}% → ${formatPct(lastPt.actual)}%`;

  const W = 280;
  const H = 44;
  const padX = 4;
  const padY = 5;
  const innerW = W - padX * 2;
  const innerH = H - padY * 2;
  const allVals = points.flatMap((p) => (p.expected !== null ? [p.actual, p.expected] : [p.actual]));
  const rawMin = Math.min(...allVals);
  const rawMax = Math.max(...allVals);
  let yMin = Math.max(0, Math.floor((rawMin - 6) / 10) * 10);
  let yMax = Math.min(100, Math.ceil((rawMax + 6) / 10) * 10);
  if (yMax - yMin < 20) {
    const mid = (yMin + yMax) / 2;
    yMin = Math.max(0, Math.round(mid - 10));
    yMax = Math.min(100, yMin + 20);
  }
  const ySpan = Math.max(1, yMax - yMin);
  const toX = (idx) => padX + (idx / (points.length - 1)) * innerW;
  const toY = (pct) => padY + innerH - ((clampPct(pct) - yMin) / ySpan) * innerH;

  const actualCoords = points.map((p, idx) => `${toX(idx).toFixed(1)},${toY(p.actual).toFixed(1)}`).join(" ");
  const expectedCoords = points
    .map((p, idx) => (p.expected !== null ? `${toX(idx).toFixed(1)},${toY(p.expected).toFixed(1)}` : null))
    .filter(Boolean)
    .join(" ");

  const svgNs = "http://www.w3.org/2000/svg";
  sparklineSvgEl.replaceChildren();

  // Horizontal midpoint hairline
  const midVal = (yMin + yMax) / 2;
  const midLine = document.createElementNS(svgNs, "line");
  midLine.setAttribute("x1", String(padX));
  midLine.setAttribute("x2", String(W - padX));
  midLine.setAttribute("y1", toY(midVal).toFixed(1));
  midLine.setAttribute("y2", toY(midVal).toFixed(1));
  midLine.setAttribute("stroke", "var(--line-strong)");
  midLine.setAttribute("stroke-dasharray", "2 3");
  midLine.setAttribute("stroke-width", "1");
  sparklineSvgEl.appendChild(midLine);

  // Subtle area fill under actual usage curve
  const areaPoly = document.createElementNS(svgNs, "polygon");
  areaPoly.setAttribute("fill", "var(--accent-soft)");
  areaPoly.setAttribute(
    "points",
    `${padX},${(H - padY).toFixed(1)} ${actualCoords} ${(W - padX).toFixed(1)},${(H - padY).toFixed(1)}`,
  );
  sparklineSvgEl.appendChild(areaPoly);

  if (expectedCoords) {
    const expPoly = document.createElementNS(svgNs, "polyline");
    expPoly.setAttribute("fill", "none");
    expPoly.setAttribute("stroke", "var(--fg)");
    expPoly.setAttribute("stroke-opacity", "0.52");
    expPoly.setAttribute("stroke-width", "1.4");
    expPoly.setAttribute("stroke-dasharray", "3 2.5");
    expPoly.setAttribute("points", expectedCoords);
    sparklineSvgEl.appendChild(expPoly);
  }

  const actPoly = document.createElementNS(svgNs, "polyline");
  actPoly.setAttribute("fill", "none");
  actPoly.setAttribute("stroke", "var(--accent)");
  actPoly.setAttribute("stroke-width", "2");
  actPoly.setAttribute("stroke-linecap", "round");
  actPoly.setAttribute("stroke-linejoin", "round");
  actPoly.setAttribute("points", actualCoords);
  sparklineSvgEl.appendChild(actPoly);

  const lastDot = document.createElementNS(svgNs, "circle");
  lastDot.setAttribute("cx", toX(points.length - 1).toFixed(1));
  lastDot.setAttribute("cy", toY(lastPt.actual).toFixed(1));
  lastDot.setAttribute("r", "2.8");
  lastDot.setAttribute("fill", "var(--accent)");
  sparklineSvgEl.appendChild(lastDot);
}

function renderHistoryList(history, dict) {
  quotaHistoryListEl.replaceChildren();
  if (!Array.isArray(history) || history.length === 0) {
    const empty = document.createElement("div");
    empty.className = "msg";
    empty.textContent = dict.historyEmpty;
    quotaHistoryListEl.appendChild(empty);
    return;
  }

  const header = document.createElement("div");
  header.className = "history-row header-row";
  const h1 = document.createElement("span");
  h1.textContent = dict.historyColTime;
  const h2 = document.createElement("span");
  h2.className = "history-cell-right";
  h2.textContent = dict.historyCol5h;
  const h3 = document.createElement("span");
  h3.className = "history-cell-right";
  h3.textContent = dict.historyCol7d;
  header.append(h1, h2, h3);
  quotaHistoryListEl.appendChild(header);

  const recent = history.slice(-6).reverse();
  const fmtPair = (win) => {
    if (!win) return "—";
    const act = `${Math.round(clampPct(win.percentUsedExact ?? win.percentUsed))}%`;
    const exp =
      typeof win.expectedPercent === "number" && Number.isFinite(win.expectedPercent)
        ? `${Math.round(clampPct(win.expectedPercent))}%`
        : "—";
    return `${act} / ${exp}`;
  };

  for (const sample of recent) {
    const row = document.createElement("div");
    row.className = "history-row";
    const w5 = (sample.windows || []).find((w) => w.poolType === "GXU_FIVE_HOURLY");
    const w7 = (sample.windows || []).find((w) => w.poolType === "GXU_WEEKLY");
    const c1 = document.createElement("span");
    c1.textContent = formatShortTimestamp(sample.scannedAt);
    const c2 = document.createElement("span");
    c2.className = "history-cell-right";
    c2.textContent = fmtPair(w5);
    const c3 = document.createElement("span");
    c3.className = "history-cell-right";
    c3.textContent = fmtPair(w7);
    row.append(c1, c2, c3);
    quotaHistoryListEl.appendChild(row);
  }
}

function renderSlotSwitcher(monitor) {
  if (!quotaSlotSwitcherEl) return;
  const slots = Array.isArray(monitor?.slotsSummary) ? monitor.slotsSummary : [];
  if (slots.length < 2) {
    quotaSlotSwitcherEl.hidden = true;
    quotaSlotSwitcherEl.replaceChildren();
  } else {
    quotaSlotSwitcherEl.hidden = false;
    quotaSlotSwitcherEl.replaceChildren();
    for (const item of slots) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `slot-pill${item.authSlot === monitor.authSlot ? " is-active" : ""}`;
      const label = document.createElement("span");
      const star = item.isPrimary ? "★ " : "";
      label.textContent = `${star}${formatTierLabel(item.subscriptionTier, item.authSlot)}`;
      btn.appendChild(label);
      if (typeof item.fiveHourUsed === "number") {
        const pct = document.createElement("span");
        pct.className = "slot-pill-pct";
        pct.textContent = `${Math.round(item.fiveHourUsed)}%`;
        btn.appendChild(pct);
      }
      btn.addEventListener("click", () => {
        selectedUsageSlot = item.authSlot;
        void refresh();
      });
      quotaSlotSwitcherEl.appendChild(btn);
    }
  }

  if (quotaRoutingBarEl && quotaRoutingStatusEl && quotaPrimaryBtn) {
    const primarySlot = monitor?.primarySlot || null;
    const currentSlot = monitor?.authSlot;
    if (slots.length < 2 && !(primarySlot && primarySlot !== currentSlot)) {
      quotaRoutingBarEl.hidden = true;
      return;
    }
    const dict = t();
    quotaRoutingBarEl.hidden = false;
    if (primarySlot) {
      quotaRoutingStatusEl.textContent = dict.routingPrimary(primarySlot);
      quotaRoutingStatusEl.className = "routing-status is-primary";
    } else {
      quotaRoutingStatusEl.textContent = dict.routingProportional;
      quotaRoutingStatusEl.className = "routing-status";
    }
    if (primarySlot && primarySlot === currentSlot) {
      quotaPrimaryBtn.textContent = dict.clearPrimaryBtn;
      quotaPrimaryBtn.dataset.targetPrimary = "";
    } else {
      quotaPrimaryBtn.textContent = dict.setPrimaryBtn;
      quotaPrimaryBtn.dataset.targetPrimary = currentSlot || "";
    }
  }
}

function renderUsageMonitor(monitor, nowMs = Date.now()) {
  lastUsageMonitor = monitor || null;
  if (
    monitor?.authSlot &&
    selectedUsageSlot &&
    Array.isArray(monitor.slotsSummary) &&
    monitor.slotsSummary.length > 0 &&
    !monitor.slotsSummary.some((s) => s.authSlot === selectedUsageSlot)
  ) {
    selectedUsageSlot = monitor.authSlot;
  }
  const dict = t();

  const tierText = formatTierLabel(monitor?.latest?.subscriptionTier, monitor?.authSlot);
  quotaTierEl.textContent = tierText;
  renderSlotSwitcher(monitor);

  const historyCount = Number(monitor?.historyCount) || 0;
  const ago = formatRelativeAgo(monitor?.lastSuccessAt || monitor?.lastScanAt, dict, nowMs);
  quotaMetaSummaryEl.textContent =
    historyCount > 0 || ago ? dict.quotaMetaSummary(historyCount, ago) : dict.quotaAutoMeta;

  if (Number.isFinite(monitor?.nextScanAt) && monitor.nextScanAt > 0) {
    quotaNextScanEl.textContent = dict.quotaNextScan(formatClockTime(monitor.nextScanAt));
  } else {
    quotaNextScanEl.textContent = "";
  }

  quotaWindowsEl.replaceChildren();
  const windows = Array.isArray(monitor?.latest?.windows) ? monitor.latest.windows : [];
  if (windows.length === 0) {
    const emptyEl = document.createElement("div");
    emptyEl.className = "quota-empty";
    emptyEl.textContent = isUsageScanning ? dict.quotaEmptyScanning : dict.quotaEmptyIdle;
    quotaWindowsEl.appendChild(emptyEl);
  } else {
    for (const win of windows) {
      const pace = computeClientWindowPace(win, nowMs);
      const winEl = document.createElement("div");
      winEl.className = "quota-window";

      // Top line: window name + reset countdown | actual % + pace status pill
      const top = document.createElement("div");
      top.className = "quota-row-top";

      const meta = document.createElement("div");
      meta.className = "quota-win-meta";
      const nameEl = document.createElement("span");
      nameEl.className = "quota-win-name";
      nameEl.textContent = getWindowDisplayName(win, dict);
      const resetEl = document.createElement("span");
      resetEl.className = "quota-reset";
      if (pace.expectedPercent === null) {
        resetEl.textContent = dict.resetUnknown;
      } else if (pace.windowExpired) {
        resetEl.textContent = dict.resetDue;
      } else {
        resetEl.textContent = dict.resetsIn(formatDuration(pace.remainingSeconds, currentLang));
      }
      meta.append(nameEl, resetEl);

      const readout = document.createElement("div");
      readout.className = "quota-readout";
      const pctEl = document.createElement("span");
      pctEl.className = "quota-pct";
      pctEl.textContent = `${Math.round(pace.actualPercent)}%`;

      const badge = document.createElement("span");
      badge.className = `pace-badge ${pace.status}`;
      const signed = pace.deltaPercent !== null ? formatSignedDelta(pace.deltaPercent) : "";
      if (pace.status === "under") badge.textContent = dict.paceUnder(signed);
      else if (pace.status === "on_pace") badge.textContent = dict.paceOn(signed);
      else if (pace.status === "ahead") badge.textContent = dict.paceAhead(signed);
      else if (pace.status === "critical") badge.textContent = dict.paceCritical(signed || `${Math.round(pace.actualPercent)}%`);
      else badge.textContent = dict.paceUnknown;

      readout.append(pctEl, badge);
      top.append(meta, readout);

      // Middle: dual-comparison percentage progress bar
      const barWrap = document.createElement("div");
      barWrap.className = "pace-bar-wrap";
      const track = document.createElement("div");
      track.className = "pace-track";
      track.setAttribute("role", "progressbar");
      track.setAttribute("aria-valuemin", "0");
      track.setAttribute("aria-valuemax", "100");
      track.setAttribute("aria-valuenow", String(Math.round(pace.actualPercent)));
      track.setAttribute(
        "aria-label",
        `${getWindowDisplayName(win, dict)} ${dict.compareLine(formatPct(pace.actualPercent), pace.expectedPercent !== null ? formatPct(pace.expectedPercent) : null)}`,
      );

      const trackInner = document.createElement("div");
      trackInner.className = "pace-track-inner";

      if (pace.expectedPercent !== null) {
        const expZone = document.createElement("div");
        expZone.className = "pace-expected-zone";
        expZone.style.transform = `translateX(${(pace.expectedPercent - 100).toFixed(2)}%)`;
        trackInner.appendChild(expZone);
      }

      const actualFill = document.createElement("div");
      actualFill.className = `pace-actual-fill ${pace.status}`;
      actualFill.style.transform = `translateX(${(pace.actualPercent - 100).toFixed(2)}%)`;
      trackInner.appendChild(actualFill);
      track.appendChild(trackInner);

      if (pace.expectedPercent !== null) {
        const markerRail = document.createElement("div");
        markerRail.className = "pace-marker-rail";
        markerRail.style.transform = `translateX(${Math.min(99.5, Math.max(0.5, pace.expectedPercent)).toFixed(2)}%)`;
        const marker = document.createElement("div");
        marker.className = "pace-marker";
        marker.title = `${dict.legendExpected}: ${formatPct(pace.expectedPercent)}%`;
        markerRail.appendChild(marker);
        track.appendChild(markerRail);
      }
      barWrap.appendChild(track);

      // Bottom line: Used X% · Ideal Y% | Pace ratio or safe hourly budget
      const sub = document.createElement("div");
      sub.className = "quota-row-sub";
      const cmp = document.createElement("span");
      cmp.textContent = dict.compareLine(
        formatPct(pace.actualPercent),
        pace.expectedPercent !== null ? formatPct(pace.expectedPercent) : null,
      );
      const rightMetric = document.createElement("span");
      rightMetric.className = "quota-sub-metric";
      if (pace.paceRatio !== null) {
        rightMetric.textContent = dict.paceRatioLabel(pace.paceRatio);
      } else if (pace.safeHourlyBudgetPct !== null) {
        rightMetric.textContent = dict.safeBudgetLabel(formatPct(pace.safeHourlyBudgetPct));
      } else {
        rightMetric.textContent = "";
      }
      sub.append(cmp, rightMetric);

      winEl.append(top, barWrap, sub);
      quotaWindowsEl.appendChild(winEl);
    }
  }

  // Error notice (preserving cached windows if available)
  quotaNoticeEl.className = "quota-notice";
  if (monitor?.lastError) {
    const errText = String(monitor.lastError);
    if (errText === "NO_PAID_ACCOUNT") {
      quotaNoticeEl.textContent = dict.quotaErrNoPaid;
    } else if (/not signed in|expired|sign in/i.test(errText)) {
      quotaNoticeEl.textContent = dict.quotaErrNotSignedIn;
    } else {
      quotaNoticeEl.textContent = `${dict.quotaErrPrefix}${errText}`;
      if (windows.length === 0) quotaNoticeEl.classList.add("err");
    }
  } else {
    quotaNoticeEl.textContent = "";
  }

  // History sparkline & recent hourly table
  const recentHistory = Array.isArray(monitor?.recentHistory) ? monitor.recentHistory : [];
  renderSparkline(recentHistory, dict);
  renderHistoryList(recentHistory, dict);

  if (typeof monitor?.latest?.overageCreditsRemaining === "number") {
    quotaCreditsNoteEl.textContent = dict.overageCredits(monitor.latest.overageCreditsRemaining);
  } else {
    quotaCreditsNoteEl.textContent = "";
  }
}

function buildStandalonePreviewMonitor(mode) {
  const now = Date.now();
  if (mode === "empty") {
    return {
      authSlot: "1",
      scanIntervalMinutes: 60,
      scanning: false,
      lastScanAt: null,
      lastSuccessAt: null,
      nextScanAt: now + 60 * 60_000,
      lastError: null,
      isStale: true,
      latest: null,
      historyCount: 0,
      historyCapacity: 168,
      recentHistory: [],
    };
  }
  if (mode === "error") {
    return {
      authSlot: "1",
      scanIntervalMinutes: 60,
      scanning: false,
      lastScanAt: now - 5 * 60_000,
      lastSuccessAt: null,
      nextScanAt: now + 55 * 60_000,
      lastError: "Google session is not signed in or expired in Chrome.",
      isStale: true,
      latest: null,
      historyCount: 0,
      historyCapacity: 168,
      recentHistory: [],
    };
  }
  const presets = {
    ahead: { p5: 76.2, rem5h: 2.8, p7: 58.4, rem7d: 3.9 },
    critical: { p5: 96.0, rem5h: 3.1, p7: 84.5, rem7d: 3.4 },
    under: { p5: 34.0, rem5h: 1.9, p7: 41.2, rem7d: 2.6 },
  };
  const cfg = presets[mode] || presets.under;
  const reset5 = new Date(now + cfg.rem5h * 3_600_000).toISOString();
  const reset7 = new Date(now + cfg.rem7d * 86_400_000).toISOString();
  const history = [];
  for (let i = 7; i >= 0; i--) {
    const ts = now - i * 3_600_000;
    const frac = (8 - i) / 8;
    const p5 = round1(Math.max(4, cfg.p5 * (0.45 + 0.55 * frac)));
    const p7 = round1(Math.max(12, cfg.p7 - i * 1.4));
    const w5Pace = computeClientWindowPace(
      { poolType: "GXU_FIVE_HOURLY", percentUsed: Math.round(p5), percentUsedExact: p5, resetsAt: reset5, spanSeconds: 18000 },
      ts,
    );
    const w7Pace = computeClientWindowPace(
      { poolType: "GXU_WEEKLY", percentUsed: Math.round(p7), percentUsedExact: p7, resetsAt: reset7, spanSeconds: 604800 },
      ts,
    );
    history.push({
      scannedAt: ts,
      reason: "alarm",
      subscriptionTier: "GOOGLE_ONE_AI_ULTRA",
      windows: [
        { poolType: "GXU_FIVE_HOURLY", name: "5 hours", percentUsed: Math.round(p5), percentUsedExact: p5, expectedPercent: w5Pace.expectedPercent, deltaPercent: w5Pace.deltaPercent, resetsAt: reset5, spanSeconds: 18000 },
        { poolType: "GXU_WEEKLY", name: "7 days", percentUsed: Math.round(p7), percentUsedExact: p7, expectedPercent: w7Pace.expectedPercent, deltaPercent: w7Pace.deltaPercent, resetsAt: reset7, spanSeconds: 604800 },
      ],
    });
  }
  return {
    authSlot: "1",
    scanIntervalMinutes: 60,
    scanning: false,
    lastScanAt: now - 12 * 60_000,
    lastSuccessAt: now - 12 * 60_000,
    nextScanAt: now + 48 * 60_000,
    lastError: null,
    isStale: false,
    latest: {
      ok: true,
      subscriptionTier: "GOOGLE_ONE_AI_ULTRA",
      fetchedAt: now - 12 * 60_000,
      windows: [
        { name: "5 hours", poolType: "GXU_FIVE_HOURLY", percentUsed: Math.round(cfg.p5), percentUsedExact: cfg.p5, resetsAt: reset5, spanSeconds: 18000 },
        { name: "7 days", poolType: "GXU_WEEKLY", percentUsed: Math.round(cfg.p7), percentUsedExact: cfg.p7, resetsAt: reset7, spanSeconds: 604800 },
      ],
    },
    historyCount: history.length,
    historyCapacity: 168,
    recentHistory: history,
  };
}

function applyStaticLabels() {
  const dict = t();
  document.documentElement.lang = currentLang === "zh" ? "zh-CN" : "en";
  langBtn.textContent = dict.langSwitch;
  for (const el of document.querySelectorAll("[data-i18n]")) {
    const key = el.getAttribute("data-i18n");
    if (key && typeof dict[key] === "string") {
      el.textContent = dict[key];
    }
  }
  scanUsageLabelEl.textContent = isUsageScanning ? dict.scanning : dict.scanNow;
  authUserEl.placeholder = dict.authUserPlaceholder;
  if (authUserPoolEl) {
    authUserPoolEl.placeholder = dict.authUserPoolPlaceholder;
  }
  if (!tokenEl.value) {
    tokenEl.placeholder = dict.tokenPlaceholder;
  }
}

async function initLanguage() {
  try {
    const params = new URLSearchParams(location.search || "");
    const forcedLang = params.get("lang");
    if (forcedLang === "zh" || forcedLang === "en") {
      currentLang = forcedLang;
      applyStaticLabels();
      return;
    }
    const stored = await chrome.storage.local.get(["uiLang"]);
    if (stored?.uiLang === "en" || stored?.uiLang === "zh") {
      currentLang = stored.uiLang;
    }
  } catch {
    // ignore storage errors
  }
  applyStaticLabels();
}

langBtn.addEventListener("click", async () => {
  currentLang = currentLang === "zh" ? "en" : "zh";
  await globalThis.chrome?.storage?.local?.set?.({ uiLang: currentLang }).catch(() => {});
  applyStaticLabels();
  await refresh();
});

async function triggerUsageScan({ forceRefresh = true, reason = "manual", scanAll = false } = {}) {
  if (isUsageScanning) return;
  if (!globalThis.chrome?.runtime?.sendMessage) {
    setScanButtonBusy(true);
    setTimeout(() => {
      setScanButtonBusy(false);
      renderUsageMonitor(buildStandalonePreviewMonitor("under"));
    }, 280);
    return;
  }
  setScanButtonBusy(true);
  if (!lastUsageMonitor?.latest?.windows?.length) {
    renderUsageMonitor(lastUsageMonitor);
  }
  try {
    const res = await chrome.runtime.sendMessage({
      type: "popup_scan_usage",
      ...(selectedUsageSlot ? { authUser: selectedUsageSlot } : {}),
      ...(scanAll ? { scanAll: true } : {}),
      forceRefresh,
      reason,
    });
    if (res?.usageMonitor) {
      renderUsageMonitor(res.usageMonitor);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    renderUsageMonitor({
      ...(lastUsageMonitor || {}),
      lastError: msg,
    });
  } finally {
    setScanButtonBusy(false);
  }
}

scanUsageBtn.addEventListener("click", () => {
  void triggerUsageScan({ forceRefresh: true, reason: "manual", scanAll: true });
});

if (quotaPrimaryBtn) {
  quotaPrimaryBtn.addEventListener("click", async () => {
    const target = quotaPrimaryBtn.dataset.targetPrimary ?? "";
    if (!globalThis.chrome?.runtime?.sendMessage) return;
    quotaPrimaryBtn.disabled = true;
    try {
      const res = await chrome.runtime.sendMessage({
        type: "popup_set_primary_slot",
        primarySlot: target,
        viewSlot: selectedUsageSlot || lastUsageMonitor?.authSlot || "",
      });
      if (res && res.ok === false) {
        feedbackEl.textContent = res.error || t().saveFailedErr;
        return;
      }
      if (res?.usageMonitor) {
        renderUsageMonitor(res.usageMonitor);
      }
    } catch (err) {
      feedbackEl.textContent = err instanceof Error ? err.message : String(err);
    } finally {
      quotaPrimaryBtn.disabled = false;
    }
  });
}

async function applyParsedConfig(parsed) {
  const dict = t();
  if (!parsed || typeof parsed !== "object" || typeof parsed.token !== "string" || !parsed.token.trim()) {
    throw new Error(dict.missingTokenErr);
  }
  const port =
    Number.isInteger(parsed.port) && parsed.port >= 1024 && parsed.port <= 65535
      ? parsed.port
      : 17321;
  const authUser = typeof parsed.authUser === "string" ? parsed.authUser.trim() : "";
  const authUserPool = Array.isArray(parsed.authUserPool)
    ? parsed.authUserPool.map((s) => String(s).trim()).filter((s) => /^\d+$/.test(s))
    : typeof parsed.authUserPool === "string"
      ? parsed.authUserPool
          .split(/[,\s]+/)
          .map((s) => s.trim())
          .filter((s) => /^\d+$/.test(s))
      : [];

  const res = await chrome.runtime.sendMessage({
    type: "popup_save_settings",
    enabled: true,
    port,
    authUser,
    authUserPool,
    token: parsed.token.trim(),
  });
  if (!res?.ok) {
    throw new Error(res?.error || dict.saveFailedErr);
  }
  return { port };
}

async function loadLocalConfigFromExtension() {
  const resp = await fetch(chrome.runtime.getURL("local-config.json"), { cache: "no-store" });
  if (!resp.ok) {
    throw new Error(t().missingLocalConfigErr(resp.status));
  }
  const parsed = await resp.json();
  return applyParsedConfig(parsed);
}

document.getElementById("import-btn").addEventListener("click", () => {
  importFileEl.value = "";
  importFileEl.click();
});

importFileEl.addEventListener("change", async () => {
  const file = importFileEl.files?.[0];
  if (!file) return;
  feedbackEl.textContent = t().importingMsg;
  try {
    const parsed = JSON.parse(await file.text());
    const { port } = await applyParsedConfig(parsed);
    feedbackEl.textContent = t().importedMsg(port);
    setTimeout(refresh, 400);
  } catch (err) {
    feedbackEl.textContent = err instanceof Error ? err.message : String(err);
  }
});

document.getElementById("auto-load-btn").addEventListener("click", async () => {
  feedbackEl.textContent = t().loadingLocalMsg;
  try {
    const { port } = await loadLocalConfigFromExtension();
    feedbackEl.textContent = t().loadedLocalMsg(port);
    setTimeout(refresh, 400);
  } catch (err) {
    feedbackEl.textContent = err instanceof Error ? err.message : String(err);
  }
});

async function refresh() {
  const dict = t();
  if (!globalThis.chrome?.runtime?.sendMessage) {
    const params = new URLSearchParams(location.search || "");
    const demoMode = params.get("demo") || "under";
    statusPill.className = "pill ok";
    statusPill.textContent = dict.connected;
    tabInfoEl.textContent = dict.tabNone;
    feedbackEl.textContent = dict.readyMsg;
    renderUsageMonitor(buildStandalonePreviewMonitor(demoMode));
    if (params.get("history") === "open") {
      const drawer = document.getElementById("quota-history-drawer");
      if (drawer) drawer.open = true;
    }
    return;
  }
  const seq = ++refreshSeq;
  let state;
  try {
    state = await chrome.runtime.sendMessage({
      type: "popup_get_state",
      ...(selectedUsageSlot ? { authUser: selectedUsageSlot } : {}),
    });
  } catch (err) {
    if (seq !== refreshSeq) return;
    statusPill.className = "pill err";
    statusPill.textContent = dict.disconnected;
    feedbackEl.textContent = err instanceof Error ? err.message : String(err);
    return;
  }
  if (!state || seq !== refreshSeq) return;

  // Auto-load local-config.json on first open when token is not yet configured
  if (!state.settings.hasToken && !autoLoadAttempted) {
    autoLoadAttempted = true;
    feedbackEl.textContent = dict.autoLoadingMsg;
    try {
      await loadLocalConfigFromExtension();
      setTimeout(refresh, 400);
      return;
    } catch (err) {
      feedbackEl.textContent = err instanceof Error ? err.message : String(err);
    }
  }

  enabledEl.checked = Boolean(state.settings.enabled);
  if (autoAllowEl) {
    autoAllowEl.checked = Boolean(state.settings.autoAllowActionCards);
  }
  if (autoAllowCountEl) {
    const cnt = Number(state.autoAllowCount) || 0;
    autoAllowCountEl.textContent = cnt > 0 ? dict.autoAllowBadge(cnt) : "";
  }
  portEl.value = String(state.settings.port || 17321);
  authUserEl.value = state.settings.authUser || "";
  if (authUserPoolEl) {
    authUserPoolEl.value = Array.isArray(state.settings.authUserPool)
      ? state.settings.authUserPool.join(",")
      : "";
  }
  if (state.settings.hasToken && !tokenEl.value) {
    tokenEl.placeholder = dict.tokenConfigured(state.settings.tokenPreview);
  } else if (!tokenEl.value) {
    tokenEl.placeholder = dict.tokenPlaceholder;
  }

  statusPill.className = "pill";
  if (!state.settings.hasToken || state.status === "auth_failed") {
    statusPill.textContent = dict.disconnected;
    statusPill.classList.add("err");
  } else if (state.status === "gate_warning" || state.status === "login_warning") {
    statusPill.textContent = dict.actionRequired;
    statusPill.classList.add("warn");
  } else if (state.connected) {
    statusPill.textContent = dict.connected;
    statusPill.classList.add("ok");
    feedbackEl.textContent = dict.readyMsg;
  } else {
    statusPill.textContent = dict.standby;
    feedbackEl.textContent = state.settings.enabled ? dict.standbyMsg : (state.error || "");
  }

  if (state.error && (!state.settings.hasToken || state.status === "auth_failed")) {
    feedbackEl.textContent = state.error;
  }

  if (state.managedTab) {
    tabInfoEl.textContent = dict.tabActive(
      state.managedTab.id,
      state.managedTab.title || state.managedTab.url,
    );
  } else {
    tabInfoEl.textContent = dict.tabNone;
  }

  if (state.usageMonitor) {
    renderUsageMonitor(state.usageMonitor);
    if (state.usageMonitor.isStale && !autoUsageScanAttempted && !state.usageMonitor.scanning) {
      autoUsageScanAttempted = true;
      void triggerUsageScan({ forceRefresh: true, reason: "popup" });
    }
  }
}

document.getElementById("save-btn").addEventListener("click", async () => {
  feedbackEl.textContent = t().savingMsg;
  try {
    const rawToken = tokenEl.value.trim();
    if (rawToken.startsWith("{")) {
      const parsed = JSON.parse(rawToken);
      await applyParsedConfig(parsed);
    } else {
      const port = Number.parseInt(String(portEl.value || "").trim(), 10);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) {
        throw new Error("Invalid port (expected integer 1024..65535).");
      }
      const authUser = String(authUserEl.value || "").trim();
      if (authUser && !/^\d+$/.test(authUser)) {
        throw new Error("Invalid Account Slot (expected a non-negative integer like 0 or 1).");
      }
      const rawPool = String(authUserPoolEl?.value || "").trim();
      const authUserPool = rawPool
        ? rawPool
            .split(/[,\s]+/)
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
      for (const slot of authUserPool) {
        if (!/^\d+$/.test(slot)) {
          throw new Error("Invalid Account Pool (expected comma-separated integers like 0,1).");
        }
      }
      const res = await chrome.runtime.sendMessage({
        type: "popup_save_settings",
        enabled: enabledEl.checked,
        autoAllowActionCards: Boolean(autoAllowEl?.checked),
        port,
        authUser,
        authUserPool,
        token: rawToken,
      });
      if (!res?.ok) {
        throw new Error(res?.error || t().saveFailedErr);
      }
    }
    tokenEl.value = "";
    autoUsageScanAttempted = false;
    setTimeout(refresh, 400);
  } catch (err) {
    feedbackEl.textContent = err instanceof Error ? err.message : String(err);
  }
});

document.getElementById("reconnect-btn").addEventListener("click", async () => {
  feedbackEl.textContent = t().reconnectingMsg;
  try {
    const res = await chrome.runtime.sendMessage({ type: "popup_reconnect" });
    if (res && res.ok === false) {
      feedbackEl.textContent = res.error || t().saveFailedErr;
      return;
    }
    setTimeout(refresh, 400);
  } catch (err) {
    feedbackEl.textContent = err instanceof Error ? err.message : String(err);
  }
});

document.getElementById("jump-btn").addEventListener("click", async () => {
  try {
    const res = await chrome.runtime.sendMessage({ type: "popup_jump_tab" });
    if (res && res.ok === false) {
      feedbackEl.textContent = res.error || "Failed to open isolated tab.";
      return;
    }
    window.close();
  } catch (err) {
    feedbackEl.textContent = err instanceof Error ? err.message : String(err);
  }
});

document.getElementById("reset-btn").addEventListener("click", async () => {
  feedbackEl.textContent = t().resettingTabMsg;
  try {
    const res = await chrome.runtime.sendMessage({ type: "popup_reset_tab" });
    if (res && res.ok === false) {
      feedbackEl.textContent = res.error || "Failed to reset isolated tab.";
      return;
    }
    setTimeout(refresh, 400);
  } catch (err) {
    feedbackEl.textContent = err instanceof Error ? err.message : String(err);
  }
});

if (autoAllowEl) {
  autoAllowEl.addEventListener("change", async () => {
    try {
      await chrome.runtime.sendMessage({
        type: "popup_set_auto_allow",
        enabled: autoAllowEl.checked,
      });
    } catch {
      // ignore
    }
  });
}

// Keep live pace & reset countdown fresh if popup stays open
setInterval(() => {
  if (lastUsageMonitor && !isUsageScanning) {
    renderUsageMonitor(lastUsageMonitor);
  }
}, 30_000);

void initLanguage().then(() => refresh());
