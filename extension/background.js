import { enrichUsageSnapshotWithPace, parseGeminiUsagePayload, classifyUsageTierRank, isFreeUsageTier, isPaidUsageTier } from "./usage-parser.js";
import { extractRichSourcesFromCandidate, extractRichGeneratedImagesFromCandidate, extractDeepResearchPlanFromCandidate, formatResearchPlanMarkdown, extractArtifactFromUu, extractArtifactsFromCandidate } from "./candidate-parser.js";

// Gemini App MCP Bridge — Chrome MV3 Service Worker
// Strict minimal permissions: no cookies, no <all_urls>.
// Connects to local 127.0.0.1 WebSocket bridge using mutual HMAC-SHA256 handshake.

const DEFAULT_SETTINGS = {
  enabled: true,
  autoAllowActionCards: false,
  port: 17321,
  token: "",
  authUser: "",
  authUserPool: [],
  primarySlot: "",
};

function isActionCardText(text) {
  const clean = String(text || "").trim();
  if (!clean) return false;
  const stripped = clean
    .replace(/```[\s\S]*?```/g, "")
    .replace(/`[^`\n]+`/g, "")
    .replace(/^\s*>.*$/gm, "")
    .replace(
      /["'“”](?:this action has been flagged as potentially unsafe|are you sure you want to proceed with this action\??|是否确定要继续执行此操作|此操作已被标记为可能不安全)["'“”]/gi,
      "",
    )
    .trim();
  if (!stripped) return false;
  const tail = stripped.slice(-1200);
  if (/googleusercontent\.com\/action_card_content\//i.test(tail)) return true;
  if (/this action has been flagged as potentially unsafe/i.test(tail)) return true;
  if (
    /are you sure you want to proceed with this action\?/i.test(tail) &&
    /(?:don['’]?t allow|waiting for your input|run command|review risks|potentially unsafe)/i.test(tail)
  ) {
    return true;
  }
  return /(?:是否确定要继续执行此操作|此操作已被标记为可能不安全)/i.test(tail);
}

function normalizeAuthUserPool(raw) {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(/[,\s]+/)
      : [];
  const unique = [];
  for (const item of list) {
    const clean = String(item ?? "").trim();
    if (clean && /^\d+$/.test(clean) && !unique.includes(clean)) {
      unique.push(clean);
    }
  }
  return unique;
}

const RECONNECT_ALARM = "gemini-mcp-reconnect";
const USAGE_SCAN_ALARM = "gemini-mcp-usage-scan";
const USAGE_SCAN_INTERVAL_MINUTES = 60;
const USAGE_SCAN_INTERVAL_MS = USAGE_SCAN_INTERVAL_MINUTES * 60_000;
const USAGE_MONITOR_STORAGE_KEY = "usageMonitorStore";
const USAGE_HISTORY_MAX_ENTRIES = 168; // 7 days of hourly samples
const USAGE_HISTORY_MIN_GAP_MS = 50 * 60_000;
const USAGE_AUTO_DISCOVERY_SLOTS = ["0", "1", "2", "3", "4"];
const IDLE_CLOSE_MS = 45_000;
const USAGE_QUERY_SIGNATURE = "2/5lDNmBrHIZkSoin7wYb4bP/STTnKMgWgTsrorauoKeg=";
const USAGE_VARIABLES = {
  includeUsageLimits: true,
  g1Request: {
    entrypoints: [
      "GEMINI_USAGE_SETTINGS_UPGRADE_BANNER",
      "GEMINI_USAGE_SETTINGS_AI_CREDITS_UPSELL_CARD",
      "GEMINI_USAGE_SETTINGS_UPGRADE_AND_CREDITS_BANNER",
    ],
  },
  workspaceRequest: {
    recommendationsForSurfaceRequests: [
      {
        recommendationSurface: { rpOnramp: "GEMINI_CHAT_USAGE_LIMITS_UPSELL", version: "1" },
        maxRecommendationCount: 1,
      },
    ],
  },
};
const USAGE_FRESH_MS = 30_000;
const USAGE_RETRY_MS = 10 * 60_000;
const USAGE_ASKED_AGAIN_MS = 60_000;
const usageCache = new Map(); // authUserKey -> { at, promise, snapshot, failed }
const usageAskedAt = new Map(); // authUserKey -> ms
const inFlightUsageScans = new Map(); // authUserKey -> Promise
let usageStoreWriteTail = Promise.resolve();
let usageAlarmRegistered = false;
const APP_TOKEN_TTL_MS = 20 * 60_000;
const DEFAULT_BL = "boq_gemini-web-uiserver_20261118.04_p0";
const BL_VALUE_RE = /^boq_[a-z0-9-]+_\d{8}\.\d{2}_p\d+$/;
const SNLM0E_RE = /"SNlM0e":"([^"]{10,200})"/;
const WIZ_GAIA_OR_EMAIL_RE = /"(?:S06Grb|oPEP7c)":"([^"]{4,160})"/;

function computeAccountIdentityHash(rawIdentity) {
  const s = String(rawIdentity || "").trim().toLowerCase();
  if (!s) return "";
  let h1 = 0xdeadbeef ^ s.length;
  let h2 = 0x41c6ce57 ^ s.length;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `gaia_${(h2 >>> 0).toString(16).padStart(8, "0")}${(h1 >>> 0).toString(16).padStart(8, "0")}`;
}
const CFB2H_RE = /"cfb2h":"([^"]{10,120})"/;
const appTokenCache = new Map(); // authSlot -> { at, xsrf, bl }
const FAST_MODEL_HEX = {
  carbon: "95a4c0abcba24364",
  neon: "e6fa609c3fa255c0",
  hydrogen: "56fdd199312815e2",
  flashLite: "cf41b0e0dd7d53e5",
};
const FAST_INNER_SLOTS = 99;
const GEM_FLAG_INDEX = 19;
const FAST_FEATURE_MODE = {
  deep_research: 1,
  canvas: 2,
  create_image: 14,
  remy: 40,
};
const BATCH_EXEC_MODEL_HEADER =
  "[1,null,null,null,null,null,null,null,[4,5,6,8],null,null,null,null,null,null,null]";
const FAST_ARTIFACTS_URL_RE =
  /!?\[[^\]]*\]\(https?:\/\/googleusercontent\.com\/(?:image_generation_content|youtube_content|map_content|search_content|deep_research_confirmation_content|immersive_entry_chip)\/\d+\)|https?:\/\/googleusercontent\.com\/(?:image_generation_content|youtube_content|map_content|search_content|deep_research_confirmation_content|immersive_entry_chip)\/\d+/g;
const dynamicModelCache = new Map(); // authSlot -> { at, result, hexByTier }
const inFlightModelFetches = new Map(); // authSlot -> { promise, waiters, controller }
const DYNAMIC_MODEL_TTL_MS = 10 * 60_000;
const FAST_UPLOAD_CONCURRENCY = Number.POSITIVE_INFINITY;
let activeFastUploadCount = 0;
const fastUploadWaitQueue = [];
const VERIFICATION_URL_RE =
  /google\.com\/sorry|\/challenge\/|\/recaptcha\/|accounts\.google\.com\/v3\/signin\/challenge/i;
const LOGIN_HOST_RE = /^(accounts|workspace)\.google\.com$/i;

let socket = null;
let connectingPromise = null;
const socketFastControllers = new WeakMap();
let socketAuthenticated = false;
let socketCreatedAtMs = 0;
let lastSocketInboundMs = 0;
let reconnectTimer = null;
let reconnectAttempt = 0;
let lastConnectionError = null;
let lastStatusSummary = "disconnected";
let activeManagedTabId = null;
const slotManagedTabs = new Map(); // non-default tabSlot -> tabId
const slotAuthUsers = new Map(); // non-default tabSlot -> authUser
const slotLastActivityMs = new Map(); // non-default tabSlot -> ms
const slotLifecycleTails = new Map(); // tabSlot -> Promise
const managedScriptsByTabId = new Map(); // tabId -> { tabId, url, ready }
let sessionAuthUser = undefined;
let tabLifecycleTail = Promise.resolve();
let managedScripts = null;
let lastRpcActivityMs = 0;
let inFlightRpcCount = 0;

function normalizeTabSlot(raw) {
  const s = typeof raw === "string" ? raw.trim() : "";
  return s && s !== "default" ? s : "default";
}

function getAllOwnedManagedTabIds() {
  const owned = new Set();
  if (Number.isInteger(activeManagedTabId)) owned.add(activeManagedTabId);
  for (const id of slotManagedTabs.values()) {
    if (Number.isInteger(id)) owned.add(id);
  }
  return owned;
}

function isOwnedManagedTabId(tabId) {
  if (!Number.isInteger(tabId)) return false;
  if (tabId === activeManagedTabId) return true;
  for (const id of slotManagedTabs.values()) {
    if (id === tabId) return true;
  }
  return false;
}

function buildAppBaseUrl(authUser) {
  const clean = typeof authUser === "string" ? authUser.trim() : "";
  if (clean && /^\d+$/.test(clean)) {
    return `https://gemini.google.com/u/${clean}/app`;
  }
  return "https://gemini.google.com/app";
}

function isGeminiOrigin(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.hostname === "gemini.google.com";
  } catch {
    return false;
  }
}

function withManagedBootstrapHash(url) {
  return isGeminiOrigin(url) && !url.includes("#") ? url + "#__gemini_mcp" : url;
}

function extractConversationId(url) {
  try {
    const parsed = new URL(url);
    const appMatch = parsed.pathname.match(/(?:\/u\/\d+)?\/app\/([a-zA-Z0-9_-]{3,})/);
    if (appMatch) return appMatch[1];
    const gemMatch = parsed.pathname.match(/(?:\/u\/\d+)?\/gem\/[^/]+\/([a-zA-Z0-9_-]{3,})/);
    if (gemMatch) return gemMatch[1];
    return null;
  } catch {
    return null;
  }
}

function classifyOffOriginUrl(url) {
  if (!url) return null;
  if (VERIFICATION_URL_RE.test(url)) {
    return {
      status: "needs_human_verification",
      url,
      conversationId: null,
      title: null,
      currentModel: null,
      connectionMode: "extension",
      actionRequired:
        "Google requires human verification (CAPTCHA / 2FA) in the isolated Gemini tab. Click the Gemini MCP extension icon -> Jump to Gemini Tab to complete it manually.",
    };
  }
  try {
    const host = new URL(url).hostname;
    if (LOGIN_HOST_RE.test(host)) {
      return {
        status: "needs_login",
        url,
        conversationId: null,
        title: null,
        currentModel: null,
        connectionMode: "extension",
        actionRequired:
          "Please sign in to your Google account in the isolated Gemini tab. Click the Gemini MCP extension icon -> Jump to Gemini Tab.",
      };
    }
  } catch {
    // ignore
  }
  return null;
}

let bundledLocalConfigChecked = false;
let autoAllowWriteChain = Promise.resolve();

async function loadBundledLocalConfig(forceOverwrite = false) {
  if (!forceOverwrite && bundledLocalConfigChecked) {
    return false;
  }
  try {
    const existing = await chrome.storage.local.get(["token", "authUser", "autoAllowActionCards"]);
    const hasToken = typeof existing.token === "string" && existing.token.trim().length >= 32;
    const hasAuthUser = typeof existing.authUser === "string";
    const hasAutoAllow = typeof existing.autoAllowActionCards === "boolean";
    bundledLocalConfigChecked = true;
    if (!forceOverwrite && hasToken && hasAuthUser && hasAutoAllow) {
      return false;
    }
    if (!chrome.runtime?.getURL) return false;
    const resp = await fetch(chrome.runtime.getURL("local-config.json"));
    if (!resp.ok) return false;
    const data = await resp.json();
    if (!data || typeof data !== "object") return false;
    if (!forceOverwrite && hasToken) {
      const patch = {};
      const bundledAuthUser = typeof data.authUser === "string" ? data.authUser.trim() : "";
      if (!hasAuthUser && bundledAuthUser && /^\d+$/.test(bundledAuthUser)) {
        patch.authUser = bundledAuthUser;
      }
      if (!hasAutoAllow && typeof data.autoAllowActionCards === "boolean") {
        patch.autoAllowActionCards = data.autoAllowActionCards;
      }
      if (Object.keys(patch).length > 0) {
        await chrome.storage.local.set(patch);
        return true;
      }
      return false;
    }
    if (typeof data.token !== "string" || data.token.trim().length < 16) {
      return false;
    }
    const bundledPool = normalizeAuthUserPool(data.authUserPool);
    const bundledPrimary = typeof data.primarySlot === "string" && /^\d+$/.test(data.primarySlot.trim()) ? data.primarySlot.trim() : "";
    const next = {
      enabled: true,
      token: data.token.trim(),
      ...(typeof data.autoAllowActionCards === "boolean"
        ? { autoAllowActionCards: data.autoAllowActionCards }
        : {}),
      ...(Number.isInteger(data.port) && data.port >= 1024 && data.port <= 65535
        ? { port: data.port }
        : {}),
      ...(typeof data.authUser === "string" ? { authUser: data.authUser.trim() } : {}),
      ...(bundledPool.length > 0 ? { authUserPool: bundledPool } : {}),
      ...(bundledPrimary ? { primarySlot: bundledPrimary } : {}),
    };
    await chrome.storage.local.set(next);
    return true;
  } catch {
    return false;
  }
}

async function getSettings() {
  await loadBundledLocalConfig(false);
  const stored = await chrome.storage.local.get([
    "enabled",
    "autoAllowActionCards",
    "port",
    "token",
    "authUser",
    "authUserPool",
    "primarySlot",
  ]);
  const rawPrimary = typeof stored.primarySlot === "string" ? stored.primarySlot.trim() : "";
  return {
    enabled: stored.enabled !== undefined ? Boolean(stored.enabled) : DEFAULT_SETTINGS.enabled,
    autoAllowActionCards:
      stored.autoAllowActionCards !== undefined
        ? Boolean(stored.autoAllowActionCards)
        : DEFAULT_SETTINGS.autoAllowActionCards,
    port: Number.isInteger(stored.port) && stored.port > 0 ? stored.port : DEFAULT_SETTINGS.port,
    token: typeof stored.token === "string" ? stored.token.trim() : "",
    authUser: typeof stored.authUser === "string" ? stored.authUser.trim() : "",
    authUserPool: normalizeAuthUserPool(stored.authUserPool),
    primarySlot: /^\d+$/.test(rawPrimary) ? rawPrimary : "",
  };
}

async function recordRpcActivity(ts = Date.now()) {
  lastRpcActivityMs = ts;
  if (chrome.storage?.local?.set) {
    await chrome.storage.local.set({ lastRpcActivityMs: ts }).catch(() => {});
  }
}

async function readPersistedTabState() {
  const sessionData = await chrome.storage?.session?.get?.(["managedTabId"]).catch(() => ({}));
  const localData = await chrome.storage?.local
    ?.get?.(["managedTabId", "managedTabIds", "lastRpcActivityMs"])
    .catch(() => ({}));
  const tabId = Number.isInteger(activeManagedTabId)
    ? activeManagedTabId
    : Number.isInteger(sessionData?.managedTabId)
      ? sessionData.managedTabId
      : Number.isInteger(localData?.managedTabId)
        ? localData.managedTabId
        : null;
  const knownIds = Array.isArray(localData?.managedTabIds)
    ? localData.managedTabIds.filter((id) => Number.isInteger(id))
    : [];
  const activityMs =
    lastRpcActivityMs > 0
      ? lastRpcActivityMs
      : Number.isFinite(localData?.lastRpcActivityMs) && localData.lastRpcActivityMs > 0
        ? localData.lastRpcActivityMs
        : 0;
  if (activityMs > 0 && lastRpcActivityMs === 0) {
    lastRpcActivityMs = activityMs;
  }
  return { tabId, knownIds, activityMs };
}

async function persistSlotManagedTabs() {
  const obj = Object.fromEntries(slotManagedTabs.entries());
  if (chrome.storage?.session?.set) {
    await chrome.storage.session.set({ slotManagedTabs: obj }).catch(() => {});
  }
  if (chrome.storage?.local?.set) {
    await chrome.storage.local.set({ slotManagedTabs: obj }).catch(() => {});
  }
}

async function hydrateSlotManagedTabs() {
  const sessionData = await chrome.storage?.session?.get?.(["slotManagedTabs"]).catch(() => ({}));
  const localData = await chrome.storage?.local?.get?.(["slotManagedTabs"]).catch(() => ({}));
  const raw =
    (sessionData?.slotManagedTabs && typeof sessionData.slotManagedTabs === "object"
      ? sessionData.slotManagedTabs
      : null) ||
    (localData?.slotManagedTabs && typeof localData.slotManagedTabs === "object"
      ? localData.slotManagedTabs
      : null);
  if (!raw) return;
  const now = Date.now();
  for (const [k, v] of Object.entries(raw)) {
    if (k && k !== "default" && Number.isInteger(v) && !slotManagedTabs.has(k)) {
      slotManagedTabs.set(k, v);
      if (!slotLastActivityMs.has(k)) slotLastActivityMs.set(k, now);
    }
  }
}

async function setManagedTabId(tabId, tabSlot = "default") {
  const slot = normalizeTabSlot(tabSlot);
  if (slot !== "default") {
    const prevId = slotManagedTabs.get(slot);
    if (Number.isInteger(prevId) && prevId !== tabId) {
      managedScriptsByTabId.delete(prevId);
    }
    if (Number.isInteger(tabId)) {
      slotManagedTabs.set(slot, tabId);
      slotLastActivityMs.set(slot, Date.now());
      if (chrome.storage?.local?.set) {
        const localData = await chrome.storage.local.get(["managedTabIds"]).catch(() => ({}));
        const prev = Array.isArray(localData?.managedTabIds)
          ? localData.managedTabIds.filter((id) => Number.isInteger(id))
          : [];
        const nextIds = Array.from(new Set([...prev.slice(-24), tabId]));
        await chrome.storage.local.set({ managedTabIds: nextIds }).catch(() => {});
      }
    } else {
      slotManagedTabs.delete(slot);
      slotAuthUsers.delete(slot);
      slotLastActivityMs.delete(slot);
    }
    await persistSlotManagedTabs();
    return;
  }
  if (tabId !== activeManagedTabId) {
    if (Number.isInteger(activeManagedTabId)) managedScriptsByTabId.delete(activeManagedTabId);
    managedScripts = null;
  }
  activeManagedTabId = tabId;
  if (chrome.storage?.session?.set) {
    await chrome.storage.session.set({ managedTabId: tabId }).catch(() => {});
  }
  if (chrome.storage?.local?.set) {
    const localData = await chrome.storage.local.get(["managedTabIds"]).catch(() => ({}));
    const prev = Array.isArray(localData?.managedTabIds)
      ? localData.managedTabIds.filter((id) => Number.isInteger(id))
      : [];
    const nextIds = Number.isInteger(tabId)
      ? Array.from(new Set([...prev.slice(-24), tabId]))
      : prev;
    await chrome.storage.local.set({ managedTabId: tabId, managedTabIds: nextIds }).catch(() => {});
  }
}

async function updateBadge(state) {
  lastStatusSummary = state;
  if (state === "connected") {
    await chrome.action.setBadgeText({ text: "ON" });
    await chrome.action.setBadgeBackgroundColor({ color: "#16a34a" });
  } else if (state === "gate_warning" || state === "auth_failed") {
    await chrome.action.setBadgeText({ text: "!" });
    await chrome.action.setBadgeBackgroundColor({ color: "#dc2626" });
  } else if (state === "login_warning") {
    await chrome.action.setBadgeText({ text: "!" });
    await chrome.action.setBadgeBackgroundColor({ color: "#d97706" });
  } else {
    await chrome.action.setBadgeText({ text: "OFF" });
    await chrome.action.setBadgeBackgroundColor({ color: "#64748b" });
  }
}

// --- WebCrypto HMAC-SHA256 helpers ---

function toHex(buffer) {
  return Array.from(new Uint8Array(buffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function randomNonceHex(bytes = 24) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return toHex(arr);
}

async function hmacSha256Hex(secret, payload) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(payload));
  return toHex(sig);
}

function timingSafeHexEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

// --- Isolated Managed Tab ---

function urlMatchesAuthUser(rawUrl, authUser) {
  if (!authUser) return true;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.hostname !== "gemini.google.com") return true;
    return parsed.pathname === `/u/${authUser}/app` || parsed.pathname.startsWith(`/u/${authUser}/`);
  } catch {
    return false;
  }
}

function withTabLifecycle(operation, tabSlot = "default") {
  const slot = normalizeTabSlot(tabSlot);
  if (slot === "default") {
    const next = tabLifecycleTail.then(operation);
    tabLifecycleTail = next.catch(() => {});
    return next;
  }
  const prev = slotLifecycleTails.get(slot) || Promise.resolve();
  const next = prev.then(operation);
  slotLifecycleTails.set(
    slot,
    next.catch(() => {}).finally(() => {
      if (slotLifecycleTails.get(slot) === tracked) slotLifecycleTails.delete(slot);
    }),
  );
  const tracked = slotLifecycleTails.get(slot);
  return next;
}

async function findExistingManagedTab(tabSlot = "default") {
  const slot = normalizeTabSlot(tabSlot);
  let candidateId;
  if (slot !== "default") {
    if (!slotManagedTabs.has(slot)) {
      await hydrateSlotManagedTabs();
    }
    candidateId = slotManagedTabs.get(slot) ?? null;
  } else {
    const state = await readPersistedTabState();
    candidateId = state.tabId;
  }
  if (!Number.isInteger(candidateId)) return null;

  const tab = await chrome.tabs.get(candidateId).catch(() => null);
  if (!tab) {
    await setManagedTabId(null, slot);
    return null;
  }
  const win = await chrome.windows?.get?.(tab.windowId).catch(() => null);
  if (win?.type === "popup") {
    await chrome.tabs.remove(tab.id).catch(() => {});
    await setManagedTabId(null, slot);
    return null;
  }
  if (slot === "default") {
    activeManagedTabId = tab.id;
  } else {
    slotManagedTabs.set(slot, tab.id);
  }
  return tab;
}

async function sweepOrphanManagedTabs(keepTabId = activeManagedTabId) {
  const { knownIds } = await readPersistedTabState();
  const keepSet = getAllOwnedManagedTabIds();
  if (Number.isInteger(keepTabId)) keepSet.add(keepTabId);
  const survivingIds = [];

  for (const id of knownIds) {
    if (keepSet.has(id)) {
      survivingIds.push(id);
      continue;
    }
    const t = await chrome.tabs.get(id).catch(() => null);
    if (!t) continue;
    if (t.active) {
      survivingIds.push(id);
      continue;
    }
    await chrome.tabs.remove(id).catch(() => {});
  }

  if (typeof chrome.tabs?.query === "function") {
    const geminiTabs = await chrome.tabs.query({ url: "https://gemini.google.com/*" }).catch(() => []);
    for (const t of geminiTabs) {
      if (!t || !Number.isInteger(t.id) || keepSet.has(t.id) || t.active) continue;
      const rawUrl = `${t.pendingUrl || ""} ${t.url || ""}`;
      if (rawUrl.includes("#__gemini_mcp")) {
        await chrome.tabs.remove(t.id).catch(() => {});
        continue;
      }
      if (!t.discarded && t.status === "complete" && typeof chrome.scripting?.executeScript === "function") {
        const owned = await withBoundedTimeout(
          chrome.scripting.executeScript({
            target: { tabId: t.id },
            world: "MAIN",
            func: () => window.name === "__gemini_mcp_isolated_tab__",
          }),
          2500,
          "checkOrphanTab",
        )
          .then((res) => Boolean(res?.[0]?.result))
          .catch(() => false);
        if (owned) {
          await chrome.tabs.remove(t.id).catch(() => {});
        }
      }
    }
  }

  if (chrome.storage?.local?.set) {
    await chrome.storage.local
      .set({
        managedTabIds: Array.from(new Set([...survivingIds, ...keepSet])),
      })
      .catch(() => {});
  }
}

async function removeInactiveSlotTab(slot) {
  const existing = await findExistingManagedTab(slot);
  let closed = false;
  if (existing && !existing.active) {
    await chrome.tabs.remove(existing.id).catch(() => {});
    await setManagedTabId(null, slot);
    closed = true;
  }
  return { existing, closed };
}

function closeManagedTab(tabSlot, allSlots = false) {
  if (allSlots) {
    return withTabLifecycle(async () => {
      await hydrateSlotManagedTabs();
      let closedCount = 0;
      for (const slot of Array.from(slotManagedTabs.keys())) {
        if ((await removeInactiveSlotTab(slot)).closed) closedCount += 1;
      }
      const { existing, closed } = await removeInactiveSlotTab("default");
      if (closed) closedCount += 1;
      await sweepOrphanManagedTabs(existing?.active ? existing.id : null);
      return { closed: closedCount > 0, closedCount, allSlots: true };
    });
  }
  const slot = normalizeTabSlot(tabSlot);
  return withTabLifecycle(async () => {
    const { existing, closed } = await removeInactiveSlotTab(slot);
    await sweepOrphanManagedTabs(existing?.active ? existing.id : null);
    return { closed, tabSlot: slot };
  }, slot);
}

function withBoundedTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`FRONTEND_UNRESPONSIVE: ${label} timed out after ${ms}ms`)),
      ms,
    );
    if (timer && typeof timer.unref === "function") timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function isErrorPageUrl(rawUrl) {
  return typeof rawUrl === "string" && (rawUrl.startsWith("chrome-error://") || rawUrl === "about:blank");
}

async function waitForTabLoaded(tabId, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const tab = await chrome.tabs.get(tabId);
    if (tab.status === "complete" || isErrorPageUrl(tab.url) || isErrorPageUrl(tab.pendingUrl)) {
      return tab;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return chrome.tabs.get(tabId);
}

async function navigateManagedTab(tab, targetUrl) {
  managedScriptsByTabId.delete(tab.id);
  if (tab.id === activeManagedTabId) managedScripts = null;
  let listener;
  let timer;
  const canListen = typeof chrome.tabs?.onUpdated?.addListener === "function";
  const loaded = canListen
    ? new Promise((resolve) => {
        listener = (tabId, change) => {
          if (tabId === tab.id && change.status === "complete") resolve();
        };
        chrome.tabs.onUpdated.addListener(listener);
        // Resolve after 6s even if a background beacon keeps tab.status="loading";
        // content verification checks the live DOM before proceeding.
        timer = setTimeout(resolve, 6000);
      })
    : Promise.resolve();
  try {
    const nextUrl = isGeminiOrigin(tab.url || "") ? targetUrl : withManagedBootstrapHash(targetUrl);
    const navigation = tab.url === targetUrl
      ? chrome.tabs.reload(tab.id)
      : chrome.tabs.update(tab.id, { url: nextUrl });
    await Promise.all([navigation, loaded]);
    if (!canListen) {
      return await waitForTabLoaded(tab.id);
    }
    return await chrome.tabs.get(tab.id);
  } finally {
    if (timer) clearTimeout(timer);
    if (listener && typeof chrome.tabs?.onUpdated?.removeListener === "function") {
      chrome.tabs.onUpdated.removeListener(listener);
    }
  }
}

async function ensureManagedTabLocked(options = {}) {
  const { navigateIfNeeded = true, bringToFront = false, authUser, forceReload = false, tabSlot } = options;
  const slot = normalizeTabSlot(tabSlot);
  const settings = await getSettings();
  const slotAuth = slot === "default" ? sessionAuthUser : slotAuthUsers.get(slot);
  const effectiveAuthUser = authUser ?? slotAuth ?? settings.authUser;
  const appUrl = buildAppBaseUrl(effectiveAuthUser);

  let tab = await findExistingManagedTab(slot);

  if (!tab) {
    // STRICT ZERO-POPUP RULE: NEVER call chrome.windows.create!
    // Only open a silent inactive background tab (active: false) inside an already-open normal browser window.
    let targetWindowId;
    if (typeof chrome.windows?.getAll === "function") {
      const normalWins = await chrome.windows.getAll({ windowTypes: ["normal"] });
      if (!normalWins || normalWins.length === 0) {
        throw new Error(
          "No open Chrome window found. Gemini MCP refuses to spawn new windows/popups; open Chrome normally when you want to use it.",
        );
      }
      const focusedWin =
        normalWins.find((w) => w.focused) ||
        normalWins.find((w) => w.state !== "minimized") ||
        normalWins[0];
      targetWindowId = focusedWin?.id;
    }
    const createOpts = {
      url: withManagedBootstrapHash(appUrl),
      active: Boolean(bringToFront),
      ...(Number.isInteger(targetWindowId) ? { windowId: targetWindowId } : {}),
    };
    tab = await chrome.tabs.create(createOpts);
    await setManagedTabId(tab.id, slot);
    tab = await waitForTabLoaded(tab.id);
  } else {
    const currentUrl = tab.pendingUrl || tab.url || "";
    const offOriginGate = classifyOffOriginUrl(currentUrl);
    const needsAuthSlotSwitch =
      Boolean(effectiveAuthUser) &&
      isGeminiOrigin(currentUrl) &&
      !urlMatchesAuthUser(currentUrl, effectiveAuthUser);

    if (forceReload) {
      tab = await navigateManagedTab(tab, withManagedBootstrapHash(appUrl));
    } else if (navigateIfNeeded && !offOriginGate && (!isGeminiOrigin(currentUrl) || needsAuthSlotSwitch)) {
      tab = await navigateManagedTab(tab, appUrl);
    } else if (tab.discarded) {
      tab = await navigateManagedTab(tab, withManagedBootstrapHash(tab.url || appUrl));
    }
    if (bringToFront) {
      await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
    }
  }

  const finalUrl = tab.pendingUrl || tab.url || "";
  if (
    effectiveAuthUser &&
    isGeminiOrigin(finalUrl) &&
    !classifyOffOriginUrl(finalUrl) &&
    !urlMatchesAuthUser(finalUrl, effectiveAuthUser)
  ) {
    throw new Error(
      `Failed to confirm Google account slot "/u/${effectiveAuthUser}/" (active URL: "${finalUrl}").`,
    );
  }

  if (!tab.discarded && !isErrorPageUrl(finalUrl) && tab.status === "complete" && isGeminiOrigin(finalUrl) && !classifyOffOriginUrl(finalUrl)) {
    await ensureManagedScripts(tab);
  }
  if (slot !== "default" && (authUser ?? slotAuth) !== undefined) {
    slotAuthUsers.set(slot, authUser ?? slotAuth);
  }
  void sweepOrphanManagedTabs(tab.id).catch(() => {});
  return tab;
}

function ensureManagedTab(options = {}) {
  return withTabLifecycle(() => ensureManagedTabLocked(options), options?.tabSlot);
}

function resetManagedTab(tabSlot, authUser) {
  const slot = normalizeTabSlot(tabSlot);
  return withTabLifecycle(async () => {
    const slotAuth = slotAuthUsers.get(slot);
    const existing = await findExistingManagedTab(slot);
    if (existing) await chrome.tabs.remove(existing.id).catch(() => {});
    await setManagedTabId(null, slot);
    lastRpcActivityMs = Date.now();
    return ensureManagedTabLocked({ navigateIfNeeded: true, bringToFront: false, tabSlot: slot, authUser: authUser ?? slotAuth });
  }, slot);
}

async function ensureManagedScripts(tab) {
  if (!isOwnedManagedTabId(tab.id)) throw new Error("Managed tab changed before script injection.");
  const currentUrl = tab.pendingUrl || tab.url || "";
  const existing = managedScriptsByTabId.get(tab.id);
  if (existing?.tabId === tab.id && existing.url === currentUrl) return existing.ready;

  const injection = { tabId: tab.id, url: currentUrl, ready: null };
  managedScriptsByTabId.set(tab.id, injection);
  if (tab.id === activeManagedTabId) managedScripts = injection;
  injection.ready = (async () => {
    const target = { tabId: tab.id };
    const [main] = await withBoundedTimeout(
      chrome.scripting.executeScript({ target, files: ["page-awake.js"], world: "MAIN" }),
      7000,
      "executeScript(page-awake.js)",
    );
    if (managedScriptsByTabId.get(tab.id) !== injection || !isOwnedManagedTabId(tab.id)) {
      throw new Error("Managed document changed before script injection.");
    }
    // Pin the isolated script to the same document as the MAIN hook.
    const contentTarget = main?.documentId
      ? { tabId: tab.id, documentIds: [main.documentId] }
      : target;
    await withBoundedTimeout(
      chrome.scripting.executeScript({ target: contentTarget, files: ["content.js"] }),
      7000,
      "executeScript(content.js)",
    );
    return main?.documentId;
  })().catch((err) => {
    if (managedScriptsByTabId.get(tab.id) === injection) managedScriptsByTabId.delete(tab.id);
    if (managedScripts === injection) managedScripts = null;
    throw err;
  });
  return injection.ready;
}

async function sendToContentScript(tab, payload, retry = true) {
  const currentUrl = tab.pendingUrl || tab.url || "";
  if (isErrorPageUrl(currentUrl)) {
    return {
      __offOriginGate: {
        status: "error",
        url: currentUrl,
        conversationId: null,
        title: null,
        currentModel: null,
        actionRequired:
          "Gemini web frontend failed to load in Chrome (network/proxy error page). Check connectivity and retry.",
      },
    };
  }
  const offOriginGate = classifyOffOriginUrl(currentUrl);
  if (offOriginGate) {
    await updateBadge(
      offOriginGate.status === "needs_human_verification" ? "gate_warning" : "login_warning",
    );
    return { __offOriginGate: offOriginGate };
  }

  if (!isGeminiOrigin(currentUrl)) {
    throw new Error(`Managed tab is not on gemini.google.com (current URL: ${currentUrl})`);
  }

  const enrichedPayload = { ...payload, __claimManagedTab: true };
  const isFastInspect =
    payload?.action === "inspect_session" ||
    payload?.action === "poll_turn_state" ||
    payload?.action === "check_managed_ownership";
  const msgTimeoutMs = isFastInspect ? 6000 : 35000;
  let injection;
  let response;
  try {
    const pending = ensureManagedScripts(tab);
    injection = managedScriptsByTabId.get(tab.id);
    const documentId = await pending;
    if (!isOwnedManagedTabId(tab.id)) throw new Error("Managed tab changed before RPC.");
    const sendPromise = documentId
      ? chrome.tabs.sendMessage(tab.id, enrichedPayload, { documentId })
      : chrome.tabs.sendMessage(tab.id, enrichedPayload);
    response = await withBoundedTimeout(sendPromise, msgTimeoutMs, `tabs.sendMessage(${payload?.action || "rpc"})`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!retry || !/Receiving end does not exist|Could not establish connection|No document with id/i.test(msg)) throw err;
    if (managedScriptsByTabId.get(tab.id) === injection) managedScriptsByTabId.delete(tab.id);
    if (managedScripts === injection) managedScripts = null;
    const refreshed = await chrome.tabs.get(tab.id);
    return sendToContentScript(refreshed, payload, false);
  }
  if (response && typeof response === "object" && typeof response.__error === "string") {
    throw new Error(response.__error);
  }
  return response;
}

// --- RPC Command Dispatcher ---


function noManagedSession() {
  return {
    status: "disconnected",
    url: "",
    conversationId: null,
    title: null,
    currentModel: null,
    connectionMode: "extension",
    actionRequired: "No isolated Gemini tab is available. Call gemini_status with ensureOpen=true.",
  };
}

async function inspectManagedTab(withProbe, tabSlot) {
  const slot = normalizeTabSlot(tabSlot);
  const tab = await withTabLifecycle(async () => {
    const existing = await findExistingManagedTab(slot);
    if (withProbe && existing?.discarded) {
      await chrome.tabs.reload(existing.id);
      return waitForTabLoaded(existing.id);
    }
    return existing;
  }, slot);
  if (!tab || tab.discarded) {
    const session = noManagedSession();
    return withProbe ? { session } : session;
  }
  let res;
  try {
    res = await sendToContentScript(tab, { action: withProbe ? "poll_turn_state" : "inspect_session" });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const session = {
      status: "error",
      url: tab.url || "",
      conversationId: null,
      title: null,
      currentModel: null,
      connectionMode: "extension",
      isolatedTabId: tab.id,
      actionRequired: "Gemini frontend tab failed to load or stopped responding.",
      errorDetail: detail,
    };
    return withProbe ? { session } : session;
  }
  const snapshot = res.__offOriginGate ?? (withProbe ? res.session : res);
  const session = { ...snapshot, connectionMode: "extension", isolatedTabId: tab.id };
  const badge = session.status === "needs_human_verification" ? "gate_warning"
    : session.status === "needs_login" ? "login_warning"
    : socketAuthenticated ? "connected" : null;
  if (badge && badge !== lastStatusSummary) await updateBadge(badge);
  return withProbe ? { session, ...(res.probe ? { probe: res.probe } : {}) } : session;
}

function isManagedTabIdle(activityMs = lastRpcActivityMs) {
  if (inFlightRpcCount > 0) return false;
  if (!activityMs || activityMs <= 0) return true;
  return Date.now() - activityMs >= IDLE_CLOSE_MS;
}

async function isTabSessionSafeToRecycle(tab) {
  if (tab.discarded) return true;
  if (tab.status && tab.status !== "complete") return false;
  const session = await sendToContentScript(tab, { action: "inspect_session" }).catch(() => null);
  // Never kill a live background tab when inspect_session fails/times out on slow network
  if (!session || session.__offOriginGate) return false;
  return session.status === "ready" || session.status === "error";
}

async function recycleIdleSlotTabs() {
  const now = Date.now();
  for (const [slot, tabId] of Array.from(slotManagedTabs.entries())) {
    const lastMs = slotLastActivityMs.get(slot) || 0;
    if (lastMs > 0 && now - lastMs < IDLE_CLOSE_MS) continue;
    await withTabLifecycle(async () => {
      if (slotManagedTabs.get(slot) !== tabId) return;
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab) {
        await setManagedTabId(null, slot);
        return;
      }
      if (tab.active || !isGeminiOrigin(tab.url || "")) return;
      if (!(await isTabSessionSafeToRecycle(tab))) return;
      const curMs = slotLastActivityMs.get(slot) || 0;
      if (curMs > 0 && Date.now() - curMs < IDLE_CLOSE_MS) return;
      await chrome.tabs.remove(tab.id).catch(() => {});
      await setManagedTabId(null, slot);
    }, slot).catch(() => {});
  }
}

function recycleIdleManagedTab() {
  if (inFlightRpcCount > 0) return Promise.resolve();
  const slotRecycleTask = recycleIdleSlotTabs().catch(() => {});
  const defaultRecycleTask = withTabLifecycle(async () => {
    const { activityMs } = await readPersistedTabState();
    if (!isManagedTabIdle(activityMs)) return;
    const tab = await findExistingManagedTab();
    if (!tab) {
      await sweepOrphanManagedTabs(null);
      return;
    }
    if (tab.active || !isGeminiOrigin(tab.url || "")) {
      await sweepOrphanManagedTabs(tab.id);
      return;
    }
    if (!(await isTabSessionSafeToRecycle(tab))) return;
    const current = await chrome.tabs.get(tab.id).catch(() => null);
    if (
      !current ||
      current.active ||
      current.url !== tab.url ||
      current.pendingUrl ||
      current.status === "loading" ||
      !isManagedTabIdle(lastRpcActivityMs || activityMs)
    ) {
      return;
    }
    await chrome.tabs.remove(tab.id).catch(() => {});
    await setManagedTabId(null);
    await sweepOrphanManagedTabs(null);
  });
  return Promise.all([slotRecycleTask, defaultRecycleTask]).then(() => {});
}

async function readUsageMonitorStore({ throwOnError = false } = {}) {
  try {
    const data = await chrome.storage?.local?.get?.([USAGE_MONITOR_STORAGE_KEY]);
    const raw = data?.[USAGE_MONITOR_STORAGE_KEY];
    if (raw && typeof raw === "object" && raw.bySlot && typeof raw.bySlot === "object") {
      const cleanedBySlot = {};
      for (const [slot, entry] of Object.entries(raw.bySlot)) {
        const tier = entry?.latest?.subscriptionTier;
        if (tier && isFreeUsageTier(tier)) continue;
        cleanedBySlot[slot] = entry;
      }
      const preferredPaidSlot =
        typeof raw.preferredPaidSlot === "string" && /^\d+$/.test(raw.preferredPaidSlot)
          ? raw.preferredPaidSlot
          : null;
      return {
        version: 1,
        scanIntervalMinutes: USAGE_SCAN_INTERVAL_MINUTES,
        preferredPaidSlot:
          preferredPaidSlot &&
          !(raw.bySlot[preferredPaidSlot]?.latest?.subscriptionTier &&
            isFreeUsageTier(raw.bySlot[preferredPaidSlot].latest.subscriptionTier))
            ? preferredPaidSlot
            : null,
        lastDiscoveryError: typeof raw.lastDiscoveryError === "string" ? raw.lastDiscoveryError : null,
        lastDiscoveryAttemptAt: Number.isFinite(raw.lastDiscoveryAttemptAt) ? raw.lastDiscoveryAttemptAt : 0,
        bySlot: cleanedBySlot,
      };
    }
  } catch (err) {
    if (throwOnError) throw err;
  }
  return {
    version: 1,
    scanIntervalMinutes: USAGE_SCAN_INTERVAL_MINUTES,
    preferredPaidSlot: null,
    lastDiscoveryError: null,
    lastDiscoveryAttemptAt: 0,
    bySlot: {},
  };
}

async function readKnownTiersBySlot(store) {
  const tiers = {};
  for (const area of [chrome.storage?.local, chrome.storage?.session]) {
    if (!area?.get) continue;
    const data = await area.get(["subscriptionTierBySlot"]).catch(() => ({}));
    const map = data?.subscriptionTierBySlot;
    if (map && typeof map === "object") {
      for (const [slot, tier] of Object.entries(map)) {
        if (/^\d+$/.test(slot) && typeof tier === "string" && tier.trim()) {
          tiers[slot] = tier.trim();
        }
      }
    }
  }
  for (const [slot, entry] of Object.entries(store?.bySlot || {})) {
    const tier = entry?.latest?.subscriptionTier;
    if (/^\d+$/.test(slot) && typeof tier === "string" && tier.trim()) {
      tiers[slot] = tier.trim();
    }
  }
  return tiers;
}

async function resolvePreferredPaidUsageSlot(explicitAuthUser) {
  if (explicitAuthUser !== undefined && explicitAuthUser !== null && String(explicitAuthUser).trim() !== "") {
    const clean = String(explicitAuthUser).trim();
    const slot = /^\d+$/.test(clean) ? clean : "0";
    return { slot, rank: -1, knownPaid: false, explicit: true, paidSlots: [] };
  }
  const settings = await getSettings();
  const store = await readUsageMonitorStore();
  const tiers = await readKnownTiersBySlot(store);
  const configuredSlot = /^\d+$/.test(settings.authUser) ? settings.authUser : null;

  const paidEntries = Object.entries(tiers)
    .map(([slot, tier]) => ({ slot, tier, rank: classifyUsageTierRank(tier) }))
    .filter((item) => item.rank >= 1)
    .sort((a, b) => {
      if (b.rank !== a.rank) return b.rank - a.rank;
      if (store.preferredPaidSlot) {
        if (a.slot === store.preferredPaidSlot) return -1;
        if (b.slot === store.preferredPaidSlot) return 1;
      }
      if (configuredSlot) {
        if (a.slot === configuredSlot) return -1;
        if (b.slot === configuredSlot) return 1;
      }
      return Number(a.slot) - Number(b.slot);
    });

  if (paidEntries.length > 0) {
    return {
      slot: paidEntries[0].slot,
      rank: paidEntries[0].rank,
      knownPaid: true,
      explicit: false,
      paidSlots: paidEntries.map((e) => ({ authSlot: e.slot, tier: e.tier })),
    };
  }

  if (store.preferredPaidSlot && store.bySlot[store.preferredPaidSlot]) {
    return {
      slot: store.preferredPaidSlot,
      rank: classifyUsageTierRank(store.bySlot[store.preferredPaidSlot]?.latest?.subscriptionTier),
      knownPaid: true,
      explicit: false,
      paidSlots: [],
    };
  }

  const fallbackSlot = configuredSlot ?? "0";
  const fallbackRank = classifyUsageTierRank(tiers[fallbackSlot]);
  return {
    slot: fallbackSlot,
    rank: fallbackRank,
    knownPaid: false,
    explicit: false,
    paidSlots: [],
  };
}

function buildUsageHistorySample(snapshot, scannedAt, reason) {
  const enriched = enrichUsageSnapshotWithPace(snapshot, scannedAt);
  return {
    scannedAt,
    reason: String(reason || "live"),
    subscriptionTier: enriched.subscriptionTier ?? null,
    windows: (enriched.windows || []).map((w) => ({
      poolType: w.poolType,
      name: w.name,
      percentUsed: w.percentUsed,
      percentUsedExact: w.percentUsedExact ?? w.percentUsed,
      expectedPercent: w.pace?.expectedPercent ?? null,
      deltaPercent: w.pace?.deltaPercent ?? null,
      status: w.pace?.status ?? "unknown",
      ...(w.resetsAt ? { resetsAt: w.resetsAt } : {}),
      spanSeconds: w.spanSeconds,
    })),
  };
}

function historySampleChanged(prevSample, nextSample) {
  if (!prevSample || !Array.isArray(prevSample.windows)) return true;
  if (prevSample.windows.length !== nextSample.windows.length) return true;
  for (let i = 0; i < nextSample.windows.length; i++) {
    const a = prevSample.windows[i];
    const b = nextSample.windows[i];
    if (!a || !b) return true;
    if (
      a.poolType !== b.poolType ||
      a.percentUsedExact !== b.percentUsedExact ||
      a.resetsAt !== b.resetsAt
    ) {
      return true;
    }
  }
  return false;
}

function buildUsageAccountFingerprints(snapshot) {
  if (!snapshot || !snapshot.ok) return [];
  const keys = [];
  if (typeof snapshot.accountIdentity === "string" && snapshot.accountIdentity.trim()) {
    keys.push(`id:${snapshot.accountIdentity.trim()}`);
  }
  const wins = Array.isArray(snapshot.windows) ? snapshot.windows : [];
  const resetParts = wins
    .filter((w) => w && typeof w.resetsAt === "string" && w.resetsAt.trim().length > 0)
    .map((w) => `${w.poolType || w.name || ""}:${w.resetsAt.trim()}`)
    .sort();
  if (resetParts.length > 0) {
    keys.push(`fp:${String(snapshot.subscriptionTier || "")}|${resetParts.join("|")}`);
  }
  return keys;
}

function deduplicateUsageStoreEntries(store) {
  if (!store || !store.bySlot || typeof store.bySlot !== "object") return false;
  const slots = Object.keys(store.bySlot).sort((a, b) => Number(a) - Number(b));
  const seen = new Set();
  let changed = false;
  for (const slot of slots) {
    const latest = store.bySlot[slot]?.latest;
    const fps = buildUsageAccountFingerprints(latest);
    if (fps.length === 0) continue;
    if (fps.some((k) => seen.has(k))) {
      delete store.bySlot[slot];
      if (store.preferredPaidSlot === slot) {
        store.preferredPaidSlot = null;
      }
      changed = true;
    } else {
      for (const k of fps) seen.add(k);
    }
  }
  return changed;
}

function purgeUsageSlots(slots) {
  const list = Array.isArray(slots) ? slots.map((s) => String(s)) : [];
  if (list.length === 0) return Promise.resolve();
  usageStoreWriteTail = usageStoreWriteTail
    .catch(() => {})
    .then(async () => {
      const store = await readUsageMonitorStore({ throwOnError: true });
      const removedSet = new Set(list);
      let changed = false;
      for (const slot of list) {
        if (slot in store.bySlot) {
          delete store.bySlot[slot];
          changed = true;
        }
        if (store.preferredPaidSlot === slot) {
          store.preferredPaidSlot = null;
          changed = true;
        }
      }
      const beforeDedup = Object.keys(store.bySlot);
      if (deduplicateUsageStoreEntries(store)) {
        changed = true;
        for (const s of beforeDedup) {
          if (!(s in store.bySlot)) removedSet.add(s);
        }
      }
      if (changed && chrome.storage?.local?.set) {
        await chrome.storage.local.set({ [USAGE_MONITOR_STORAGE_KEY]: store }).catch(() => {});
      }
      for (const area of [chrome.storage?.session, chrome.storage?.local]) {
        if (!area?.get || !area?.set) continue;
        const prev = await area.get(["subscriptionTierBySlot", "primarySlot"]).catch(() => ({}));
        const map = prev?.subscriptionTierBySlot;
        const patch = {};
        if (map && typeof map === "object") {
          let tierChanged = false;
          const nextMap = { ...map };
          for (const slot of removedSet) {
            if (slot in nextMap) {
              delete nextMap[slot];
              tierChanged = true;
            }
          }
          if (tierChanged) patch.subscriptionTierBySlot = nextMap;
        }
        if (area === chrome.storage?.local && typeof prev?.primarySlot === "string" && removedSet.has(prev.primarySlot.trim())) {
          patch.primarySlot = "";
          if (socket && socketAuthenticated && socket.readyState === WebSocket.OPEN) {
            safeWsSend(socket, { type: "account_prefs", primarySlot: null });
          }
        }
        if (Object.keys(patch).length > 0) {
          await area.set(patch).catch(() => {});
        }
      }
    });
  return usageStoreWriteTail;
}

function persistUsageScanOutcome(slotKey, snapshot, opts = {}) {
  const key = String(slotKey ?? "0");
  const scannedAt = Number.isFinite(opts.scannedAt) ? opts.scannedAt : snapshot?.fetchedAt || Date.now();
  const reason = opts.reason || "live";
  const recordFailure = Boolean(opts.recordFailure);

  usageStoreWriteTail = usageStoreWriteTail
    .catch(() => {})
    .then(async () => {
      if (!chrome.storage?.local?.set) return;
      const store = await readUsageMonitorStore({ throwOnError: true });
      const prev = store.bySlot[key] && typeof store.bySlot[key] === "object" ? store.bySlot[key] : {};
      const prevHistory = Array.isArray(prev.history) ? prev.history.slice(-USAGE_HISTORY_MAX_ENTRIES) : [];

      if (snapshot?.ok) {
        if (isFreeUsageTier(snapshot.subscriptionTier)) {
          // Never store or monitor Free (TIER0) accounts; clean out any stale Free entry
          delete store.bySlot[key];
          if (store.preferredPaidSlot === key) {
            store.preferredPaidSlot = null;
          }
          await chrome.storage.local.set({ [USAGE_MONITOR_STORAGE_KEY]: store }).catch(() => {});
          return;
        }
        const sample = buildUsageHistorySample(snapshot, scannedAt, reason);
        const nextHistory = [...prevHistory];
        const last = nextHistory[nextHistory.length - 1];
        const gapMs = last ? scannedAt - (Number(last.scannedAt) || 0) : Infinity;
        if (!last || reason === "alarm" || gapMs >= USAGE_HISTORY_MIN_GAP_MS) {
          nextHistory.push(sample);
        } else if (historySampleChanged(last, sample) || reason === "manual") {
          nextHistory[nextHistory.length - 1] = sample;
        }
        while (nextHistory.length > USAGE_HISTORY_MAX_ENTRIES) {
          nextHistory.shift();
        }
        store.bySlot[key] = {
          authSlot: key,
          lastScanAt: scannedAt,
          lastSuccessAt: scannedAt,
          lastError: null,
          latest: {
            ok: true,
            subscriptionTier: snapshot.subscriptionTier ?? null,
            windows: (snapshot.windows || []).map((w) => ({
              name: w.name,
              poolType: w.poolType,
              percentUsed: w.percentUsed,
              percentUsedExact: w.percentUsedExact ?? w.percentUsed,
              ...(w.resetsAt ? { resetsAt: w.resetsAt } : {}),
              spanSeconds: w.spanSeconds,
            })),
            ...(snapshot.overageCreditsRemaining !== undefined
              ? { overageCreditsRemaining: snapshot.overageCreditsRemaining }
              : {}),
            ...(typeof snapshot.useOverageAiCredits === "boolean"
              ? { useOverageAiCredits: snapshot.useOverageAiCredits }
              : {}),
            ...(typeof snapshot.accountIdentity === "string" && snapshot.accountIdentity.trim()
              ? { accountIdentity: snapshot.accountIdentity.trim() }
              : {}),
            fetchedAt: snapshot.fetchedAt || scannedAt,
          },
          history: nextHistory,
        };
        if (isPaidUsageTier(snapshot.subscriptionTier)) {
          const curPrefRank = store.preferredPaidSlot
            ? classifyUsageTierRank(store.bySlot[store.preferredPaidSlot]?.latest?.subscriptionTier)
            : -1;
          if (!store.preferredPaidSlot || classifyUsageTierRank(snapshot.subscriptionTier) >= curPrefRank) {
            store.preferredPaidSlot = key;
          }
          store.lastDiscoveryError = null;
          store.lastDiscoveryAttemptAt = 0;
        }
      } else if (recordFailure) {
        if (opts.discoveryError) {
          store.lastDiscoveryError = snapshot?.error || "NO_PAID_ACCOUNT";
          store.lastDiscoveryAttemptAt = scannedAt;
        } else {
          store.bySlot[key] = {
            authSlot: key,
            lastScanAt: scannedAt,
            lastSuccessAt: prev.lastSuccessAt ?? null,
            lastError: snapshot?.error || "Unable to fetch usage.",
            latest: prev.latest ?? null,
            history: prevHistory,
          };
        }
      } else {
        return;
      }

      await chrome.storage.local.set({ [USAGE_MONITOR_STORAGE_KEY]: store }).catch(() => {});
    });

  return usageStoreWriteTail;
}

async function getNextUsageScanAt(lastScanAt) {
  try {
    if (typeof chrome.alarms?.get === "function") {
      const alarm = await chrome.alarms.get(USAGE_SCAN_ALARM);
      if (alarm && Number.isFinite(alarm.scheduledTime)) {
        return alarm.scheduledTime;
      }
    }
  } catch {
    // ignore alarms.get errors
  }
  return Number.isFinite(lastScanAt) && lastScanAt > 0 ? lastScanAt + USAGE_SCAN_INTERVAL_MS : null;
}

async function buildUsageMonitorView(slotKey, nowMs = Date.now()) {
  const initialStore = await readUsageMonitorStore();
  const prevSlots = Object.keys(initialStore.bySlot || {});
  if (deduplicateUsageStoreEntries(initialStore)) {
    const removedSlots = prevSlots.filter((s) => !(s in initialStore.bySlot));
    if (removedSlots.length > 0) {
      await purgeUsageSlots(removedSlots);
    }
  }
  const store = await readUsageMonitorStore();
  const settings = await getSettings();
  const resolved = await resolvePreferredPaidUsageSlot();
  const key = slotKey !== undefined && slotKey !== null ? String(slotKey) : resolved.slot;
  const paidSlots = resolved.paidSlots;
  const entry = store.bySlot[key] || null;
  const rawLatest =
    entry?.latest && !isFreeUsageTier(entry.latest.subscriptionTier) ? entry.latest : null;
  const latest = rawLatest ? enrichUsageSnapshotWithPace(rawLatest, nowMs) : null;
  const history = rawLatest && Array.isArray(entry?.history) ? entry.history : [];
  const lastScanAt = Number.isFinite(entry?.lastScanAt) ? entry.lastScanAt : null;
  const lastSuccessAt = rawLatest && Number.isFinite(entry?.lastSuccessAt) ? entry.lastSuccessAt : null;
  const nextScanAt = await getNextUsageScanAt(lastScanAt);
  const anyWindowExpired = Boolean(
    latest?.windows?.some((w) => w.pace?.windowExpired),
  );
  const isStale =
    !lastSuccessAt ||
    nowMs - lastSuccessAt >= USAGE_SCAN_INTERVAL_MS ||
    anyWindowExpired;

  const primarySlot = settings.primarySlot || null;
  const slotsSummary = paidSlots.map((item) => {
    const slot = typeof item === "string" ? item : item.authSlot;
    const slotEntry = store.bySlot[slot];
    const slotLatest = slotEntry?.latest;
    const wins = Array.isArray(slotLatest?.windows) ? slotLatest.windows : [];
    const w5 = wins.find((w) => w.poolType === "GXU_FIVE_HOURLY");
    const w7 = wins.find((w) => w.poolType === "GXU_WEEKLY");
    return {
      authSlot: slot,
      subscriptionTier: slotLatest?.subscriptionTier ?? (typeof item === "object" ? item.tier : null) ?? null,
      fiveHourUsed: typeof w5?.percentUsed === "number" ? w5.percentUsed : null,
      weeklyUsed: typeof w7?.percentUsed === "number" ? w7.percentUsed : null,
      lastSuccessAt: Number.isFinite(slotEntry?.lastSuccessAt) ? slotEntry.lastSuccessAt : null,
      isSelected: slot === key,
      isPrimary: primarySlot !== null && slot === primarySlot,
    };
  });

  return {
    authSlot: key,
    primarySlot,
    routingMode: primarySlot ? "primary" : "quota_proportional",
    paidSlots,
    slotsSummary,
    scanIntervalMinutes: USAGE_SCAN_INTERVAL_MINUTES,
    scanning: inFlightUsageScans.has(key) || inFlightUsageScans.has("__auto__") || inFlightUsageScans.has("__all__"),
    lastScanAt,
    lastSuccessAt,
    nextScanAt,
    lastError: entry?.lastError ?? (!latest ? store.lastDiscoveryError : null) ?? null,
    isStale,
    latest,
    historyCount: history.length,
    historyCapacity: USAGE_HISTORY_MAX_ENTRIES,
    recentHistory: history.slice(-24),
  };
}

async function ensureUsageScanAlarm() {
  try {
    if (typeof chrome.alarms?.get === "function") {
      const existing = await chrome.alarms.get(USAGE_SCAN_ALARM);
      if (existing) {
        usageAlarmRegistered = true;
        return existing;
      }
    } else if (usageAlarmRegistered) {
      return null;
    }
    usageAlarmRegistered = true;
    chrome.alarms?.create?.(USAGE_SCAN_ALARM, {
      delayInMinutes: USAGE_SCAN_INTERVAL_MINUTES,
      periodInMinutes: USAGE_SCAN_INTERVAL_MINUTES,
    });
  } catch {
    // ignore alarm scheduling errors in restricted environments
  }
  return null;
}

async function scanAndStoreUsage(params = {}) {
  const hasExplicitSlot =
    params.authUser !== undefined &&
    params.authUser !== null &&
    String(params.authUser).trim() !== "";
  const scanAll = Boolean(params.scanAll);
  const lockKey = scanAll
    ? "__all__"
    : hasExplicitSlot
      ? String(params.authUser).trim()
      : "__auto__";
  const existing = inFlightUsageScans.get(lockKey);
  if (existing) return existing;

  const reason = params.reason || "alarm";
  const forceRefresh = params.forceRefresh !== false;

  const task = (async () => {
    const saveOutcome = (slot, snap, recordFailure, discoveryError = false) =>
      persistUsageScanOutcome(slot, snap, { scannedAt: Date.now(), reason, recordFailure, ...(discoveryError ? { discoveryError: true } : {}) });

    // 0) Full multi-account discovery & refresh (probes configured pool + slots 0..4 in parallel)
    if (scanAll) {
      const settings = await getSettings();
      const targetSet = new Set([...(settings.authUserPool || []), ...USAGE_AUTO_DISCOVERY_SLOTS]);
      if (settings.authUser && /^\d+$/.test(settings.authUser)) targetSet.add(settings.authUser);
      if (hasExplicitSlot && /^\d+$/.test(String(params.authUser).trim())) {
        targetSet.add(String(params.authUser).trim());
      }
      const targets = Array.from(targetSet).sort((a, b) => Number(a) - Number(b));
      const probed = await Promise.all(
        targets.map(async (slot) => ({
          slot,
          snapshot: await fetchGeminiUsage({ authUser: slot, forceRefresh, _scanReason: reason }).catch((err) => ({
            ok: false,
            windows: [],
            fetchedAt: Date.now(),
            error: err instanceof Error ? err.message : String(err),
          })),
        })),
      );
      const scannedAt = Date.now();
      // Deduplicate phantom fallback clones (Google silently falls back out-of-range /u/N to /u/0!)
      const seenFingerprints = new Set();
      const uniqueProbed = [];
      const duplicateSlots = [];
      for (const item of probed) {
        if (item.snapshot?.ok && isFreeUsageTier(item.snapshot.subscriptionTier)) {
          await persistUsageScanOutcome(item.slot, item.snapshot, { scannedAt, reason, recordFailure: false });
          continue;
        }
        if (item.snapshot?.ok) {
          const fps = buildUsageAccountFingerprints(item.snapshot);
          if (fps.length > 0 && fps.some((k) => seenFingerprints.has(k))) {
            duplicateSlots.push(item.slot);
            continue;
          }
          for (const k of fps) seenFingerprints.add(k);
        }
        uniqueProbed.push(item);
      }
      if (duplicateSlots.length > 0) {
        await purgeUsageSlots(duplicateSlots);
      }
      const paidCandidates = uniqueProbed
        .filter((r) => r.snapshot?.ok && isPaidUsageTier(r.snapshot.subscriptionTier))
        .sort((a, b) => {
          const diff =
            classifyUsageTierRank(b.snapshot.subscriptionTier) -
            classifyUsageTierRank(a.snapshot.subscriptionTier);
          return diff !== 0 ? diff : Number(a.slot) - Number(b.slot);
        });
      if (paidCandidates.length > 0) {
        for (const candidate of paidCandidates.slice().reverse()) {
          await persistUsageScanOutcome(candidate.slot, candidate.snapshot, { scannedAt, reason, recordFailure: false });
        }
        const preferredResult = hasExplicitSlot
          ? paidCandidates.find((c) => c.slot === String(params.authUser).trim()) || paidCandidates[0]
          : paidCandidates[0];
        return { ...preferredResult.snapshot, authSlot: preferredResult.slot };
      }
      const fallbackSlot = hasExplicitSlot ? String(params.authUser).trim() : targets[0] || "0";
      if (probed.some((r) => r.snapshot?.ok && isFreeUsageTier(r.snapshot.subscriptionTier))) {
        const noPaidSnapshot = { ok: false, windows: [], fetchedAt: Date.now(), error: "NO_PAID_ACCOUNT" };
        await saveOutcome(fallbackSlot, noPaidSnapshot, true, true);
        return { ...noPaidSnapshot, authSlot: fallbackSlot };
      }
      const firstResult = probed.find((r) => r.slot === fallbackSlot) || probed[0];
      if (firstResult) {
        await saveOutcome(firstResult.slot, firstResult.snapshot, true);
        return { ...firstResult.snapshot, authSlot: firstResult.slot };
      }
      return { ok: false, windows: [], fetchedAt: Date.now(), error: "No account slots configured.", authSlot: fallbackSlot };
    }

    // 1) Explicit slot requested directly
    if (hasExplicitSlot) {
      const slot = /^\d+$/.test(lockKey) ? lockKey : "0";
      const snapshot = await fetchGeminiUsage({ authUser: slot, forceRefresh, _scanReason: reason });
      await saveOutcome(slot, snapshot, true);
      return { ...snapshot, authSlot: slot };
    }

    // 2) Automatic paid-account (Ultra > Pro) discovery & scanning (never monitor Free TIER0)
    const preferred = await resolvePreferredPaidUsageSlot();
    // Multi-paid fast path: if multiple paid accounts are already known, refresh all of them (zero Free-slot probes!)
    if (preferred.knownPaid && preferred.paidSlots.length > 1) {
      const scannedAt = Date.now();
      const paidSlotIds = preferred.paidSlots
        .map((item) => (typeof item === "string" ? item : item.authSlot))
        .sort((a, b) => Number(a) - Number(b));
      const refreshed = await Promise.all(
        paidSlotIds.map(async (slot) => ({
          slot,
          snapshot: await fetchGeminiUsage({ authUser: slot, forceRefresh, _scanReason: reason }).catch((err) => ({
            ok: false,
            windows: [],
            fetchedAt: Date.now(),
            error: err instanceof Error ? err.message : String(err),
          })),
        })),
      );
      const seenRefreshFp = new Set();
      const dupRefreshSlots = [];
      const uniqueRefreshed = [];
      for (const item of refreshed) {
        if (item.snapshot?.ok) {
          const fps = buildUsageAccountFingerprints(item.snapshot);
          if (fps.length > 0 && fps.some((k) => seenRefreshFp.has(k))) {
            dupRefreshSlots.push(item.slot);
            continue;
          }
          for (const k of fps) seenRefreshFp.add(k);
        }
        uniqueRefreshed.push(item);
      }
      if (dupRefreshSlots.length > 0) {
        await purgeUsageSlots(dupRefreshSlots);
      }
      let bestPaid = null;
      for (const item of uniqueRefreshed.slice().reverse()) {
        const isPaid = item.snapshot?.ok && isPaidUsageTier(item.snapshot.subscriptionTier);
        await persistUsageScanOutcome(item.slot, item.snapshot, {
          scannedAt,
          reason,
          recordFailure: !item.snapshot?.ok,
        });
        if (isPaid) {
          if (
            !bestPaid ||
            classifyUsageTierRank(item.snapshot.subscriptionTier) >=
              classifyUsageTierRank(bestPaid.snapshot.subscriptionTier)
          ) {
            bestPaid = item;
          }
        }
      }
      if (bestPaid) {
        return { ...bestPaid.snapshot, authSlot: bestPaid.slot };
      }
      const firstRefreshed = uniqueRefreshed[0] || refreshed[0];
      return { ...firstRefreshed.snapshot, authSlot: firstRefreshed.slot };
    }

    const firstSlot = preferred.slot;
    const firstSnap = await fetchGeminiUsage({ authUser: firstSlot, forceRefresh, _scanReason: reason });
    const firstRank = firstSnap?.ok ? classifyUsageTierRank(firstSnap.subscriptionTier) : -1;

    // Fast path: already Ultra (TIER2) or known paid slot still paid -> 1 single request!
    if (firstSnap?.ok && (firstRank >= 3 || (preferred.knownPaid && firstRank >= 1))) {
      await saveOutcome(firstSlot, firstSnap, false);
      return { ...firstSnap, authSlot: firstSlot };
    }

    // Also fast path: known paid slot hit a transient non-auth error (e.g. 503/offline) -> preserve it & report error
    if (!firstSnap?.ok && preferred.knownPaid && !/not signed in|expired/i.test(String(firstSnap?.error || ""))) {
      await saveOutcome(firstSlot, firstSnap, true);
      return { ...firstSnap, authSlot: firstSlot };
    }

    // If firstSlot was Free (TIER0), purge any stale stored entry for it
    if (firstSnap?.ok && isFreeUsageTier(firstSnap.subscriptionTier)) {
      await saveOutcome(firstSlot, firstSnap, false);
    }

    // Probe remaining multi-account slots to locate Ultra (TIER2) / Pro (TIER1)
    const remainingSlots = USAGE_AUTO_DISCOVERY_SLOTS.filter((s) => s !== firstSlot);
    const probed = await Promise.all(
      remainingSlots.map(async (slot) => ({
        slot,
        snapshot: await fetchGeminiUsage({ authUser: slot, forceRefresh, _scanReason: reason }).catch((err) => ({
          ok: false,
          windows: [],
          fetchedAt: Date.now(),
          error: err instanceof Error ? err.message : String(err),
        })),
      })),
    );

    const allResults = [{ slot: firstSlot, snapshot: firstSnap }, ...probed].sort(
      (a, b) => Number(a.slot) - Number(b.slot),
    );
    const seenDiscoveryFp = new Set();
    const dedupedResults = [];
    const dupDiscoverySlots = [];
    for (const r of allResults) {
      if (r.snapshot?.ok) {
        const fps = buildUsageAccountFingerprints(r.snapshot);
        if (fps.length > 0 && fps.some((k) => seenDiscoveryFp.has(k))) {
          dupDiscoverySlots.push(r.slot);
          continue;
        }
        for (const k of fps) seenDiscoveryFp.add(k);
      }
      dedupedResults.push(r);
    }
    if (dupDiscoverySlots.length > 0) {
      await purgeUsageSlots(dupDiscoverySlots);
    }
    const paidCandidates = dedupedResults
      .filter((r) => r.snapshot?.ok && isPaidUsageTier(r.snapshot.subscriptionTier))
      .sort((a, b) => {
        const diff =
          classifyUsageTierRank(b.snapshot.subscriptionTier) -
          classifyUsageTierRank(a.snapshot.subscriptionTier);
        return diff !== 0 ? diff : Number(a.slot) - Number(b.slot);
      });

    if (paidCandidates.length > 0) {
      const scannedAt = Date.now();
      // Persist all discovered paid accounts; highest tier (Ultra) becomes preferredPaidSlot
      for (const candidate of paidCandidates.slice().reverse()) {
        await persistUsageScanOutcome(candidate.slot, candidate.snapshot, { scannedAt, reason, recordFailure: false });
      }
      const best = paidCandidates[0];
      return { ...best.snapshot, authSlot: best.slot };
    }

    // No Ultra/Pro account found across all probed slots!
    if (allResults.some((r) => r.snapshot?.ok && isFreeUsageTier(r.snapshot.subscriptionTier))) {
      const noPaidSnapshot = { ok: false, windows: [], fetchedAt: Date.now(), error: "NO_PAID_ACCOUNT" };
      await saveOutcome(firstSlot, noPaidSnapshot, true, true);
      return { ...noPaidSnapshot, authSlot: firstSlot };
    }

    // Fallback: non-TIER0 unknown-tier success (e.g. minimal mock with subscriptionTier=null) or pure failure
    await saveOutcome(firstSlot, firstSnap, true);
    return { ...firstSnap, authSlot: firstSlot };
  })();

  inFlightUsageScans.set(lockKey, task);
  try {
    return await task;
  } finally {
    if (inFlightUsageScans.get(lockKey) === task) {
      inFlightUsageScans.delete(lockKey);
    }
  }
}

async function maybeRunOverdueUsageScan() {
  const settings = await getSettings();
  if (!settings.enabled) return null;
  const resolved = await resolvePreferredPaidUsageSlot();
  const store = await readUsageMonitorStore();
  const entry = store.bySlot[resolved.slot];
  const lastScanAt = Math.max(Number(entry?.lastScanAt) || 0, Number(store.lastDiscoveryAttemptAt) || 0);
  // Trigger catch-up scan if a prior scan is overdue (>=1h) or bridge is actively connected with no paid scan yet
  const overdue = lastScanAt > 0 && Date.now() - lastScanAt >= USAGE_SCAN_INTERVAL_MS;
  const needsInitial = lastScanAt === 0 && socketAuthenticated;
  if (!overdue && !needsInitial) return null;
  return scanAndStoreUsage({ forceRefresh: true, reason: "alarm" });
}

async function fetchGeminiUsage(params = {}) {
  const authSlot = await resolveEffectiveAuthSlot(params);
  const cacheKey = String(authSlot);
  const forceRefresh = Boolean(params.forceRefresh);
  const now = Date.now();
  const prevAsked = usageAskedAt.get(cacheKey) || 0;
  const askedAgain = now - prevAsked < USAGE_ASKED_AGAIN_MS;
  usageAskedAt.set(cacheKey, now);

  const existing = usageCache.get(cacheKey);
  if (!forceRefresh && existing) {
    const age = now - existing.at;
    if (existing.promise && !existing.snapshot && !existing.failed) {
      return existing.promise;
    }
    if (existing.snapshot && !existing.failed && age < USAGE_FRESH_MS) {
      return { ...existing.snapshot, cached: true };
    }
    const retryWindowMs = existing.schemaError
      ? USAGE_RETRY_MS
      : askedAgain
        ? USAGE_FRESH_MS
        : USAGE_RETRY_MS;
    if (existing.failed && age < retryWindowMs) {
      return { ...existing.snapshot, cached: true };
    }
  }

  const base = authSlot > 0 ? `https://gemini.google.com/u/${authSlot}` : "https://gemini.google.com";
  const qs = new URLSearchParams({
    query_signature: USAGE_QUERY_SIGNATURE,
    variables: JSON.stringify(USAGE_VARIABLES),
  });
  const url = `${base}/_/BardChatUi/graphql/schemas/GEMINI_WEB_GRAPHQL/executeQuery?${qs}`;

  const entry = { at: now, promise: null, snapshot: null, failed: false, schemaError: false };
  entry.promise = (async () => {
    try {
      const runUsageFetch = async (cacheMode, timeoutMs) => {
        const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
        const timer = controller
          ? setTimeout(
              () =>
                controller.abort(
                  new Error(
                    `USAGE_TIMEOUT: Gemini usage endpoint timed out after ${timeoutMs}ms (Chrome network/proxy may have stalled).`,
                  ),
                ),
              timeoutMs,
            )
          : null;
        try {
          return await fetch(url, {
            method: "GET",
            credentials: "include",
            redirect: "manual",
            cache: cacheMode,
            headers: {
              Accept: "application/json",
              ...(authSlot > 0 ? { "X-Goog-AuthUser": String(authSlot) } : {}),
            },
            ...(controller ? { signal: controller.signal } : {}),
          });
        } catch (err) {
          const reason = controller?.signal?.reason;
          if (reason instanceof Error) throw reason;
          if (err && (err.name === "AbortError" || /aborted/i.test(String(err.message || "")))) {
            throw new Error(
              `USAGE_TIMEOUT: Gemini usage endpoint aborted after ${timeoutMs}ms (Chrome network/proxy may have stalled).`,
            );
          }
          throw err;
        } finally {
          if (timer) clearTimeout(timer);
        }
      };
      let res;
      try {
        res = await runUsageFetch("no-store", 10_000);
      } catch (firstErr) {
        const msg = firstErr instanceof Error ? firstErr.message : String(firstErr);
        if (/USAGE_TIMEOUT:|aborted|Failed to fetch|network/i.test(msg)) {
          res = await runUsageFetch("reload", 8_000);
        } else {
          throw firstErr;
        }
      }
      if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400) || res.status === 401 || res.status === 403) {
        throw new Error("Google session is not signed in or expired in Chrome.");
      }
      if (!res.ok) {
        throw new Error(`Gemini usage endpoint returned HTTP ${res.status}.`);
      }
      const text = await res.text();
      const snapshot = parseGeminiUsagePayload(text, Date.now());
      const cachedAppTok = appTokenCache.get(cacheKey);
      if (cachedAppTok?.accountIdentity) {
        snapshot.accountIdentity = cachedAppTok.accountIdentity;
      }
      entry.snapshot = snapshot;
      if (snapshot.subscriptionTier && !params._scanReason) {
        for (const area of [chrome.storage?.session, chrome.storage?.local]) {
          if (!area?.get || !area?.set) continue;
          const prev = await area.get(["subscriptionTierBySlot"]).catch(() => ({}));
          await area
            .set({
              subscriptionTierBySlot: {
                ...(prev?.subscriptionTierBySlot || {}),
                [cacheKey]: snapshot.subscriptionTier,
              },
            })
            .catch(() => {});
        }
      }
      if (!params._scanReason) {
        void persistUsageScanOutcome(cacheKey, snapshot, {
          scannedAt: snapshot.fetchedAt,
          reason: "live",
          recordFailure: false,
        }).catch(() => {});
      }
      return snapshot;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      entry.failed = true;
      entry.schemaError = /field does not exist|ViewerRpcs|UNIMPLEMENTED|INVALID_ARGUMENT/i.test(
        errMsg,
      );
      const snapshot = {
        ok: false,
        windows: [],
        fetchedAt: Date.now(),
        error: errMsg,
      };
      entry.snapshot = snapshot;
      return snapshot;
    }
  })();

  usageCache.set(cacheKey, entry);
  return entry.promise;
}

// --- Direct Same-Origin StreamGenerate Fast-Path (Zero Tabs, True Concurrency) ---

function resolveFastModelConfig(requestedModel, slotHexMap = null) {
  const hexMap = slotHexMap || FAST_MODEL_HEX;
  const raw = String(requestedModel || "").trim().toLowerCase();
  const wantsLow = /-thinking-low$|-low$|-no-think$/i.test(raw);
  const wantsMedium = !wantsLow && (/-thinking-medium$|-medium$/i.test(raw));
  const base = raw.replace(/-(?:thinking(?:-(?:high|medium|low))?|high|medium|low|xhigh|no-think)$/i, "");

  if (
    !base ||
    base === "auto" ||
    base === "gemini-auto" ||
    base === "carbon" ||
    base === "gemini-4-carbon" ||
    base === "4-carbon" ||
    base === "4 carbon" ||
    base === "argon" ||
    base === "gemini-4-argon" ||
    base === "4-argon" ||
    base === "4 argon" ||
    base.includes("carbon") ||
    base.includes("argon") ||
    base.includes("code & complex")
  ) {
    return {
      hexId: hexMap.carbon || FAST_MODEL_HEX.carbon,
      mode: 8,
      think: wantsLow ? 1 : wantsMedium ? 4 : 2,
      requestedLabel: requestedModel || "Carbon",
    };
  }
  if (
    base === "neon" ||
    base === "gemini-4-neon" ||
    base === "4-neon" ||
    base === "4 neon" ||
    base === "pro" ||
    base === "gemini-3.1-pro" ||
    base === "3.1-pro" ||
    base.includes("neon") ||
    base.includes("deeper analysis")
  ) {
    return {
      hexId: hexMap.neon || FAST_MODEL_HEX.neon,
      mode: 3,
      think: wantsLow ? 1 : 2,
      requestedLabel: requestedModel || "Neon",
    };
  }
  if (
    base === "hydrogen" ||
    base === "gemini-4-hydrogen" ||
    base === "4-hydrogen" ||
    base === "4 hydrogen" ||
    base === "fast" ||
    base === "gemini-3.6-flash" ||
    base === "gemini-3.8-flash" ||
    base.includes("hydrogen") ||
    base.includes("everyday help") ||
    base.includes("flash")
  ) {
    return {
      hexId: hexMap.hydrogen || FAST_MODEL_HEX.hydrogen,
      mode: 1,
      think: wantsLow ? 1 : 2,
      requestedLabel: requestedModel || "Hydrogen",
    };
  }
  throw new Error(`FAST_MODEL_UNSUPPORTED: Model "${requestedModel}" is not mapped for direct StreamGenerate.`);
}

const inFlightTokenFetches = new Map();
const activeFastControllers = new Map(); // jobId -> AbortController
let fastReqIdCounter = 100_000 + Math.floor(Math.random() * 800_000);

function cancelFastGenerateJob(jobId) {
  const key = typeof jobId === "string" ? jobId.trim() : "";
  if (!key) return { cancelled: false };
  const controller = activeFastControllers.get(key);
  if (!controller) return { cancelled: false };
  controller.abort(new Error("FAST_CANCELLED: Fast generation cancelled by caller."));
  activeFastControllers.delete(key);
  return { cancelled: true };
}

function nextFastReqId() {
  fastReqIdCounter = ((fastReqIdCounter + 100_000) % 9_000_000) + 100_000;
  return fastReqIdCounter;
}

function base64ToUint8Array(b64) {
  const bin = atob(String(b64 || ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function invalidateAppTokenCache(authSlot) {
  const key = String(authSlot);
  appTokenCache.delete(key);
  if (chrome.storage?.session?.get && chrome.storage?.session?.set) {
    void chrome.storage.session
      .get(["appTokenCache"])
      .then((prev) => {
        if (!prev?.appTokenCache || !Object.prototype.hasOwnProperty.call(prev.appTokenCache, key)) return;
        const next = { ...prev.appTokenCache };
        delete next[key];
        return chrome.storage.session.set({ appTokenCache: next });
      })
      .catch(() => {});
  }
}

async function fetchAppBootstrapTokens(authSlot, forceRefresh = false) {
  const key = String(authSlot);
  const now = Date.now();
  const cached = appTokenCache.get(key);
  if (!forceRefresh && cached && now - cached.at < APP_TOKEN_TTL_MS && cached.xsrf) {
    return cached;
  }

  // Hydrate session-persisted token across MV3 SW restarts to avoid ~600ms cold GET /app
  if (!forceRefresh && !cached && chrome.storage?.session?.get) {
    const stored = await chrome.storage.session.get(["appTokenCache"]).catch(() => ({}));
    const persisted = stored?.appTokenCache?.[key];
    if (persisted && now - persisted.at < APP_TOKEN_TTL_MS && persisted.xsrf) {
      appTokenCache.set(key, persisted);
      return persisted;
    }
  }

  const existingPromise = inFlightTokenFetches.get(key);
  if (existingPromise) {
    return existingPromise;
  }

  const fetchPromise = (async () => {
    const base = authSlot > 0 ? `https://gemini.google.com/u/${authSlot}` : "https://gemini.google.com";
    const runBootstrapFetch = async (cacheMode, timeoutMs) => {
      const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
      const timer = controller
        ? setTimeout(
            () =>
              controller.abort(
                new Error(
                  `FAST_TIMEOUT: Gemini /app bootstrap timed out after ${timeoutMs}ms (Chrome network/proxy may have stalled).`,
                ),
              ),
            timeoutMs,
          )
        : null;
      try {
        return await fetch(`${base}/app`, {
          method: "GET",
          credentials: "include",
          redirect: "manual",
          cache: cacheMode,
          headers: { Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" },
          ...(controller ? { signal: controller.signal } : {}),
        });
      } catch (err) {
        const reason = controller?.signal?.reason;
        if (reason instanceof Error) throw reason;
        if (err && (err.name === "AbortError" || /aborted/i.test(String(err.message || "")))) {
          throw new Error(
            `FAST_TIMEOUT: Gemini /app bootstrap aborted after ${timeoutMs}ms (Chrome network/proxy may have stalled).`,
          );
        }
        throw err;
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    const tryRescueTokensFromOpenTab = async () => {
      if (typeof chrome.tabs?.query !== "function" || typeof chrome.scripting?.executeScript !== "function") {
        return null;
      }
      const tabs = await chrome.tabs.query({ url: "https://gemini.google.com/*" }).catch(() => []);
      for (const t of tabs) {
        if (!Number.isInteger(t?.id) || t.discarded || !t.url) continue;
        if (authSlot > 0 && !urlMatchesAuthUser(t.url, String(authSlot))) continue;
        if (authSlot === 0 && /\/u\/[1-9]\d*(?:\/|$)/i.test(t.url)) continue;
        const results = await chrome.scripting
          .executeScript({
            target: { tabId: t.id },
            world: "MAIN",
            func: () => {
              const wiz = window.WIZ_global_data;
              if (!wiz || typeof wiz !== "object") return null;
              return {
                xsrf: typeof wiz.SNlM0e === "string" ? wiz.SNlM0e : "",
                bl: typeof wiz.cfb2h === "string" ? wiz.cfb2h : "",
                rawId:
                  typeof wiz.S06Grb === "string" && wiz.S06Grb
                    ? wiz.S06Grb
                    : typeof wiz.oPEP7c === "string"
                      ? wiz.oPEP7c
                      : "",
              };
            },
          })
          .catch(() => null);
        const rescued = results?.[0]?.result;
        if (rescued?.xsrf) {
          const accountIdentity = computeAccountIdentityHash(rescued.rawId);
          return {
            at: Date.now(),
            xsrf: rescued.xsrf,
            bl: rescued.bl && BL_VALUE_RE.test(rescued.bl) ? rescued.bl : cached?.bl || DEFAULT_BL,
            ...(accountIdentity ? { accountIdentity } : {}),
          };
        }
      }
      return null;
    };

    let res;
    try {
      res = await runBootstrapFetch("no-store", 18_000);
    } catch (firstErr) {
      const firstMsg = firstErr instanceof Error ? firstErr.message : String(firstErr);
      if (/FAST_TIMEOUT:|aborted|Failed to fetch|network/i.test(firstMsg)) {
        try {
          res = await runBootstrapFetch("reload", 15_000);
        } catch (secondErr) {
          const rescued = await tryRescueTokensFromOpenTab();
          if (rescued) {
            appTokenCache.set(key, rescued);
            if (chrome.storage?.session?.set) {
              const prev = await chrome.storage.session.get(["appTokenCache"]).catch(() => ({}));
              await chrome.storage.session
                .set({ appTokenCache: { ...(prev?.appTokenCache || {}), [key]: rescued } })
                .catch(() => {});
            }
            return rescued;
          }
          throw secondErr;
        }
      } else {
        throw firstErr;
      }
    }
    if (
      res.type === "opaqueredirect" ||
      (res.status >= 300 && res.status < 400) ||
      res.status === 401 ||
      res.status === 403
    ) {
      throw new Error("NEEDS_LOGIN: Google session is not signed in or expired in Chrome.");
    }
    if (!res.ok) {
      throw new Error(`FAST_PROTOCOL_MISMATCH: Gemini /app bootstrap returned HTTP ${res.status}.`);
    }
    const html = await res.text();
    const xsrfMatch = SNLM0E_RE.exec(html);
    if (!xsrfMatch?.[1]) {
      throw new Error("NEEDS_LOGIN: Could not extract SNlM0e XSRF token from Gemini /app.");
    }
    const blMatch = CFB2H_RE.exec(html);
    const bl = blMatch?.[1] && BL_VALUE_RE.test(blMatch[1]) ? blMatch[1] : cached?.bl || DEFAULT_BL;
    const idMatch = WIZ_GAIA_OR_EMAIL_RE.exec(html);
    const accountIdentity = computeAccountIdentityHash(idMatch?.[1] || "") || cached?.accountIdentity || "";
    const entry = { at: Date.now(), xsrf: xsrfMatch[1], bl, ...(accountIdentity ? { accountIdentity } : {}) };
    appTokenCache.set(key, entry);
    if (chrome.storage?.session?.set) {
      const prev = await chrome.storage.session.get(["appTokenCache"]).catch(() => ({}));
      await chrome.storage.session
        .set({ appTokenCache: { ...(prev?.appTokenCache || {}), [key]: entry } })
        .catch(() => {});
    }
    return entry;
  })();

  inFlightTokenFetches.set(key, fetchPromise);
  try {
    return await fetchPromise;
  } finally {
    if (inFlightTokenFetches.get(key) === fetchPromise) {
      inFlightTokenFetches.delete(key);
    }
  }
}

function withFastUploadSlot(parentSignal, fn) {
  return new Promise((resolve, reject) => {
    const launch = () => {
      if (parentSignal?.aborted) {
        reject(parentSignal.reason || new Error("UPLOAD_ABORTED: Parent job cancelled."));
        return;
      }
      activeFastUploadCount += 1;
      Promise.resolve()
        .then(fn)
        .then(resolve, reject)
        .finally(() => {
          activeFastUploadCount = Math.max(0, activeFastUploadCount - 1);
          while (fastUploadWaitQueue.length > 0 && activeFastUploadCount < FAST_UPLOAD_CONCURRENCY) {
            const next = fastUploadWaitQueue.shift();
            if (next && !next.cancelled) {
              next.cleanup();
              next.run();
              break;
            }
          }
        });
    };
    if (activeFastUploadCount < FAST_UPLOAD_CONCURRENCY) {
      launch();
      return;
    }
    const waiter = {
      cancelled: false,
      cleanup: () => {
        if (parentSignal && typeof parentSignal.removeEventListener === "function") {
          parentSignal.removeEventListener("abort", onAbort);
        }
      },
      run: launch,
    };
    const onAbort = () => {
      if (waiter.cancelled) return;
      waiter.cancelled = true;
      waiter.cleanup();
      const idx = fastUploadWaitQueue.indexOf(waiter);
      if (idx >= 0) fastUploadWaitQueue.splice(idx, 1);
      reject(parentSignal?.reason || new Error("UPLOAD_ABORTED: Parent job cancelled."));
    };
    if (parentSignal) {
      if (parentSignal.aborted) {
        onAbort();
        return;
      }
      if (typeof parentSignal.addEventListener === "function") {
        parentSignal.addEventListener("abort", onAbort, { once: true });
      }
    }
    fastUploadWaitQueue.push(waiter);
  });
}

function sleepWithAbort(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      if (signal && typeof signal.removeEventListener === "function") {
        signal.removeEventListener("abort", onAbort);
      }
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    if (signal && typeof signal.addEventListener === "function") {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

const INLINE_BASE64_THRESHOLD_BYTES = 4 * 1024 * 1024;
const MAX_SINGLE_UPLOAD_ATTEMPT_TIMEOUT_MS = 180_000;
const RESUMABLE_DEFAULT_GRANULARITY_BYTES = 256 * 1024;
const RESUMABLE_TARGET_CHUNK_BYTES = 1 * 1024 * 1024;

async function fetchWithTimeoutAndAbort(url, init, timeoutMs, parentSignal, timeoutMessage) {
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const onParentAbort = () =>
    controller?.abort(parentSignal?.reason || new Error("UPLOAD_ABORTED: Parent job cancelled."));
  if (parentSignal) {
    if (parentSignal.aborted) {
      onParentAbort();
    } else if (typeof parentSignal.addEventListener === "function") {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }
  const timer = controller
    ? setTimeout(() => controller.abort(new Error(timeoutMessage)), timeoutMs)
    : null;
  try {
    return await fetch(url, {
      ...init,
      ...(controller ? { signal: controller.signal } : {}),
    });
  } catch (err) {
    if (parentSignal?.aborted) {
      throw err;
    }
    const reason = controller?.signal?.reason;
    const reasonMsg =
      reason instanceof Error ? reason.message : typeof reason === "string" && reason ? reason : "";
    if (reasonMsg) {
      throw new Error(reasonMsg);
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    if (parentSignal && typeof parentSignal.removeEventListener === "function") {
      parentSignal.removeEventListener("abort", onParentAbort);
    }
  }
}

function getHeaderCaseInsensitive(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") {
    return headers.get(name) ?? headers.get(name.toLowerCase()) ?? null;
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v == null ? null : String(v);
  }
  return null;
}

async function uploadFastAttachmentResumable(
  authSlot,
  file,
  blob,
  mimeType,
  uploadDeadline,
  parentSignal = null,
  onProgress = null,
) {
  const totalBytes = blob.size;
  const authHeaders = authSlot > 0 ? { "X-Goog-AuthUser": String(authSlot) } : {};
  const keepAliveTimer =
    typeof onProgress === "function" && typeof setInterval === "function"
      ? setInterval(() => {
          try {
            onProgress();
          } catch {
            // ignore progress callback error
          }
        }, 15_000)
      : null;
  try {
    try {
      onProgress?.();
    } catch {
      // ignore
    }
    const startTimeoutMs = Math.min(20_000, Math.max(2_000, uploadDeadline - Date.now()));
    const startRes = await fetchWithTimeoutAndAbort(
      "https://content-push.googleapis.com/upload/",
      {
        method: "POST",
        credentials: "include",
        redirect: "manual",
        headers: {
          "Push-ID": "feeds/mcudyrk2a4khkz",
          "X-Goog-Upload-Protocol": "resumable",
          "X-Goog-Upload-Command": "start",
          "X-Goog-Upload-Header-Content-Length": String(totalBytes),
          "X-Goog-Upload-Header-Content-Type": mimeType,
          "Content-Type": "application/x-www-form-urlencoded;charset=utf-8",
          ...authHeaders,
        },
        body: `File name: ${file.name}`,
      },
      startTimeoutMs,
      parentSignal,
      `UPLOAD_TIMEOUT: Resumable start for "${file.name}" exceeded ${startTimeoutMs}ms.`,
    );
    if (
      startRes.type === "opaqueredirect" ||
      (startRes.status >= 300 && startRes.status < 400) ||
      startRes.status === 401 ||
      startRes.status === 403
    ) {
      throw new Error("NEEDS_LOGIN: Google session rejected resumable upload start.");
    }
    if (!startRes.ok) {
      throw new Error(`FAST_UPLOAD_FALLBACK: Resumable start returned HTTP ${startRes.status}.`);
    }
    const uploadUrl = (getHeaderCaseInsensitive(startRes.headers, "x-goog-upload-url") || "").trim();
    if (!uploadUrl) {
      let headerNames = "";
      try {
        headerNames =
          typeof startRes.headers?.keys === "function"
            ? [...startRes.headers.keys()].join(",")
            : Object.keys(startRes.headers || {}).join(",");
      } catch {
        headerNames = "unavailable";
      }
      throw new Error(
        `FAST_UPLOAD_FALLBACK: Resumable start missing x-goog-upload-url (HTTP ${startRes.status}, headers=${headerNames}).`,
      );
    }
    const rawGranularity = Number.parseInt(
      getHeaderCaseInsensitive(startRes.headers, "x-goog-upload-chunk-granularity") || "",
      10,
    );
    const granularity =
      Number.isFinite(rawGranularity) && rawGranularity > 0
        ? rawGranularity
        : RESUMABLE_DEFAULT_GRANULARITY_BYTES;
    const chunkSize = Math.max(
      granularity,
      Math.floor(RESUMABLE_TARGET_CHUNK_BYTES / granularity) * granularity,
    );

    let offset = 0;
    let chunkRetries = 0;
    while (true) {
      if (parentSignal?.aborted) {
        throw parentSignal.reason || new Error("UPLOAD_ABORTED: Parent job cancelled.");
      }
      const remaining = uploadDeadline - Date.now();
      if (remaining <= 1_000) {
        throw new Error(
          `UPLOAD_TIMEOUT: Attachment "${file.name}" exhausted resumable upload budget at offset ${offset}/${totalBytes}.`,
        );
      }
      const end = Math.min(totalBytes, offset + chunkSize);
      const isFinal = end >= totalBytes;
      const chunkBlob =
        offset >= totalBytes ? new Blob([], { type: mimeType }) : blob.slice(offset, end);
      const command = isFinal ? "upload, finalize" : "upload";
      const chunkTimeoutMs = Math.min(60_000, Math.max(2_000, remaining));
      try {
        const chunkRes = await fetchWithTimeoutAndAbort(
          uploadUrl,
          {
            method: "POST",
            credentials: "include",
            redirect: "manual",
            headers: {
              "X-Goog-Upload-Command": command,
              "X-Goog-Upload-Offset": String(offset),
              ...authHeaders,
            },
            body: chunkBlob,
          },
          chunkTimeoutMs,
          parentSignal,
          `UPLOAD_TIMEOUT: Chunk ${offset}-${end}/${totalBytes} for "${file.name}" exceeded ${chunkTimeoutMs}ms.`,
        );
        if (
          chunkRes.type === "opaqueredirect" ||
          (chunkRes.status >= 300 && chunkRes.status < 400) ||
          chunkRes.status === 401 ||
          chunkRes.status === 403
        ) {
          throw new Error("NEEDS_LOGIN: Google session rejected resumable upload chunk.");
        }
        if (chunkRes.status >= 500) {
          throw Object.assign(
            new Error(`FAST_UPLOAD_FALLBACK: Resumable chunk returned HTTP ${chunkRes.status} at offset ${offset}.`),
            { retryableUpload: true },
          );
        }
        if (!chunkRes.ok) {
          throw new Error(`FAST_UPLOAD_FALLBACK: Resumable chunk returned HTTP ${chunkRes.status} at offset ${offset}.`);
        }
        const uploadStatus = (getHeaderCaseInsensitive(chunkRes.headers, "x-goog-upload-status") || "").toLowerCase();
        if (isFinal || uploadStatus === "final") {
          const uploadPath = (await chunkRes.text()).trim();
          if (!uploadPath.startsWith("/contrib_service/")) {
            throw new Error(`FAST_UPLOAD_FALLBACK: Unexpected resumable finalize response (${uploadPath.slice(0, 80)}).`);
          }
          try {
            onProgress?.();
          } catch {
            // ignore
          }
          return {
            uploadPath,
            name: file.name,
            mimeType,
          };
        }
        offset = end;
        chunkRetries = 0;
        try {
          onProgress?.();
        } catch {
          // ignore
        }
      } catch (err) {
        if (parentSignal?.aborted) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        const isRetryable =
          Boolean(err && typeof err === "object" && err.retryableUpload) ||
          msg.startsWith("UPLOAD_TIMEOUT:") ||
          (!msg.startsWith("NEEDS_LOGIN:") &&
            !msg.startsWith("FAST_UPLOAD_FALLBACK:") &&
            /failed to fetch|network|econnreset|socket|load failed|err_connection|timeout|aborted/i.test(msg));
        if (chunkRetries < 3 && isRetryable && uploadDeadline - Date.now() > 3_000) {
          chunkRetries++;
          await sleepWithAbort(600, parentSignal);
          if (parentSignal?.aborted) {
            throw parentSignal.reason || new Error("UPLOAD_ABORTED: Parent job cancelled.");
          }
          try {
            const queryRes = await fetchWithTimeoutAndAbort(
              uploadUrl,
              {
                method: "POST",
                credentials: "include",
                redirect: "manual",
                headers: {
                  "X-Goog-Upload-Command": "query",
                  ...authHeaders,
                },
              },
              Math.min(8_000, Math.max(1_500, uploadDeadline - Date.now())),
              parentSignal,
              `UPLOAD_TIMEOUT: Resumable query for "${file.name}" timed out.`,
            );
            if (queryRes.ok) {
              const queryStatus = (getHeaderCaseInsensitive(queryRes.headers, "x-goog-upload-status") || "").toLowerCase();
              if (queryStatus === "final") {
                const finalPath = (await queryRes.text()).trim();
                if (finalPath.startsWith("/contrib_service/")) {
                  try {
                    onProgress?.();
                  } catch {
                    // ignore
                  }
                  return {
                    uploadPath: finalPath,
                    name: file.name,
                    mimeType,
                  };
                }
              }
              const received = Number.parseInt(
                getHeaderCaseInsensitive(queryRes.headers, "x-goog-upload-size-received") || "",
                10,
              );
              if (Number.isFinite(received) && received >= 0 && received <= totalBytes) {
                if (received > offset) {
                  chunkRetries = 0;
                }
                offset = received;
              }
            }
          } catch {
            // fall back to retrying current offset
          }
          continue;
        }
        if (
          msg.startsWith("NEEDS_LOGIN:") ||
          msg.startsWith("FAST_UPLOAD_FALLBACK:") ||
          msg.startsWith("UPLOAD_TIMEOUT:")
        ) {
          throw new Error(msg);
        }
        throw new Error(`FAST_UPLOAD_FALLBACK: ${msg}`);
      }
    }
    throw new Error(`FAST_UPLOAD_FALLBACK: Attachment "${file.name}" ended resumable loop without finalize.`);
  } finally {
    if (keepAliveTimer && typeof clearInterval === "function") clearInterval(keepAliveTimer);
  }
}

async function resolveAttachmentBlob(file, mimeType, parentSignal = null) {
  if (file && typeof file.blobId === "string" && file.blobId.length > 0) {
    if (!/^[a-f0-9]{48}$/.test(file.blobId)) {
      throw new Error("FAST_UPLOAD_FALLBACK: Invalid attachment blobId.");
    }
    const settings = await getSettings();
    if (!settings?.token || !settings?.port) {
      throw new Error("FAST_UPLOAD_FALLBACK: Bridge settings unavailable for binary upload fetch.");
    }
    const blobUrl = `http://127.0.0.1:${settings.port}/v1/upload-blob/${encodeURIComponent(file.blobId)}`;
    const res = await fetch(blobUrl, {
      method: "GET",
      headers: { Authorization: `Bearer ${settings.token}` },
      ...(parentSignal ? { signal: parentSignal } : {}),
    });
    if (!res.ok) {
      throw new Error(`FAST_UPLOAD_FALLBACK: Local upload blob fetch returned HTTP ${res.status}.`);
    }
    const ab = await res.arrayBuffer();
    return new Blob([ab], { type: mimeType });
  }
  if (!file || typeof file.base64 !== "string" || file.base64.length === 0) {
    throw new Error("FAST_UPLOAD_FALLBACK: Invalid attachment payload.");
  }
  return new Blob([base64ToUint8Array(file.base64)], { type: mimeType });
}

function computeUploadAttemptTimeoutMs(sizeBytes, remainingMs) {
  const capMs =
    sizeBytes > INLINE_BASE64_THRESHOLD_BYTES
      ? Math.min(
          MAX_SINGLE_UPLOAD_ATTEMPT_TIMEOUT_MS,
          Math.max(45_000, Math.ceil(sizeBytes / (400 * 1024)) * 1_000),
        )
      : 20_000;
  return Math.min(capMs, Math.max(1_000, remainingMs));
}

async function uploadFastAttachment(
  authSlot,
  file,
  timeoutMs = 45_000,
  parentSignal = null,
  onProgress = null,
) {
  if (!file || !file.name) {
    throw new Error("FAST_UPLOAD_FALLBACK: Invalid attachment payload.");
  }
  if (
    typeof file.uploadPath === "string" &&
    /^\/contrib_service\/[A-Za-z0-9_./-]{6,200}$/.test(file.uploadPath)
  ) {
    return {
      uploadPath: file.uploadPath,
      name: file.name,
      mimeType: file.mimeType || "application/octet-stream",
    };
  }
  const hasBlobId = typeof file.blobId === "string" && file.blobId.length > 0;
  const hasBase64 = typeof file.base64 === "string" && file.base64.length > 0;
  if (!hasBlobId && !hasBase64) {
    throw new Error("FAST_UPLOAD_FALLBACK: Invalid attachment payload.");
  }
  const mimeType = file.mimeType || "application/octet-stream";
  const hintBytes = Math.max(0, Number(file.bytes) || 0);
  const minBudgetMs =
    hintBytes > INLINE_BASE64_THRESHOLD_BYTES
      ? Math.min(600_000, Math.max(180_000, Math.ceil(hintBytes / (50 * 1024)) * 1_000))
      : 2_000;
  const uploadDeadline = Date.now() + Math.max(minBudgetMs, Number(timeoutMs) || 45_000);

  return withFastUploadSlot(parentSignal, async () => {
    const blob = await resolveAttachmentBlob(file, mimeType, parentSignal);
    const sizeBytes = blob.size || hintBytes;
    if (sizeBytes > INLINE_BASE64_THRESHOLD_BYTES) {
      return uploadFastAttachmentResumable(
        authSlot,
        file,
        blob,
        mimeType,
        uploadDeadline,
        parentSignal,
        onProgress,
      );
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      if (parentSignal?.aborted) {
        throw parentSignal.reason || new Error("UPLOAD_ABORTED: Parent job cancelled.");
      }
      const remaining = Math.max(1_000, uploadDeadline - Date.now());
      const attemptTimeoutMs = computeUploadAttemptTimeoutMs(sizeBytes, remaining);
      const form = new FormData();
      form.append("file", blob, file.name);

      const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
      const onParentAbort = () =>
        controller?.abort(parentSignal?.reason || new Error("UPLOAD_ABORTED: Parent job cancelled."));
      if (parentSignal) {
        if (parentSignal.aborted) {
          onParentAbort();
        } else if (typeof parentSignal.addEventListener === "function") {
          parentSignal.addEventListener("abort", onParentAbort, { once: true });
        }
      }
      const timer = controller
        ? setTimeout(
            () =>
              controller.abort(
                new Error(`UPLOAD_TIMEOUT: Attachment "${file.name}" upload exceeded ${attemptTimeoutMs}ms.`),
              ),
            attemptTimeoutMs,
          )
        : null;
      const keepAliveTimer =
        typeof onProgress === "function" && typeof setInterval === "function"
          ? setInterval(() => {
              try {
                onProgress();
              } catch {
                // ignore progress callback error
              }
            }, 15_000)
          : null;
      try {
        const res = await fetch("https://content-push.googleapis.com/upload/", {
          method: "POST",
          credentials: "include",
          redirect: "manual",
          headers: {
            "Push-ID": "feeds/mcudyrk2a4khkz",
            ...(authSlot > 0 ? { "X-Goog-AuthUser": String(authSlot) } : {}),
          },
          body: form,
          ...(controller ? { signal: controller.signal } : {}),
        });
        if (
          res.type === "opaqueredirect" ||
          (res.status >= 300 && res.status < 400) ||
          res.status === 401 ||
          res.status === 403
        ) {
          throw new Error("NEEDS_LOGIN: Google session rejected attachment upload.");
        }
        if (res.status >= 500) {
          throw Object.assign(
            new Error(`FAST_UPLOAD_FALLBACK: content-push returned HTTP ${res.status}.`),
            { retryableUpload: true },
          );
        }
        if (!res.ok) {
          throw new Error(`FAST_UPLOAD_FALLBACK: content-push returned HTTP ${res.status}.`);
        }
        const uploadPath = (await res.text()).trim();
        if (!uploadPath.startsWith("/contrib_service/")) {
          throw new Error(`FAST_UPLOAD_FALLBACK: Unexpected content-push response (${uploadPath.slice(0, 80)}).`);
        }
        return {
          uploadPath,
          name: file.name,
          mimeType,
        };
      } catch (err) {
        if (parentSignal?.aborted) {
          throw err;
        }
        const reason = controller?.signal?.reason;
        const reasonMsg =
          reason instanceof Error ? reason.message : typeof reason === "string" && reason ? reason : "";
        const msg = reasonMsg || (err instanceof Error ? err.message : String(err));
        const isRetryable =
          Boolean(err && typeof err === "object" && err.retryableUpload) ||
          msg.startsWith("UPLOAD_TIMEOUT:") ||
          (!msg.startsWith("NEEDS_LOGIN:") &&
            !msg.startsWith("FAST_UPLOAD_FALLBACK:") &&
            /failed to fetch|network|econnreset|socket|load failed|err_connection|timeout|aborted/i.test(msg));
        if (attempt === 0 && isRetryable && uploadDeadline - Date.now() > 700) {
          await sleepWithAbort(600, parentSignal);
          if (parentSignal?.aborted) {
            throw parentSignal.reason || new Error("UPLOAD_ABORTED: Parent job cancelled.");
          }
          continue;
        }
        if (msg.startsWith("NEEDS_LOGIN:") || msg.startsWith("FAST_UPLOAD_FALLBACK:")) {
          throw new Error(msg);
        }
        throw new Error(`FAST_UPLOAD_FALLBACK: ${msg}`);
      } finally {
        if (timer) clearTimeout(timer);
        if (keepAliveTimer && typeof clearInterval === "function") clearInterval(keepAliveTimer);
        if (parentSignal && typeof parentSignal.removeEventListener === "function") {
          parentSignal.removeEventListener("abort", onParentAbort);
        }
      }
    }
    throw new Error(`FAST_UPLOAD_FALLBACK: Attachment "${file.name}" exhausted upload retries.`);
  });
}

function uint8ArrayToBase64(bytes) {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function appendImageAuthUserParam(rawUrl, authSlot) {
  if (!(Number(authSlot) > 0)) return null;
  try {
    const u = new URL(rawUrl);
    if (u.searchParams.get("authuser") === String(authSlot)) return null;
    u.searchParams.set("authuser", String(authSlot));
    return u.toString();
  } catch {
    return null;
  }
}

// Isolated single-concurrency media download pipeline + 2-strike 30m 403 circuit breaker
// so slow/403 image or Veo downloads never contend with text StreamGenerate RPCs.
let mediaDownloadTail = Promise.resolve();
const mediaCircuitBySlot = new Map(); // slotKey -> { strikes, firstStrikeAt, openUntil }
const MEDIA_STRIKE_WINDOW_MS = 10 * 60_000;
const MEDIA_CIRCUIT_COOLDOWN_MS = 30 * 60_000;

function runInIsolatedMediaQueue(fn) {
  const run = mediaDownloadTail.then(fn, fn);
  mediaDownloadTail = run.then(
    () => {},
    () => {},
  );
  return run;
}

function isMediaCircuitOpen(authSlot, now = Date.now()) {
  const st = mediaCircuitBySlot.get(String(authSlot));
  return Boolean(st && st.openUntil && now < st.openUntil);
}

function recordMediaBatchOutcome(authSlot, allForbidden, now = Date.now()) {
  const key = String(authSlot);
  if (!allForbidden) {
    mediaCircuitBySlot.delete(key);
    return;
  }
  const prev = mediaCircuitBySlot.get(key);
  const inWin = prev && now - prev.firstStrikeAt <= MEDIA_STRIKE_WINDOW_MS;
  const strikes = inWin ? prev.strikes + 1 : 1;
  const firstStrikeAt = inWin ? prev.firstStrikeAt : now;
  const openUntil = strikes >= 2 ? now + MEDIA_CIRCUIT_COOLDOWN_MS : 0;
  mediaCircuitBySlot.set(key, { strikes, firstStrikeAt, openUntil });
}

async function fetchGeneratedImagesZeroTab(rawImages, parentSignal = null, authSlot = 0) {
  if (!Array.isArray(rawImages) || rawImages.length === 0) return [];
  const limited = rawImages.slice(0, 4);
  if (isMediaCircuitOpen(authSlot)) {
    return limited.map((img) => ({
      url: img.url,
      alt: img.alt || undefined,
      width: 0,
      height: 0,
      extractionError: "MEDIA_CIRCUIT_OPEN_403",
    }));
  }
  return runInIsolatedMediaQueue(async () => {
    if (isMediaCircuitOpen(authSlot)) {
      return limited.map((img) => ({
        url: img.url,
        alt: img.alt || undefined,
        width: 0,
        height: 0,
        extractionError: "MEDIA_CIRCUIT_OPEN_403",
      }));
    }
    const results = [];
    for (const img of limited) {
      results.push(await fetchSingleImageWithFallback(img, parentSignal, authSlot));
    }
    const all403 =
      results.length > 0 &&
      results.every((r) => typeof r.extractionError === "string" && /HTTP 40[13]/.test(r.extractionError));
    recordMediaBatchOutcome(authSlot, all403);
    return results;
  });
}

async function fetchSingleImageWithFallback(img, parentSignal = null, authSlot = 0) {
  const fetchCandidate = async (targetUrl, credentialsMode) => {
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const onParentAbort = () => controller?.abort();
    if (parentSignal) {
      if (parentSignal.aborted) controller?.abort();
      else if (typeof parentSignal.addEventListener === "function") {
        parentSignal.addEventListener("abort", onParentAbort, { once: true });
      }
    }
    const timer = controller
      ? setTimeout(() => controller.abort(new Error("MEDIA_TIMEOUT: Image download timed out after 20000ms.")), 20_000)
      : null;
    try {
      return await fetch(targetUrl, {
        method: "GET",
        credentials: credentialsMode,
        ...(controller ? { signal: controller.signal } : {}),
      });
    } finally {
      if (timer) clearTimeout(timer);
      if (parentSignal && typeof parentSignal.removeEventListener === "function") {
        parentSignal.removeEventListener("abort", onParentAbort);
      }
    }
  };
  try {
    let res = await fetchCandidate(img.url, "include");
    let lastStatus = res.status;
    if ((res.status === 401 || res.status === 403) && !parentSignal?.aborted && Number(authSlot) > 0) {
      const authUrl = appendImageAuthUserParam(img.url, authSlot);
      if (authUrl) {
        try {
          const authRes = await fetchCandidate(authUrl, "include");
          res = authRes;
          lastStatus = authRes.status;
        } catch (retryErr) {
          if (parentSignal?.aborted) throw retryErr;
        }
      }
    }
    if (!res.ok && (res.status === 401 || res.status === 403) && !parentSignal?.aborted) {
      try {
        const omitRes = await fetchCandidate(img.url, "omit");
        res = omitRes;
        lastStatus = omitRes.status;
      } catch (omitErr) {
        if (parentSignal?.aborted) throw omitErr;
      }
    }
    if (!res.ok) {
      return {
        url: img.url,
        alt: img.alt,
        width: 0,
        height: 0,
        extractionError: `HTTP ${lastStatus || res.status}`,
      };
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength === 0 || buf.byteLength > 8 * 1024 * 1024) {
      return { url: img.url, alt: img.alt, width: 0, height: 0, extractionError: "image_size_out_of_bounds" };
    }
    const ct = (res.headers?.get?.("content-type") || "").split(";")[0].trim().toLowerCase();
    return {
      url: img.url,
      alt: img.alt || undefined,
      width: 0,
      height: 0,
      ...(ct.startsWith("image/") ? { mimeType: ct } : {}),
      base64: uint8ArrayToBase64(buf),
    };
  } catch (err) {
    return {
      url: img.url,
      alt: img.alt || undefined,
      width: 0,
      height: 0,
      extractionError: err instanceof Error ? err.message : String(err),
    };
  }
}

function classifyModelTierRank(label) {
  const s = String(label || "").toLowerCase();
  if (s.includes("carbon") || s.includes("argon")) return 3;
  if (s.includes("neon") || s.includes("pro")) return 2;
  if (s.includes("hydrogen") || s.includes("fast")) return 1;
  if (s.includes("flash-lite") || s.includes("flash lite")) return 0;
  return -1;
}

function detectModelDowngrade(mc, reportedModel) {
  if (!reportedModel || mc.mode === 6) return false;
  const reqRank = mc.mode === 8 ? 3 : mc.mode === 3 ? 2 : mc.mode === 1 ? 1 : -1;
  const repRank = classifyModelTierRank(reportedModel);
  return reqRank > 0 && repRank >= 0 && repRank < reqRank;
}

function createStreamParseState() {
  return {
    bestText: "",
    bestThoughts: "",
    reportedModel: null,
    sources: [],
    generatedImages: [],
    researchPlan: null,
    artifacts: [],
    cid: null,
    rid: null,
    rcid: null,
    failureReply: false,
    xsrfError: false,
    quotaError: false,
    throttleError: false,
    authError: false,
    rpcErrors: [],
    rawSample: "",
    totalBytes: 0,
  };
}

function consumeStreamGenerateLine(rawLine, state) {
  const line = String(rawLine || "").trim();
  if (line && state.rawSample.length < 320 && !line.startsWith(")]}'")) {
    state.rawSample += (state.rawSample ? " | " : "") + line.slice(0, 320 - state.rawSample.length);
  }
  if (!line.startsWith("[[")) return;
  let rows;
  try {
    rows = JSON.parse(line);
  } catch {
    return;
  }
  if (!Array.isArray(rows)) return;
  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 3) continue;
    if (row[0] === "er") {
      const serializedRow = JSON.stringify(row);
      state.rpcErrors.push(serializedRow.slice(0, 120));
      if (/xsrf|48448350/i.test(serializedRow)) state.xsrfError = true;
      if (/\b1095\b/i.test(serializedRow)) state.throttleError = true;
      if (/\b(?:1037|1050)\b|quota|rate.?limit|usage.?limit/i.test(serializedRow)) {
        state.quotaError = true;
      }
      continue;
    }
    if (row[0] !== "wrb.fr") continue;
    if (typeof row[2] !== "string") {
      if (Array.isArray(row[5]) && row[5].length > 0) {
        const code = row[5][0];
        const serializedErr = JSON.stringify(row[5]);
        state.rpcErrors.push(serializedErr.slice(0, 120));
        if (code === 7) state.authError = true;
        if (/xsrf|48448350/i.test(serializedErr)) state.xsrfError = true;
        if (code === 8 || /\b1095\b/.test(serializedErr)) state.throttleError = true;
        if (/\b(?:1037|1050)\b|quota|rate.?limit|usage.?limit/i.test(serializedErr)) {
          state.quotaError = true;
        }
      }
      continue;
    }
    let inner;
    try {
      inner = JSON.parse(row[2]);
    } catch {
      continue;
    }
    if (!Array.isArray(inner)) continue;

    if (inner.length > 1 && Array.isArray(inner[1])) {
      if (typeof inner[1][0] === "string" && inner[1][0]) state.cid = inner[1][0];
      if (typeof inner[1][1] === "string" && inner[1][1]) state.rid = inner[1][1];
    }
    if (inner.length > 31 && inner[31] != null && typeof inner[31] !== "boolean") {
      state.failureReply = true;
    }
    for (let i = 0; i + 3 < inner.length; i++) {
      const hex = inner[i];
      const name = inner[i + 3];
      if (
        typeof hex === "string" &&
        /^[0-9a-f]{16}$/.test(hex) &&
        inner[i + 1] === null &&
        inner[i + 2] === null &&
        typeof name === "string" &&
        name.trim().length > 0
      ) {
        state.reportedModel = name.trim();
      }
    }
    if (inner.length > 4 && Array.isArray(inner[4])) {
      for (const candidate of inner[4]) {
        if (!Array.isArray(candidate)) continue;
        if (typeof candidate[0] === "string" && candidate[0].startsWith("rc_")) {
          state.rcid = candidate[0];
        }
        if (Array.isArray(candidate[1])) {
          for (const t of candidate[1]) {
            if (typeof t === "string" && t.trim().length > 0) {
              const stripped = t.replace(FAST_ARTIFACTS_URL_RE, "").trim();
              if (stripped.length > 0 || !state.bestText) {
                state.bestText = t;
              }
            }
          }
        }
        const thoughtNode = candidate[37]?.[0]?.[0];
        if (typeof thoughtNode === "string" && thoughtNode.length > state.bestThoughts.length) {
          state.bestThoughts = thoughtNode;
        }
        const frameSources = extractRichSourcesFromCandidate(candidate);
        if (frameSources.length >= state.sources.length && frameSources.length > 0) {
          state.sources = frameSources;
        }
        const frameImages = extractRichGeneratedImagesFromCandidate(candidate);
        if (frameImages.length >= state.generatedImages.length && frameImages.length > 0) {
          state.generatedImages = frameImages;
        }
        const framePlan = extractDeepResearchPlanFromCandidate(candidate);
        if (framePlan) {
          state.researchPlan = framePlan;
        }
        const frameArtifacts = extractArtifactsFromCandidate(candidate);
        if (frameArtifacts.length > 0) {
          // Keep the richest/latest version of each artifact
          const byKey = new Map();
          for (const prev of state.artifacts) {
            byKey.set(prev.artifactId || `${prev.kind}:${prev.title}`, prev);
          }
          for (const next of frameArtifacts) {
            const k = next.artifactId || `${next.kind}:${next.title}`;
            const prev = byKey.get(k);
            if (!prev || (next.text?.length || 0) >= (prev.text?.length || 0)) {
              byKey.set(k, next);
            }
          }
          state.artifacts = Array.from(byKey.values());
        }
      }
    }
  }
}

function extractMarkdownLinksAsSources(text, existingSources) {
  const sources = Array.isArray(existingSources) ? [...existingSources] : [];
  const seen = new Set(sources.map((s) => s.url));
  const linkRe = /(?<!!)\[([^\]\n]{1,180})\]\((https?:\/\/[^\s)<>"]+)\)/g;
  let match;
  while ((match = linkRe.exec(text)) !== null) {
    const title = match[1].replace(/\s+/g, " ").trim();
    const url = match[2].replace(/[.,;:!?]+$/, "").trim();
    if (!url || seen.has(url)) continue;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
      if (/(?:^|\.)googleusercontent\.com$/i.test(parsed.hostname)) continue;
      seen.add(url);
      sources.push({
        title: title || parsed.hostname,
        url,
        domain: parsed.hostname.replace(/^www\./, ""),
      });
    } catch {
      // ignore invalid URLs
    }
    if (sources.length >= 25) break;
  }
  return sources;
}

function mergeUniqueSources(...lists) {
  const seen = new Set();
  const out = [];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const src of list) {
      if (!src?.url || seen.has(src.url)) continue;
      seen.add(src.url);
      out.push(src);
    }
  }
  return out;
}

function finalizeStreamParseState(state) {
  const cleanText = state.bestText.replace(FAST_ARTIFACTS_URL_RE, "").trim();
  const artifacts = Array.isArray(state.artifacts) ? state.artifacts : [];
  const artifactSources = artifacts.flatMap((a) => a.sources || []);
  const drArtifact = artifacts.find((a) => a.kind === "deep_research" && a.text?.trim());
  const canvasArtifact = artifacts.find((a) => (a.kind === "doc" || a.kind === "code") && a.text?.trim());
  const primaryText = drArtifact?.text?.trim() || canvasArtifact?.text?.trim() || cleanText;
  const sources = extractMarkdownLinksAsSources(
    primaryText,
    mergeUniqueSources(state.sources, artifactSources),
  );
  return {
    text: primaryText,
    rawReplyText: cleanText,
    thoughts: state.bestThoughts.trim(),
    reportedModel: state.reportedModel,
    sources,
    generatedImages: state.generatedImages,
    researchPlan: state.researchPlan || null,
    artifacts,
    ...(canvasArtifact
      ? {
          canvas: {
            title: canvasArtifact.title,
            content: canvasArtifact.text,
            ...(canvasArtifact.language ? { language: canvasArtifact.language } : {}),
          },
        }
      : {}),
    cid: state.cid,
    rid: state.rid,
    rcid: state.rcid,
    failureReply: state.failureReply,
    xsrfError: state.xsrfError,
    quotaError: state.quotaError,
    throttleError: state.throttleError,
    authError: state.authError,
    rpcErrors: state.rpcErrors,
    rawSample: state.rawSample,
    totalBytes: state.totalBytes,
  };
}

function parseStreamGenerateFrames(raw, state = createStreamParseState()) {
  const str = String(raw || "");
  state.totalBytes = str.length;
  for (const rawLine of str.split("\n")) {
    consumeStreamGenerateLine(rawLine, state);
  }
  return finalizeStreamParseState(state);
}

async function readAndParseStreamWithIdleTimeout(res, controller, idleTimeoutMs, onChunkProgress, state = createStreamParseState(), authUser = undefined) {
  if (!res.body || typeof res.body.getReader !== "function") {
    const rawBody = await res.text();
    return parseStreamGenerateFrames(rawBody, state);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let lineBuffer = "";
  let idleTimer = null;
  let lastProgressAt = 0;
  let reportedCid = null;
  let emittedText = "";
  const startedAt = Date.now();
  const buildProgressPayload = (now, includeDelta = false) => {
    const cleanCid = normalizeConversationId(state.cid) || undefined;
    let textDelta;
    if (includeDelta && state.bestText.length > emittedText.length && state.bestText.startsWith(emittedText)) {
      textDelta = state.bestText.slice(emittedText.length);
      emittedText = state.bestText;
    }
    return {
      stage:
        state.bestText.length > 0
          ? "streaming"
          : state.bestThoughts.length > 0
            ? "thinking"
            : "waiting",
      textChars: state.bestText.length,
      thoughtChars: state.bestThoughts.length,
      ...(textDelta ? { textDelta } : {}),
      elapsedMs: now - startedAt,
      ...(cleanCid ? { cid: cleanCid } : {}),
      ...(authUser !== undefined ? { authUser: String(authUser) } : {}),
    };
  };
  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    if (controller && idleTimeoutMs > 0) {
      idleTimer = setTimeout(() => {
        controller.abort(
          new Error(`STREAM_IDLE_TIMEOUT: No stream chunks received for ${idleTimeoutMs}ms.`),
        );
      }, idleTimeoutMs);
    }
  };
  armIdle();
  const heartbeatTimer =
    onChunkProgress && typeof setInterval === "function"
      ? setInterval(() => {
          const now = Date.now();
          if (now - lastProgressAt >= 18_000) {
            lastProgressAt = now;
            onChunkProgress({ ...buildProgressPayload(now), keepalive: true });
          }
        }, 20_000)
      : null;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      armIdle();
      if (value) {
        state.totalBytes += value.byteLength ?? value.length ?? 0;
        lineBuffer += decoder.decode(value, { stream: true });
        let nlIdx;
        while ((nlIdx = lineBuffer.indexOf("\n")) !== -1) {
          const line = lineBuffer.slice(0, nlIdx);
          lineBuffer = lineBuffer.slice(nlIdx + 1);
          consumeStreamGenerateLine(line, state);
        }
        const now = Date.now();
        const currentCid = normalizeConversationId(state.cid);
        const cidJustDiscovered = Boolean(currentCid && currentCid !== reportedCid);
        const hasNewStreamingText =
          state.bestText.length > emittedText.length && state.bestText.startsWith(emittedText);
        const progressIntervalMs = hasNewStreamingText ? 600 : 2_500;
        if (onChunkProgress && (cidJustDiscovered || now - lastProgressAt >= progressIntervalMs)) {
          if (currentCid) reportedCid = currentCid;
          lastProgressAt = now;
          onChunkProgress(buildProgressPayload(now, true));
        }
      }
    }
    lineBuffer += decoder.decode();
    if (lineBuffer) {
      for (const tail of lineBuffer.split("\n")) {
        consumeStreamGenerateLine(tail, state);
      }
    }
    return finalizeStreamParseState(state);
  } catch (err) {
    if (lineBuffer) consumeStreamGenerateLine(lineBuffer, state);
    try {
      await reader.cancel();
    } catch {
      // ignore cancel errors
    }
    throw err;
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
  }
}

async function batchExecute(authSlot, rpcs, parentSignal = null) {
  const base = authSlot > 0 ? `https://gemini.google.com/u/${authSlot}` : "https://gemini.google.com";
  const rpcIds = Array.from(new Set(rpcs.map((r) => r.rpcid))).join(",");
  for (let attempt = 0; attempt < 2; attempt++) {
    if (parentSignal?.aborted) {
      throw parentSignal.reason || new Error("BATCH_ABORTED");
    }
    const tokens = await fetchAppBootstrapTokens(authSlot, attempt > 0);
    if (parentSignal?.aborted) {
      throw parentSignal.reason || new Error("BATCH_ABORTED");
    }
    const reqId = nextFastReqId();
    const url = `${base}/_/BardChatUi/data/batchexecute?rpcids=${encodeURIComponent(rpcIds)}&source-path=%2Fapp&bl=${encodeURIComponent(tokens.bl)}&hl=en&_reqid=${reqId}&rt=c`;
    const envelope = [rpcs.map((r) => [r.rpcid, r.payload, null, r.identifier || "generic"])];
    const form = new URLSearchParams({ "f.req": JSON.stringify(envelope), at: tokens.xsrf });
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const onParentAbort = () => controller?.abort(parentSignal?.reason);
    if (parentSignal) {
      if (parentSignal.aborted) onParentAbort();
      else if (typeof parentSignal.addEventListener === "function") {
        parentSignal.addEventListener("abort", onParentAbort, { once: true });
      }
    }
    const timer = controller
      ? setTimeout(
          () => controller.abort(new Error("FAST_TIMEOUT: batchexecute RPC timed out after 20000ms.")),
          20_000,
        )
      : null;
    let res;
    let text = "";
    try {
      res = await fetch(url, {
        method: "POST",
        credentials: "include",
        redirect: "manual",
        headers: {
          Accept: "*/*",
          "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
          "X-Same-Domain": "1",
          "x-goog-ext-525001261-jspb": BATCH_EXEC_MODEL_HEADER,
          "x-goog-ext-73010989-jspb": "[0]",
          ...(authSlot > 0 ? { "X-Goog-AuthUser": String(authSlot) } : {}),
        },
        body: form.toString(),
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (
        res.type === "opaqueredirect" ||
        (res.status >= 300 && res.status < 400) ||
        res.status === 401 ||
        res.status === 403
      ) {
        invalidateAppTokenCache(authSlot);
        throw new Error("NEEDS_LOGIN: Google session expired during batchexecute.");
      }
      text = await res.text();
    } finally {
      if (timer) clearTimeout(timer);
      if (parentSignal && typeof parentSignal.removeEventListener === "function") {
        parentSignal.removeEventListener("abort", onParentAbort);
      }
    }
    if (res.status === 400 && attempt === 0) {
      invalidateAppTokenCache(authSlot);
      continue;
    }
    if (!res.ok) {
      const snippet = text.replace(/\s+/g, " ").trim().slice(0, 180);
      throw new Error(`batchexecute(${rpcIds}) returned HTTP ${res.status}${snippet ? `: ${snippet}` : "."}`);
    }
    const parts = [];
    for (const rawLine of text.split("\n")) {
      const line = rawLine.trim();
      if (!line.startsWith("[[")) continue;
      let rows;
      try {
        rows = JSON.parse(line);
      } catch {
        continue;
      }
      if (!Array.isArray(rows)) continue;
      for (const row of rows) {
        if (!Array.isArray(row)) continue;
        const identifier = row[row.length - 1];
        if (row[0] === "er") {
          parts.push({
            rpcid: rpcs.some((rpc) => rpc.rpcid === row[1]) ? row[1] : undefined,
            identifier: rpcs.some((rpc) => rpc.identifier === identifier) ? identifier : undefined,
            error: JSON.stringify(row),
          });
          continue;
        }
        if (row[0] !== "wrb.fr") continue;
        if (row[5]?.[0] === 7) {
          throw new Error("NEEDS_LOGIN: batchexecute rejected session (code 7).");
        }
        if (Array.isArray(row[5]) && row[5].length > 0) {
          parts.push({ rpcid: row[1], identifier, error: JSON.stringify(row[5]), errorCode: row[5][0] });
          continue;
        }
        if (row[2] !== null && typeof row[2] !== "string") continue;
        try {
          parts.push({ rpcid: row[1], identifier, body: row[2] === null ? null : JSON.parse(row[2]) });
        } catch {
          // ignore malformed inner JSON
        }
      }
    }
    if (attempt === 0 && parts.some((part) => part.error && /xsrf|48448350/i.test(part.error))) {
      invalidateAppTokenCache(authSlot);
      continue;
    }
    return parts;
  }
  throw new Error(`batchexecute(${rpcIds}) exhausted XSRF retry.`);
}

async function resolveEffectiveAuthSlot(params = {}) {
  const settings = await getSettings();
  const rawSlot = String(params.authUser ?? settings.authUser ?? "").trim();
  return /^\d+$/.test(rawSlot) ? Number.parseInt(rawSlot, 10) : 0;
}

function parseAndCacheFastModels(authSlot, parts) {
  const key = String(authSlot);
  const body = parts.find((p) => p.rpcid === "otAQ7b")?.body;
  const rawModels = Array.isArray(body?.[15]) ? body[15] : [];
  const models = [];
  const seen = new Set();
  const hexByTier = {};
  for (const ml of rawModels) {
    if (!Array.isArray(ml)) continue;
    const hexId = typeof ml[0] === "string" ? ml[0].trim() : "";
    const displayName = typeof ml[1] === "string" ? ml[1].trim() : "";
    const description = typeof ml[2] === "string" ? ml[2].trim() : "";
    const versioned = typeof ml[11] === "string" ? ml[11].trim() : "";
    const label = versioned || displayName || hexId;
    if (!label || seen.has(label.toLowerCase())) continue;
    seen.add(label.toLowerCase());
    // Track per-slot model hex IDs (avoid cross-account contamination)
    if (/^[0-9a-f]{16}$/.test(hexId)) {
      const hay = `${label} ${displayName} ${description}`.toLowerCase();
      if (hay.includes("carbon") || hay.includes("argon") || hay.includes("code & complex")) {
        hexByTier.carbon = hexId;
      } else if (hay.includes("neon") || hay.includes("deeper analysis")) {
        hexByTier.neon = hexId;
      } else if (hay.includes("hydrogen") || hay.includes("everyday help")) {
        hexByTier.hydrogen = hexId;
      } else if (hay.includes("flash-lite") || hay.includes("flash lite")) {
        hexByTier.flashLite = hexId;
      }
    }
    models.push({
      label,
      ...(description ? { description } : {}),
      selected: false,
      disabled: false,
    });
  }
  if (models.length === 0) {
    throw new Error("FAST_MODELS_EMPTY: otAQ7b returned no models.");
  }
  const result = { currentModel: null, models };
  dynamicModelCache.set(key, { at: Date.now(), result, hexByTier });
  return result;
}

function fetchSlotModelsSingleFlight(authSlot, forceRefresh = false, callerSignal = null) {
  const key = String(authSlot);
  if (forceRefresh) {
    return batchExecute(authSlot, [{ rpcid: "otAQ7b", payload: "[]" }], callerSignal).then((parts) =>
      parseAndCacheFastModels(authSlot, parts),
    );
  }
  let shared = inFlightModelFetches.get(key);
  if (!shared) {
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    shared = {
      waiters: 0,
      controller,
      promise: null,
    };
    shared.promise = batchExecute(
      authSlot,
      [{ rpcid: "otAQ7b", payload: "[]" }],
      controller?.signal ?? null,
    )
      .then((parts) => parseAndCacheFastModels(authSlot, parts))
      .finally(() => {
        if (inFlightModelFetches.get(key) === shared) {
          inFlightModelFetches.delete(key);
        }
      });
    inFlightModelFetches.set(key, shared);
  }
  shared.waiters += 1;
  let released = false;
  const releaseWaiter = (aborted) => {
    if (released) return;
    released = true;
    shared.waiters = Math.max(0, shared.waiters - 1);
    if (aborted && shared.waiters === 0 && inFlightModelFetches.get(key) === shared) {
      inFlightModelFetches.delete(key);
      shared.controller?.abort(new Error("FAST_CANCELLED: Model list fetch aborted."));
    }
  };
  if (!callerSignal) {
    return shared.promise.finally(() => releaseWaiter(false));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      releaseWaiter(true);
      reject(callerSignal.reason || new Error("FAST_CANCELLED"));
    };
    if (callerSignal.aborted) {
      onAbort();
      return;
    }
    if (typeof callerSignal.addEventListener === "function") {
      callerSignal.addEventListener("abort", onAbort, { once: true });
    }
    shared.promise.then(
      (res) => {
        if (typeof callerSignal.removeEventListener === "function") {
          callerSignal.removeEventListener("abort", onAbort);
        }
        releaseWaiter(false);
        resolve(res);
      },
      (err) => {
        if (typeof callerSignal.removeEventListener === "function") {
          callerSignal.removeEventListener("abort", onAbort);
        }
        releaseWaiter(false);
        reject(err);
      },
    );
  });
}

async function fastListModels(params = {}) {
  const authSlot = await resolveEffectiveAuthSlot(params);
  const key = String(authSlot);
  const cached = dynamicModelCache.get(key);
  if (!params.forceRefresh && cached && Date.now() - cached.at < DYNAMIC_MODEL_TTL_MS) {
    return cached.result;
  }
  return fetchSlotModelsSingleFlight(authSlot, Boolean(params.forceRefresh), null);
}

async function warmDynamicModelCache(authSlot, timeoutMs = 3_000, parentSignal = null) {
  const key = String(authSlot);
  const cached = dynamicModelCache.get(key);
  if (cached && Date.now() - cached.at < DYNAMIC_MODEL_TTL_MS) {
    return cached;
  }
  let timer = null;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  try {
    await Promise.race([
      fetchSlotModelsSingleFlight(authSlot, false, parentSignal).catch(() => null),
      timeoutPromise,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  return dynamicModelCache.get(key) || null;
}

function inferPaidFromModelCache(authSlot) {
  const entry = dynamicModelCache.get(String(authSlot));
  if (!entry) return false;
  if (entry.hexByTier?.carbon || entry.hexByTier?.neon) return true;
  const models = entry.result?.models;
  if (!Array.isArray(models)) return false;
  return models.some(
    (m) => !m?.disabled && classifyModelTierRank(`${m?.label || ""} ${m?.description || ""}`) >= 2,
  );
}

async function fastListGems(params = {}) {
  const authSlot = await resolveEffectiveAuthSlot(params);
  const includeHidden = Boolean(params.includeHidden);
  const parts = await batchExecute(authSlot, [
    { rpcid: "CNgdBe", payload: includeHidden ? '[4,["en"],0]' : '[3,["en"],0]', identifier: "system" },
    { rpcid: "CNgdBe", payload: '[2,["en"],0]', identifier: "custom" },
  ]);
  const gems = [];
  const seen = new Set();
  for (const part of parts) {
    if (part.rpcid !== "CNgdBe") continue;
    const predefined = part.identifier === "system";
    const list = Array.isArray(part.body?.[2]) ? part.body[2] : [];
    for (const g of list) {
      if (!Array.isArray(g) || typeof g[0] !== "string" || !g[0]) continue;
      if (seen.has(g[0])) continue;
      seen.add(g[0]);
      const name = typeof g[1]?.[0] === "string" ? g[1][0].trim() : g[0];
      const description = typeof g[1]?.[1] === "string" ? g[1][1].trim() : "";
      const prompt = typeof g[2]?.[0] === "string" ? g[2][0] : null;
      gems.push({
        id: g[0],
        name,
        ...(description ? { description } : {}),
        ...(prompt ? { prompt } : {}),
        predefined,
      });
    }
  }
  return { gems };
}

async function execSingleBatchRpc(authSlot, rpcid, payload, errPrefix, { allowPartialError = false } = {}) {
  const parts = await batchExecute(authSlot, [{ rpcid, payload, identifier: "generic" }]);
  const errPart = parts.find((p) => p.rpcid === rpcid && p.error) || parts.find((p) => p.error);
  const okPart = parts.find((p) => p.rpcid === rpcid && !p.error);
  if (errPart && (!allowPartialError || !okPart)) {
    throw new Error(errPrefix ? `${errPrefix}: ${errPart.error}` : errPart.error);
  }
  return okPart;
}

async function fastListNotebooks(params = {}) {
  const authSlot = await resolveEffectiveAuthSlot(params);
  const okPart = await execSingleBatchRpc(authSlot, "NXpLKc", "[]", "FAST_NOTEBOOKS_FAILED", { allowPartialError: true });
  const rawList = Array.isArray(okPart?.body?.[0]) ? okPart.body[0] : [];
  const notebooks = [];
  for (const item of rawList) {
    if (!Array.isArray(item) || typeof item[0] !== "string" || !item[0].trim()) continue;
    const id = item[0].trim();
    const displayName =
      typeof item[1] === "string" && item[1].trim() ? item[1].trim() : "Untitled notebook";
    const tsSec = Array.isArray(item[2]) && typeof item[2][0] === "number" ? item[2][0] : null;
    const updatedAt = tsSec ? new Date(tsSec * 1000).toISOString() : undefined;
    const sourceCount = typeof item[3] === "number" ? item[3] : undefined;
    notebooks.push({
      id,
      displayName,
      ...(updatedAt ? { updatedAt } : {}),
      ...(sourceCount !== undefined ? { sourceCount } : {}),
    });
  }
  return { notebooks };
}

function parseProtoTimestampIso(ts) {
  if (!Array.isArray(ts) || ts.length === 0) return undefined;
  const sec = Number(ts[0]);
  if (!Number.isFinite(sec) || sec <= 0) return undefined;
  const nanos = Number(ts[1]) || 0;
  const d = new Date(sec * 1000 + Math.floor(nanos / 1e6));
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

function parseProtoDateIso(dt) {
  if (!Array.isArray(dt) || dt.length < 3) return undefined;
  const [y, m, d] = dt.map((n) => Number(n));
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d) || m < 1 || m > 12 || d < 1 || d > 31) {
    return undefined;
  }
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function parseScheduledTaskRejection(errObj) {
  if (!Array.isArray(errObj)) return null;
  if (errObj[0]) return "Task schedule time must be in the future.";
  if (errObj[1] != null) return "Task is scheduled too frequently; please select a lower frequency.";
  const limit = Array.isArray(errObj[2]) ? errObj[2][0] : undefined;
  if (typeof limit === "number" && limit > 0) {
    return `Active scheduled task limit (${limit}) reached on this Google account.`;
  }
  return null;
}

function resolveTaskModelId(modelInput) {
  if (typeof modelInput !== "string" || !modelInput.trim()) return undefined;
  const raw = modelInput.trim();
  if (/^[0-9a-f]{12,32}$/i.test(raw)) return raw;
  const lower = raw.toLowerCase();
  if (lower.includes("carbon") || lower.includes("argon")) return FAST_MODEL_HEX.carbon;
  if (lower.includes("neon") || lower === "pro" || lower.includes("3.1 pro") || lower.includes("thinking")) return FAST_MODEL_HEX.neon;
  if (lower.includes("hydrogen") || lower === "fast") return FAST_MODEL_HEX.hydrogen;
  if (lower.includes("flash-lite") || lower.includes("flash lite")) return FAST_MODEL_HEX.flashLite;
  return undefined;
}

function getLocalIsoWeekday() {
  const day = new Date().getDay();
  return day === 0 ? 7 : day; // 1=Mon..7=Sun
}

function parseScheduledTaskRecord(raw) {
  if (!Array.isArray(raw)) return null;
  // _.YPd: field 1=id, field 2=_.BBb spec, field 3=nQd status/timestamps, field 4=debugInfo
  const id = typeof raw[0] === "string" ? raw[0].trim() : "";
  const spec = Array.isArray(raw[1]) ? raw[1] : null;
  const promptObj = Array.isArray(spec?.[0]) ? spec[0] : null;
  const prompt = typeof promptObj?.[0] === "string" ? promptObj[0] : "";
  const title =
    (typeof promptObj?.[2] === "string" && promptObj[2].trim()) ||
    (typeof promptObj?.[1] === "string" && promptObj[1].trim()) ||
    (prompt ? prompt.slice(0, 80) : id);
  const schedList = Array.isArray(spec?.[2]) ? spec[2] : [];
  const firstSched = Array.isArray(schedList[0]) ? schedList[0] : null;
  const timesRaw = Array.isArray(firstSched?.[0]) ? firstSched[0] : [];
  const times = timesRaw
    .filter((t) => Array.isArray(t))
    .map((t) => `${String(t[0] ?? 0).padStart(2, "0")}:${String(t[1] ?? 0).padStart(2, "0")}`);
  const daysOfWeek = Array.isArray(firstSched?.[1])
    ? firstSched[1].filter((d) => typeof d === "number")
    : [];
  const daysOfMonth = Array.isArray(firstSched?.[2])
    ? firstSched[2].filter((d) => typeof d === "number")
    : [];
  const repeatCount =
    typeof firstSched?.[3] === "number" && firstSched[3] > 0 ? firstSched[3] : undefined;
  const repeatEvery = typeof firstSched?.[4]?.[0] === "number" ? firstSched[4][0] : undefined;
  const repeatUnitNum = typeof firstSched?.[4]?.[1] === "number" ? firstSched[4][1] : undefined;
  const repeatUnitMap = { 1: "minute", 2: "hour", 3: "day", 4: "day", 5: "week", 6: "month", 7: "year" };
  const repeatUnit = repeatUnitNum !== undefined ? (repeatUnitMap[repeatUnitNum] || String(repeatUnitNum)) : undefined;
  const startDate = parseProtoDateIso(firstSched?.[5]);
  const endDate = parseProtoDateIso(firstSched?.[6]);
  const timeZone = typeof firstSched?.[7]?.[0] === "string" ? firstSched[7][0] : undefined;
  const convObj = Array.isArray(spec?.[3]) ? spec[3] : null;
  const conversationId =
    typeof convObj?.[0] === "string" && convObj[0].trim()
      ? normalizeConversationId(convObj[0]) || convObj[0].trim()
      : undefined;
  const modelId = typeof convObj?.[8] === "string" && convObj[8].trim() ? convObj[8].trim() : undefined;
  const stateObj = Array.isArray(raw[2]) ? raw[2] : null;
  let status = "unknown";
  if (stateObj) {
    if (typeof stateObj[0] === "number") {
      // Legacy / compact numeric representation used in unit fixtures
      const stateMap = { 0: "unspecified", 1: "active", 2: "paused", 3: "completed", 4: "pending_confirmation" };
      status = stateMap[stateObj[0]] || `state_${stateObj[0]}`;
    } else if (stateObj[0] != null) {
      status = "pending_confirmation";
    } else if (stateObj[1] != null) {
      status = "active";
    } else if (stateObj[4] != null) {
      status = "paused";
    } else if (stateObj[2] != null) {
      status = "completed";
    } else if (stateObj[3] != null) {
      status = "cancelled";
    } else if (stateObj[10] != null) {
      status = "error";
    }
  }
  const nextRunAt = parseProtoTimestampIso(stateObj?.[5]);
  const createdAt = parseProtoTimestampIso(stateObj?.[6]);
  if (!id && !prompt) return null;
  return {
    id,
    title,
    prompt,
    status,
    ...(conversationId ? { conversationId } : {}),
    ...(modelId ? { modelId } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(nextRunAt ? { nextRunAt } : {}),
    schedule: {
      ...(times.length > 0 ? { times } : {}),
      ...(daysOfWeek.length > 0 ? { daysOfWeek } : {}),
      ...(daysOfMonth.length > 0 ? { daysOfMonth } : {}),
      ...(repeatCount !== undefined ? { repeatCount } : {}),
      ...(repeatEvery !== undefined ? { every: repeatEvery } : {}),
      ...(repeatUnit ? { unit: repeatUnit } : {}),
      ...(startDate ? { startDate } : {}),
      ...(endDate ? { endDate } : {}),
      ...(timeZone ? { timeZone } : {}),
    },
  };
}

function buildScheduledTaskSpec(params, base = null) {
  const prompt =
    typeof params.prompt === "string" && params.prompt.trim()
      ? params.prompt.trim()
      : (base?.prompt || "");
  const title =
    typeof params.title === "string" && params.title.trim()
      ? params.title.trim()
      : (base?.title || prompt.slice(0, 60));

  const baseTime = base?.schedule?.times?.[0];
  const baseHour = baseTime ? Number.parseInt(baseTime.split(":")[0], 10) : 9;
  const baseMinute = baseTime ? Number.parseInt(baseTime.split(":")[1], 10) : 0;
  const hour = Math.min(
    23,
    Math.max(0, Number.isFinite(Number(params.hour)) ? Math.floor(Number(params.hour)) : (Number.isFinite(baseHour) ? baseHour : 9)),
  );
  const minute = Math.min(
    59,
    Math.max(0, Number.isFinite(Number(params.minute)) ? Math.floor(Number(params.minute)) : (Number.isFinite(baseMinute) ? baseMinute : 0)),
  );
  const every = Math.max(
    1,
    Number.isFinite(Number(params.every))
      ? Math.floor(Number(params.every))
      : (base?.schedule?.every || 1),
  );
  const unitStr = String(params.unit || base?.schedule?.unit || "day").trim().toLowerCase();
  const unitCodeMap = { day: 4, daily: 4, week: 5, weekly: 5, month: 6, monthly: 6, year: 7, yearly: 7 };
  const unitCode = unitCodeMap[unitStr] ?? 4;
  let daysOfWeek = Array.isArray(params.daysOfWeek)
    ? params.daysOfWeek.map((d) => Number(d)).filter((d) => Number.isInteger(d) && d >= 1 && d <= 7)
    : (Array.isArray(base?.schedule?.daysOfWeek) ? base.schedule.daysOfWeek : []);
  if (unitCode === 5 && daysOfWeek.length === 0) {
    daysOfWeek = [getLocalIsoWeekday()];
  }
  const repeatCount =
    Number.isFinite(Number(params.repeatCount)) && Math.floor(Number(params.repeatCount)) > 0
      ? Math.floor(Number(params.repeatCount))
      : base?.schedule?.repeatCount;
  const timeZone =
    (typeof params.timeZone === "string" && params.timeZone.trim()) ||
    base?.schedule?.timeZone ||
    (typeof Intl !== "undefined" ? Intl.DateTimeFormat().resolvedOptions().timeZone : "") ||
    "UTC";

  // _.BBb:
  //   [0] _.iQd: [query, null, title, origin=1]
  //   [2] [ _.aQd ]: [ [[[hour, minute, 0]], daysOfWeek||null, null, repeatCount||null, [every, unitCode], null, null, [timeZone]] ]
  //   [3] _.bQd: [conversationId || null, languageCode || "en", ... , modelId (index 8)]
  const iQd = [prompt, null, title, base ? null : 1];
  const aQd = [
    [[hour, minute, 0]],
    daysOfWeek.length > 0 ? daysOfWeek : null,
    null,
    repeatCount ?? null,
    [every, unitCode],
    null,
    null,
    [timeZone],
  ];
  const languageCode =
    typeof params.languageCode === "string" && params.languageCode.trim()
      ? params.languageCode.trim()
      : "en";
  const modelId = resolveTaskModelId(params.model) || base?.modelId;
  const bQd = [
    params.conversationId
      ? toWireConversationId(params.conversationId)
      : (base?.conversationId ? toWireConversationId(base.conversationId) : null),
    languageCode,
  ];
  if (modelId) {
    while (bQd.length < 8) bQd.push(null);
    bQd[8] = modelId;
  }
  return [iQd, null, [aQd], bQd];
}

async function fastListTasks(params = {}) {
  const authSlot = await resolveEffectiveAuthSlot(params);
  const okPart = await execSingleBatchRpc(authSlot, "XPSWpd", "[]", "FAST_TASKS_FAILED", { allowPartialError: true });
  const rawTasks = Array.isArray(okPart?.body?.[0]) ? okPart.body[0] : [];
  const tasks = rawTasks.map(parseScheduledTaskRecord).filter(Boolean);
  const maxRunningTasks =
    Array.isArray(okPart?.body?.[1]) && typeof okPart.body[1][0] === "number" ? okPart.body[1][0] : undefined;
  return { tasks, ...(maxRunningTasks !== undefined ? { maxRunningTasks } : {}) };
}

async function fastManageTask(params = {}) {
  const authSlot = await resolveEffectiveAuthSlot(params);
  const action = String(params.action || "list").trim().toLowerCase();
  if (action === "list") return fastListTasks(params);

  const taskId = typeof params.taskId === "string" ? params.taskId.trim() : "";
  if (action === "get") {
    if (!taskId) throw new Error("taskId is required for action='get'.");
    const okPart = await execSingleBatchRpc(authSlot, "kwDCne", JSON.stringify([taskId]), "FAST_TASK_GET_FAILED");
    return { task: parseScheduledTaskRecord(okPart?.body?.[0]) };
  }
  if (action === "pause" || action === "resume" || action === "confirm" || action === "delete") {
    if (!taskId) throw new Error(`taskId is required for action='${action}'.`);
    const rpcMap = { pause: "DH63Df", resume: "uFEB7", confirm: "ttdQDb", delete: "Q4Gw3c" };
    const payload = action === "delete" ? JSON.stringify([null, [taskId]]) : JSON.stringify([taskId]);
    const okPart = await execSingleBatchRpc(authSlot, rpcMap[action], payload, `FAST_TASK_${action.toUpperCase()}_FAILED`);
    let task = parseScheduledTaskRecord(okPart?.body?.[0]);
    if (!task && action === "pause") {
      // Google's PauseTask (DH63Df) returns empty body; mirror Web UI by fetching fresh state
      const freshOk = await execSingleBatchRpc(authSlot, "kwDCne", JSON.stringify([taskId]), "").catch(() => null);
      task = parseScheduledTaskRecord(freshOk?.body?.[0]);
    }
    if (!task && action === "resume") {
      const rejection = parseScheduledTaskRejection(okPart?.body?.[1]);
      if (rejection) throw new Error(`FAST_TASK_RESUME_REJECTED: ${rejection}`);
    }
    return { ok: true, action, taskId, ...(task ? { task } : {}) };
  }
  if (action === "create") {
    const prompt = typeof params.prompt === "string" ? params.prompt.trim() : "";
    if (!prompt) throw new Error("prompt is required for action='create'.");
    const okPart = await execSingleBatchRpc(authSlot, "Jba3ib", JSON.stringify([buildScheduledTaskSpec(params, null)]), "FAST_TASK_CREATE_FAILED");
    let created = parseScheduledTaskRecord(okPart?.body?.[1] || okPart?.body?.[0]);
    if (!created) {
      const rejection = parseScheduledTaskRejection(okPart?.body?.[2]);
      if (rejection) throw new Error(`FAST_TASK_CREATE_REJECTED: ${rejection}`);
    }
    if (created?.id && params.autoConfirm !== false && created.status === "pending_confirmation") {
      // Google's CreateTask (Jba3ib) creates tasks in pending_confirmation; confirm via ttdQDb so the task becomes active immediately
      const confirmOk = await execSingleBatchRpc(authSlot, "ttdQDb", JSON.stringify([created.id]), "FAST_TASK_CONFIRM_FAILED");
      const confirmed = parseScheduledTaskRecord(confirmOk?.body?.[0]);
      if (confirmed) {
        created = confirmed;
      } else {
        const confirmRejection = parseScheduledTaskRejection(confirmOk?.body?.[1]);
        if (confirmRejection) throw new Error(`FAST_TASK_CONFIRM_REJECTED: ${confirmRejection}`);
      }
    }
    return { ok: true, action: "create", ...(created ? { task: created } : { raw: okPart?.body ?? null }) };
  }
  if (action === "update") {
    if (!taskId) throw new Error("taskId is required for action='update'.");
    const existingOk = await execSingleBatchRpc(authSlot, "kwDCne", JSON.stringify([taskId]), "FAST_TASK_UPDATE_GET_FAILED");
    const existing = parseScheduledTaskRecord(existingOk?.body?.[0]);
    if (!existing) throw new Error(`FAST_TASK_UPDATE_NOT_FOUND: Task "${taskId}" not found.`);

    // UpdateTask (HRoTod / Zii) passes [iQd, null, [aQd]] without bQd
    const fullSpec = buildScheduledTaskSpec(params, existing);
    const spec = [fullSpec[0], null, fullSpec[2]];
    const maskPaths = [];
    if (params.title !== undefined) maskPaths.push("scheduled_task.title");
    if (params.prompt !== undefined) maskPaths.push("scheduled_task.query");
    if (
      ["hour", "minute", "every", "unit", "daysOfWeek", "repeatCount", "timeZone"].some(
        (k) => params[k] !== undefined,
      )
    ) {
      maskPaths.push("schedules");
    }
    if (maskPaths.length === 0) {
      throw new Error("action='update' requires at least one field to change (prompt, title, hour, minute, every, unit, daysOfWeek, repeatCount, or timeZone).");
    }
    const okPart = await execSingleBatchRpc(authSlot, "HRoTod", JSON.stringify([taskId, spec, [maskPaths]]), "FAST_TASK_UPDATE_FAILED");
    const updated = parseScheduledTaskRecord(okPart?.body?.[1] || okPart?.body?.[0]);
    if (!updated) {
      const rejection = parseScheduledTaskRejection(okPart?.body?.[2]);
      if (rejection) throw new Error(`FAST_TASK_UPDATE_REJECTED: ${rejection}`);
    }
    return { ok: true, action: "update", taskId, ...(updated ? { task: updated } : { raw: okPart?.body ?? null }) };
  }
  throw new Error(`Unsupported task action "${action}".`);
}

async function fastListConversations(params = {}) {
  const authSlot = await resolveEffectiveAuthSlot(params);
  const limit = Math.min(200, Math.max(1, Number(params.limit) || 20));
  const query = typeof params.query === "string" ? params.query.trim().toLowerCase() : "";
  const base = authSlot > 0 ? `https://gemini.google.com/u/${authSlot}` : "https://gemini.google.com";
  const pageSize = Math.min(50, query ? Math.max(limit, 30) : limit);
  const out = [];
  const seen = new Set();

  const appendItems = (list, pinned) => {
    for (const item of list) {
      if (!Array.isArray(item) || typeof item[0] !== "string") continue;
      const cleanId = item[0].replace(/^c_/, "").trim();
      if (!cleanId || seen.has(cleanId)) continue;
      seen.add(cleanId);
      const title = typeof item[1] === "string" && item[1].trim() ? item[1].trim() : cleanId;
      if (query && !title.toLowerCase().includes(query) && !cleanId.toLowerCase().includes(query)) {
        continue;
      }
      out.push({
        id: cleanId,
        title,
        url: `${base}/app/${cleanId}`,
        pinned,
        active: false,
      });
      if (out.length >= limit) break;
    }
  };

  // Pinned uses standard filter [1, null, 1]; recent uses unpartitioned filter (field 10 = 1)
  // matching Gemini Web's loadInitialConversationsHistoryUnpartitionedEffectObs so all
  // model/agent/research conversations shown in the sidebar are returned.
  const buildListFilter = (pinnedFlag) =>
    pinnedFlag === 1
      ? [1, null, 1]
      : [0, null, 1, null, null, null, null, null, null, 1];

  // Page 1: fetch pinned + first page of recent together
  const firstParts = await batchExecute(authSlot, [
    { rpcid: "MaZiqc", payload: JSON.stringify([pageSize, null, buildListFilter(1)]), identifier: "pinned" },
    { rpcid: "MaZiqc", payload: JSON.stringify([pageSize, null, buildListFilter(0)]), identifier: "recent" },
  ]);

  let pinnedCursor = null;
  let recentCursor = null;
  for (const part of firstParts) {
    if (part.rpcid !== "MaZiqc") continue;
    const pinned = part.identifier === "pinned";
    const list = Array.isArray(part.body?.[2]) ? part.body[2] : [];
    appendItems(list, pinned);
    const nextCursor = typeof part.body?.[1] === "string" && part.body[1].trim() ? part.body[1].trim() : null;
    if (pinned) pinnedCursor = nextCursor;
    else recentCursor = nextCursor;
    if (out.length >= limit) break;
  }

  // Follow pagination cursors (body[1]) when Google returns a partial page or when limit/query needs more pages
  const drainCursor = async (initialCursor, filterType, identifier, pinned) => {
    let cursor = initialCursor;
    const seenCursors = new Set();
    let pages = 0;
    const MAX_EXTRA_PAGES = 15;
    while (cursor && out.length < limit && pages < MAX_EXTRA_PAGES) {
      if (seenCursors.has(cursor)) break;
      seenCursors.add(cursor);
      pages += 1;
      const parts = await batchExecute(authSlot, [
        { rpcid: "MaZiqc", payload: JSON.stringify([pageSize, cursor, buildListFilter(filterType)]), identifier },
      ]);
      const part = parts.find((p) => p.rpcid === "MaZiqc" && !p.error);
      if (!part) break;
      const list = Array.isArray(part.body?.[2]) ? part.body[2] : [];
      appendItems(list, pinned);
      cursor = typeof part.body?.[1] === "string" && part.body[1].trim() ? part.body[1].trim() : null;
    }
  };

  if (out.length < limit && pinnedCursor) {
    await drainCursor(pinnedCursor, 1, "pinned", true);
  }
  if (out.length < limit && recentCursor) {
    await drainCursor(recentCursor, 0, "recent", false);
  }

  return out;
}

function normalizeConversationId(raw) {
  if (typeof raw !== "string") return null;
  const id = raw.trim().replace(/^c_/, "");
  return /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id) ? id : null;
}

function toWireConversationId(raw) {
  const id = normalizeConversationId(raw);
  return id ? `c_${id}` : null;
}

async function fastDeleteConversations({ conversationIds, authUser } = {}) {
  const ids = [...new Set((Array.isArray(conversationIds) ? conversationIds : [])
    .map(normalizeConversationId).filter(Boolean))];
  const deleted = [];
  const failed = [];
  const notFound = [];
  if (ids.length === 0) return { deleted, failed };

  const authSlot = await resolveEffectiveAuthSlot({ authUser });
  const deleteOne = async (id) => {
    const rpc = {
      rpcid: "GzXR5e",
      payload: JSON.stringify([toWireConversationId(id)]),
      identifier: "generic",
    };
    let parts;
    try {
      parts = await batchExecute(authSlot, [rpc]);
    } catch (err) {
      failed.push({ id, error: String(err.message ?? err) });
      return;
    }
    const matches = parts.filter((part) => part.rpcid === "GzXR5e" || part.identifier === "generic");
    const errPart = matches.find((part) => part.error) ?? parts.find((part) => part.error);
    const error = errPart?.error;
    const errorCode = errPart?.errorCode;
    const success = matches.some((part) => part.rpcid === "GzXR5e" && !part.error);
    const isNotFound =
      errorCode === 5 ||
      Boolean(error && /already[ _-]deleted|not[ _-]found/i.test(error));
    if (success && !error) {
      deleted.push(id);
    } else if (isNotFound) {
      deleted.push(id);
      notFound.push(id);
    } else {
      failed.push({ id, error: error || "No matching GzXR5e response." });
    }
  };

  // Run single-RPC GzXR5e calls (matching Gemini Web UI wire format) with bounded concurrency
  // so one bad ID or Boq batch limit can never HTTP-400 the entire delete batch.
  const CONCURRENCY = 4;
  for (let i = 0; i < ids.length; i += CONCURRENCY) {
    await Promise.all(ids.slice(i, i + CONCURRENCY).map(deleteOne));
  }
  return { deleted, failed, ...(notFound.length > 0 ? { notFound } : {}) };
}

async function fastGetArtifact(params = {}) {
  const artifactId = typeof params.artifactId === "string" ? params.artifactId.trim() : "";
  if (!artifactId) throw new Error("artifactId must be non-empty.");
  const authSlot = await resolveEffectiveAuthSlot(params);
  const parts = await batchExecute(authSlot, [
    { rpcid: "vCj0tc", payload: JSON.stringify([artifactId]), identifier: "generic" },
  ]);
  const part = parts.find((p) => p.rpcid === "vCj0tc" && !p.error);
  if (!part?.body) {
    const errPart = parts.find((p) => p.error);
    throw new Error(errPart?.error || `vCj0tc returned no artifact for "${artifactId}".`);
  }
  const parsed = extractArtifactFromUu(part.body);
  return parsed || { artifactId, kind: "unknown", title: "", text: "" };
}

function parseConversationTurnFromHnvqhb(rawTurn, includeThoughts = false) {
  if (!Array.isArray(rawTurn)) return null;
  // _.qJ: [0]=convIdWrap, [1]=parentIds, [2]=_.D6d request, [3]=_.L3d response
  const reqObj = Array.isArray(rawTurn[2]) ? rawTurn[2] : null;
  const userText =
    (typeof reqObj?.[0]?.[0] === "string" ? reqObj[0][0] : "") ||
    (Array.isArray(reqObj?.[0]?.[0]) && typeof reqObj[0][0][0] === "string" ? reqObj[0][0][0] : "") ||
    "";
  const resObj = Array.isArray(rawTurn[3]) ? rawTurn[3] : null;
  const rid =
    (typeof rawTurn[0]?.[1] === "string" && rawTurn[0][1]) ||
    (typeof resObj?.[0]?.[0] === "string" && resObj[0][0]) ||
    null;

  // Candidates live in resObj[0] (array of candidate arrays, matching StreamGenerate inner[4])
  const candidates = Array.isArray(resObj?.[0])
    ? resObj[0]
    : Array.isArray(resObj) && Array.isArray(resObj[0])
      ? resObj[0]
      : [];

  let rcid = null;
  let bestText = "";
  let bestThoughts = "";
  let sources = [];
  let images = [];
  let researchPlan = null;
  let artifacts = [];

  for (const cand of candidates) {
    if (!Array.isArray(cand)) continue;
    if (typeof cand[0] === "string" && cand[0].startsWith("rc_")) rcid = cand[0];
    if (Array.isArray(cand[1])) {
      for (const t of cand[1]) {
        if (typeof t === "string" && t.trim().length > bestText.length) bestText = t;
      }
    }
    const thoughtNode = cand[37]?.[0]?.[0];
    if (typeof thoughtNode === "string" && thoughtNode.length > bestThoughts.length) {
      bestThoughts = thoughtNode;
    }
    const candSources = extractRichSourcesFromCandidate(cand);
    if (candSources.length > sources.length) sources = candSources;
    const candImages = extractRichGeneratedImagesFromCandidate(cand);
    if (candImages.length > images.length) images = candImages;
    const candPlan = extractDeepResearchPlanFromCandidate(cand);
    if (candPlan) researchPlan = candPlan;
    const candArtifacts = extractArtifactsFromCandidate(cand);
    if (candArtifacts.length > 0) artifacts = artifacts.concat(candArtifacts);
  }

  const cleanText = bestText.replace(FAST_ARTIFACTS_URL_RE, "").trim();
  const drArtifact = artifacts.find((a) => a.kind === "deep_research" && a.text?.trim());
  const canvasArtifact = artifacts.find((a) => (a.kind === "doc" || a.kind === "code") && a.text?.trim());
  const primaryText = drArtifact?.text?.trim() || canvasArtifact?.text?.trim() || cleanText;
  const artifactSources = artifacts.flatMap((a) => a.sources || []);
  const mergedSources = extractMarkdownLinksAsSources(
    primaryText,
    mergeUniqueSources(sources, artifactSources),
  );

  return {
    userText: String(userText || "").trim(),
    assistantMarkdown: primaryText,
    assistantPlainText: primaryText,
    rawReplyText: cleanText,
    ...(includeThoughts && bestThoughts.trim() ? { thoughts: bestThoughts.trim() } : {}),
    sources: mergedSources,
    images,
    artifacts,
    ...(canvasArtifact
      ? {
          canvas: {
            title: canvasArtifact.title,
            content: canvasArtifact.text,
            ...(canvasArtifact.language ? { language: canvasArtifact.language } : {}),
          },
        }
      : {}),
    ...(researchPlan ? { researchPlan } : {}),
    rid,
    rcid,
  };
}

async function hydrateArtifactsIfNeeded(authSlot, artifacts) {
  if (!Array.isArray(artifacts) || artifacts.length === 0) return artifacts || [];
  const hydrated = [];
  for (const art of artifacts) {
    if (art && art.artifactId && (!art.text || art.text.trim().length === 0)) {
      try {
        const fetched = await fastGetArtifact({ artifactId: art.artifactId, authUser: String(authSlot) });
        if (fetched && fetched.text && fetched.text.trim().length > 0) {
          hydrated.push({
            ...art,
            ...fetched,
            kind: fetched.kind !== "unknown" ? fetched.kind : art.kind,
            title: fetched.title || art.title,
            sources: mergeUniqueSources(art.sources, fetched.sources),
          });
          continue;
        }
      } catch {
        // Keep unhydrated artifact metadata
      }
    }
    hydrated.push(art);
  }
  return hydrated;
}

async function applyHydratedArtifactsToTarget(authSlot, target, { isConversationTurn = false, includeCanvas = true } = {}) {
  if (!Array.isArray(target.artifacts) || target.artifacts.length === 0) return;
  target.artifacts = await hydrateArtifactsIfNeeded(authSlot, target.artifacts);
  const drArt = target.artifacts.find((a) => a.kind === "deep_research" && a.text?.trim());
  if (drArt?.text?.trim()) {
    const cleanDr = drArt.text.trim();
    if (isConversationTurn) {
      target.assistantMarkdown = cleanDr;
      target.assistantPlainText = cleanDr;
    } else {
      target.text = cleanDr;
    }
    target.sources = extractMarkdownLinksAsSources(cleanDr, mergeUniqueSources(target.sources, drArt.sources));
  }
  if (includeCanvas) {
    const canvasArt = target.artifacts.find((a) => (a.kind === "doc" || a.kind === "code") && a.text?.trim());
    if (canvasArt?.text?.trim()) {
      target.canvas = {
        title: canvasArt.title,
        content: canvasArt.text,
        ...(canvasArt.language ? { language: canvasArt.language } : {}),
      };
      if (!isConversationTurn && !target.text?.trim()) {
        target.text = canvasArt.text.trim();
      }
    }
  }
}

async function fastGetConversation(params = {}) {
  const cleanCid = normalizeConversationId(params.conversationId);
  if (!cleanCid) throw new Error("conversationId must be a valid conversation ID.");
  const authSlot = await resolveEffectiveAuthSlot(params);
  const lastNTurns = Math.min(100, Math.max(1, Number(params.lastNTurns) || 10));
  const includeThoughts = Boolean(params.includeThoughts);
  const base = authSlot > 0 ? `https://gemini.google.com/u/${authSlot}` : "https://gemini.google.com";

  // _.sUb: [wireCid, pageSize, pageToken, requestSource=1, theme=[0], clientCapabilities=[4]]
  const payload = JSON.stringify([toWireConversationId(cleanCid), lastNTurns, null, 1, [0], [4]]);
  const parts = await batchExecute(authSlot, [{ rpcid: "hNvQHb", payload, identifier: "generic" }]);
  const errPart = parts.find((p) => p.rpcid === "hNvQHb" && p.error) || parts.find((p) => p.error);
  const okPart = parts.find((p) => p.rpcid === "hNvQHb" && !p.error);
  if (!okPart?.body) {
    const errMsg = errPart?.error || "hNvQHb returned no conversation payload.";
    if (errPart?.errorCode === 5 || /not[ _-]found/i.test(errMsg)) {
      throw new Error(`CONVERSATION_NOT_FOUND: Conversation "${cleanCid}" does not exist or was deleted on Gemini Web.`);
    }
    throw new Error(`FAST_GET_CONVERSATION_FAILED: ${errMsg}`);
  }

  const body = okPart.body;
  const rawTurns = Array.isArray(body?.[0]) ? body[0] : [];
  const convStatusState = typeof body?.[4]?.[0] === "number" ? body[4][0] : 0;
  const inProgress = convStatusState === 2;
  const rawMetaTitle = typeof body?.[3]?.[0] === "string" ? body[3][0].trim() : null;

  // hNvQHb returns turns newest-first in Gemini Web; normalize to chronological (oldest -> newest)
  const orderedRaw = [...rawTurns].reverse();
  const parsedTurns = [];
  for (let i = 0; i < orderedRaw.length; i++) {
    const parsed = parseConversationTurnFromHnvqhb(orderedRaw[i], includeThoughts);
    if (!parsed) continue;
    // Hydrate latest turn artifacts if text was deferred behind artifactId
    if (i === orderedRaw.length - 1 && parsed.artifacts.length > 0) {
      await applyHydratedArtifactsToTarget(authSlot, parsed, { isConversationTurn: true });
    }
    parsedTurns.push({ index: parsedTurns.length, ...parsed });
  }

  const sliced = parsedTurns.slice(-lastNTurns).map((t, idx) => ({ ...t, index: idx }));
  return {
    conversationId: cleanCid,
    url: `${base}/app/${cleanCid}`,
    title: rawMetaTitle || null,
    inProgress,
    convStatusState,
    turns: sliced,
    ...(params.includeRawSample ? { rawTurnCount: rawTurns.length, rawSample: rawTurns[0] ?? null } : {}),
  };
}

async function fastGenerate(params = {}, emitProgress = null, rpcController = null) {
  const prompt = typeof params.prompt === "string" ? params.prompt : "";
  if (!prompt.trim()) throw new Error("Prompt must be non-empty.");
  const authSlot = await resolveEffectiveAuthSlot(params);
  const feature =
    params.feature === "deep_research" ||
    params.feature === "canvas" ||
    params.feature === "create_image"
      ? params.feature
      : "default";
  const featureModeNum = FAST_FEATURE_MODE[feature] || 0;
  const requiresSessionFeature = feature === "deep_research" || feature === "canvas";
  const temporary = requiresSessionFeature ? false : params.temporary !== false;
  const deferTemporaryDelete = Boolean(params.deferTemporaryDelete);
  const researchPlanAction = params.researchPlanAction === "pause" ? "pause" : "auto_confirm";
  const isConfirmingPlan = Boolean(params.confirmResearchPlan);
  const effectiveModel =
    !params.model || /^(?:auto|gemini-auto)$/i.test(String(params.model).trim())
      ? feature === "create_image"
        ? "Neon"
        : "Carbon"
      : params.model;
  const startedAt = Date.now();
  const gemId = typeof params.gemId === "string" && params.gemId.trim() ? params.gemId.trim() : null;
  const notebookAttachments = Array.isArray(params.notebookIds)
    ? params.notebookIds
        .map((n) => (typeof n === "string" ? n.trim() : String(n?.id || "").trim()))
        .filter(Boolean)
    : [];
  const base = authSlot > 0 ? `https://gemini.google.com/u/${authSlot}` : "https://gemini.google.com";
  const jobKey = typeof params.jobId === "string" && params.jobId.trim() ? params.jobId.trim() : null;
  const jobController = rpcController ?? (typeof AbortController !== "undefined" ? new AbortController() : null);
  if (jobKey && jobController) activeFastControllers.set(jobKey, jobController);

  const isFollowUp = Boolean(!temporary && params.conversationId && params.responseId && params.choiceId);
  const normFollowUpCid = isFollowUp ? toWireConversationId(params.conversationId) : "";
  const orphanIds = new Set();
  const deleteOne = async (id) => {
    try {
      const result = await fastDeleteConversations({ conversationIds: [id], authUser: String(authSlot) });
      return result.deleted.includes(id) ? null : result.failed[0]?.error || "Delete was not confirmed.";
    } catch (err) {
      return String(err.message ?? err);
    }
  };
  let streamState;
  let activeCid = normalizeConversationId(params.conversationId) || null;
  const abortableSleep = (ms) =>
    new Promise((resolve) => {
      if (jobController?.signal.aborted) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        jobController?.signal?.removeEventListener?.("abort", onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      jobController?.signal?.addEventListener?.("abort", onAbort, { once: true });
    });

  try {
    if (isFollowUp && !normFollowUpCid) throw new Error("CURSOR_STALE: Invalid conversation ID.");
    if (jobController?.signal.aborted) {
      throw new Error("FAST_CANCELLED: Fast generation cancelled by caller.");
    }
    const cachedSlotModels = await warmDynamicModelCache(
      authSlot,
      3_000,
      jobController?.signal ?? null,
    );
    if (jobController?.signal.aborted) {
      throw new Error("FAST_CANCELLED: Fast generation cancelled by caller.");
    }
    const mc = resolveFastModelConfig(effectiveModel, cachedSlotModels?.hexByTier ?? null);
    const defaultTimeoutMs =
      feature === "deep_research" ? 600_000 : mc.mode === 8 ? 420_000 : 180_000;
    const timeoutMs = Math.min(7_200_000, Math.max(10_000, Number(params.timeoutMs) || defaultTimeoutMs));
    // Honor caller's exact timeoutMs (never silently inflate 180s to 360s).
    const hardTimeoutMs = timeoutMs;
    const deadline = startedAt + hardTimeoutMs;

    const rawFiles = Array.isArray(params.files) ? params.files : [];
    let uploadedAttachments = [];
    if (rawFiles.length > 0) {
      const uploadController = typeof AbortController !== "undefined" ? new AbortController() : null;
      const onJobAbort = () => uploadController?.abort();
      if (jobController?.signal) {
        if (jobController.signal.aborted) uploadController?.abort();
        else if (typeof jobController.signal.addEventListener === "function") {
          jobController.signal.addEventListener("abort", onJobAbort, { once: true });
        }
      }
      try {
        const results = new Array(rawFiles.length);
        let nextIdx = 0;
        const workerCount = Math.min(FAST_UPLOAD_CONCURRENCY, rawFiles.length);
        const runWorker = async () => {
          while (nextIdx < rawFiles.length) {
            if (jobController?.signal.aborted) return;
            const idx = nextIdx++;
            const uploaded = await uploadFastAttachment(
              authSlot,
              rawFiles[idx],
              Math.max(5_000, deadline - Date.now()),
              uploadController?.signal ?? null,
              () => emitProgress?.({ stage: "uploading", elapsedMs: Date.now() - startedAt }),
            );
            results[idx] = uploaded;
            emitProgress?.({ stage: "uploading", elapsedMs: Date.now() - startedAt });
          }
        };
        await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
        if (jobController?.signal.aborted) {
          throw new Error("FAST_CANCELLED: Fast generation cancelled during attachment upload.");
        }
        uploadedAttachments = results;
      } catch (err) {
        if (jobController?.signal.aborted) {
          throw new Error("FAST_CANCELLED: Fast generation cancelled during attachment upload.");
        }
        throw err;
      } finally {
        if (jobController?.signal && typeof jobController.signal.removeEventListener === "function") {
          jobController.signal.removeEventListener("abort", onJobAbort);
        }
      }
    }

    // Check cached/persisted tier (and warm once on cold start for Auto/Hydrogen) so paid/Ultra
    // accounts ALWAYS get inner[49]=40 no-hang slot even right after Chrome restart or extension reload.
    let tier = usageCache.get(String(authSlot))?.snapshot?.subscriptionTier;
    if (!tier && mc.mode !== 8 && mc.mode !== 3) {
      for (const area of [chrome.storage?.session, chrome.storage?.local]) {
        if (tier || !area?.get) continue;
        const storedTier = await area.get(["subscriptionTierBySlot"]).catch(() => ({}));
        tier = storedTier?.subscriptionTierBySlot?.[String(authSlot)];
      }
      if (!tier && (mc.mode === 1 || mc.mode === 6) && mc.think === 1) {
        const abortWarm = jobController?.signal
          ? new Promise((r) => {
              if (jobController.signal.aborted) r(null);
              else jobController.signal.addEventListener?.("abort", () => r(null), { once: true });
            })
          : null;
        const warmed = await Promise.race([
          fetchGeminiUsage({ authUser: String(authSlot) }).catch(() => null),
          new Promise((r) => setTimeout(() => r(null), 2_500)),
          ...(abortWarm ? [abortWarm] : []),
        ]);
        if (jobController?.signal.aborted) {
          throw new Error("FAST_CANCELLED: Fast generation cancelled by caller.");
        }
        tier = warmed?.subscriptionTier ?? usageCache.get(String(authSlot))?.snapshot?.subscriptionTier;
      }
    }
    const isPaid = Boolean(
      mc.mode === 8 ||
        mc.mode === 3 ||
        (tier
          ? !/FREE|TIER0|TIER1|UNSPECIFIED/i.test(String(tier))
          : inferPaidFromModelCache(authSlot)),
    );

    const runStreamTurn = async ({
      turnPrompt,
      turnFollowUp,
      turnFiles,
      turnFeatureMode,
      allowEmptyWithPlanOrArtifact = false,
      turnIdleTimeoutCapMs = 120_000,
    }) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        if (jobController?.signal.aborted) {
          throw new Error("FAST_CANCELLED: Fast generation cancelled by caller.");
        }
        const remainingHardMs = Math.max(5_000, deadline - Date.now());
        const tokens = await fetchAppBootstrapTokens(authSlot, attempt > 0);
        if (jobController?.signal.aborted) {
          throw new Error("FAST_CANCELLED: Fast generation cancelled by caller.");
        }
        const reqUUID = typeof crypto?.randomUUID === "function" ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
        const hdrUUID = typeof crypto?.randomUUID === "function" ? crypto.randomUUID() : `${Date.now()}-${Math.random()}-h`;
        const inner = new Array(FAST_INNER_SLOTS).fill(null);
        const uploadedEntries = turnFiles.map((u) => [[u.uploadPath, 1], u.name]);
        // NotebookLM attachment wire shape per _.XAe: _.av field 2 (idx 1)=name, field 12 (idx 11)=[[notebookId]]
        const notebookEntries =
          !turnFollowUp && notebookAttachments.length > 0
            ? notebookAttachments.map((nbId) => [null, nbId, ...new Array(9).fill(null), [[nbId]]])
            : [];
        const combinedAttachments = [...uploadedEntries, ...notebookEntries];
        const fileSlot = combinedAttachments.length > 0 ? combinedAttachments : null;
        inner[0] = [turnPrompt, 0, null, fileSlot, null, null, 0];
        inner[1] = ["en"];
        inner[2] = turnFollowUp
          ? [turnFollowUp.wireCid, String(turnFollowUp.rid), String(turnFollowUp.rcid), null, null, null, null, null, null, ""]
          : ["", "", "", null, null, null, null, null, null, ""];
        inner[6] = [0];
        inner[7] = 1;
        inner[10] = 1;
        inner[11] = 0;
        inner[17] = [[0]];
        inner[18] = 0;
        if (gemId) inner[GEM_FLAG_INDEX] = gemId;
        inner[27] = 1;
        inner[30] = [4];
        inner[41] = [1];
        if (
          temporary &&
          feature !== "create_image" &&
          !turnFollowUp &&
          (turnFiles.length === 0 || !deferTemporaryDelete)
        ) {
          inner[45] = 1;
        }
        inner[53] = 0;
        inner[59] = reqUUID;
        inner[61] = [];
        inner[68] = 1;
        inner[79] = mc.mode;
        inner[80] = mc.think;
        inner[91] = 0;
        inner[96] = mc.think !== 1 ? 1 : 0;

        if (turnFeatureMode === FAST_FEATURE_MODE.deep_research) {
          // Exact wire fields captured from Gemini Web Deep Research:
          // inner[30]=client capabilities, inner[54]=vBe Web Search source, inner[55]=CBe source selector
          inner[6] = [1];
          inner[30] = [4, 27, 28, 16, 19, 12];
          inner[49] = FAST_FEATURE_MODE.deep_research;
          inner[54] = [[[[[1]]]]];
          inner[55] = [[1]];
          inner[68] = 2;
          inner[91] = 1;
          inner[96] = 0;
          inner[98] = 1;
        } else if (turnFeatureMode) {
          // Dedicated feature modes (Canvas=2, Create Image=14)
          inner[6] = [1];
          inner[30] = [4, 27, 28, 16, 19, 12];
          inner[49] = turnFeatureMode;
          inner[68] = 2;
          inner[91] = 1;
          inner[96] = 0;
          inner[98] = 1;
        } else if (mc.mode === 8) {
          inner[6] = [1];
          inner[30] = [];
          inner[49] = FAST_FEATURE_MODE.remy;
          inner[68] = 2;
          inner[83] = 1;
          inner[91] = 1;
          inner[96] = 1;
          inner[98] = 1;
        } else if (mc.mode === 3 || (isPaid && (mc.mode === 1 || mc.mode === 6) && mc.think === 1)) {
          inner[49] = FAST_FEATURE_MODE.remy;
        }

        const outerJson = JSON.stringify([null, JSON.stringify(inner)]);
        const form = new URLSearchParams({ "f.req": outerJson, at: tokens.xsrf });
        const reqId = nextFastReqId();
        const endpoint = `${base}/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate?bl=${encodeURIComponent(tokens.bl)}&hl=en&_reqid=${reqId}&rt=c`;
        // Field 8 (index 7) of x-goog-ext-525001261-jspb is _.wic(a, isTemporaryChat)
        const headerTempFlag =
          temporary && !turnFollowUp && !turnFeatureMode && turnFiles.length === 0 ? 1 : 0;
        const modelHeader = turnFeatureMode
          ? `[1,null,null,null,"${mc.hexId}",null,"en",0,[4,33,22,5,6,8,16,19,20,38],null,null,1,null,null,${mc.mode},${mc.think},"${hdrUUID}",${JSON.stringify([tokens.bl])}]`
          : `[1,null,null,null,"${mc.hexId}",null,null,${headerTempFlag},[4,5,6,8],null,null,1,null,null,${mc.mode},${mc.think},"${hdrUUID}"]`;

        const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
        const onJobAbort = () =>
          controller?.abort(new Error("FAST_CANCELLED: Fast generation cancelled by caller."));
        if (jobController?.signal) {
          if (jobController.signal.aborted) onJobAbort();
          else if (typeof jobController.signal.addEventListener === "function") {
            jobController.signal.addEventListener("abort", onJobAbort, { once: true });
          }
        }
        const idleTimeoutMs = Math.min(turnIdleTimeoutCapMs, Math.max(90_000, timeoutMs), remainingHardMs);
        const timer = controller
          ? setTimeout(
              () =>
                controller.abort(
                  new Error(`FAST_TIMEOUT: StreamGenerate exceeded timeoutMs (${timeoutMs}ms).`),
                ),
              remainingHardMs,
            )
          : null;
        let firstByteTimer = controller
          ? setTimeout(
              () =>
                controller.abort(
                  new Error(
                    `FAST_TIMEOUT: StreamGenerate received no response headers after ${idleTimeoutMs}ms.`,
                  ),
                ),
              idleTimeoutMs,
            )
          : null;
        let waitingHeartbeat =
          emitProgress && typeof setInterval === "function"
            ? setInterval(() => {
                emitProgress({
                  stage: "requesting",
                  elapsedMs: Date.now() - startedAt,
                  keepalive: true,
                });
              }, 20_000)
            : null;
        let res;
        let parsed;
        streamState = createStreamParseState();
        try {
          emitProgress?.({ stage: "requesting", elapsedMs: Date.now() - startedAt });
          res = await fetch(endpoint, {
            method: "POST",
            credentials: "include",
            redirect: "manual",
            headers: {
              Accept: "*/*",
              "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
              "X-Same-Domain": "1",
              "X-Goog-AuthUser": String(authSlot),
              "x-goog-ext-73010989-jspb": "[0]",
              "x-goog-ext-73010990-jspb": "[0,0,0]",
              "x-goog-ext-525001261-jspb": modelHeader,
              "x-goog-ext-525005358-jspb": `["${reqUUID}",1]`,
            },
            body: form.toString(),
            ...(controller ? { signal: controller.signal } : {}),
          });
          if (firstByteTimer) {
            clearTimeout(firstByteTimer);
            firstByteTimer = null;
          }
          if (waitingHeartbeat) {
            clearInterval(waitingHeartbeat);
            waitingHeartbeat = null;
          }
          if (
            res.type === "opaqueredirect" ||
            (res.status >= 300 && res.status < 400) ||
            res.status === 401 ||
            res.status === 403
          ) {
            invalidateAppTokenCache(authSlot);
            throw new Error("NEEDS_LOGIN: Google session expired during StreamGenerate.");
          }
          if (res.status === 429) {
            try {
              await res.body?.cancel?.();
            } catch {
              // ignore
            }
            throw new Error("QUOTA_LIMITED: StreamGenerate returned HTTP 429 (rate limited).");
          }
          parsed = await readAndParseStreamWithIdleTimeout(res, controller, idleTimeoutMs, emitProgress, streamState, String(authSlot));
        } catch (err) {
          if (jobController?.signal.aborted) {
            throw new Error("FAST_CANCELLED: Fast generation cancelled by caller.");
          }
          const abortReason = controller?.signal?.reason;
          const abortReasonMsg =
            abortReason instanceof Error
              ? abortReason.message
              : typeof abortReason === "string" && abortReason
                ? abortReason
                : "";
          if (
            abortReasonMsg ||
            (err && (err.name === "AbortError" || /aborted/i.test(String(err.message || ""))))
          ) {
            const elapsed = Date.now() - startedAt;
            const timeoutMsg = abortReasonMsg.startsWith("FAST_TIMEOUT:")
              ? `${abortReasonMsg} (elapsed ${elapsed}ms)`
              : abortReasonMsg.startsWith("STREAM_IDLE_TIMEOUT:")
                ? `FAST_TIMEOUT: ${abortReasonMsg} (elapsed ${elapsed}ms)`
                : `FAST_TIMEOUT: StreamGenerate aborted after ${elapsed}ms (timeoutMs=${timeoutMs}ms${abortReasonMsg ? `, reason=${abortReasonMsg}` : ""}).`;
            const partialParsed = streamState ? finalizeStreamParseState(streamState) : null;
            if (partialParsed && partialParsed.text && partialParsed.text.trim().length > 0) {
              const partialCid = normalizeConversationId(partialParsed.cid);
              if (partialCid) activeCid = partialCid;
              return {
                ...partialParsed,
                partial: true,
                partialTimeoutReason: timeoutMsg,
              };
            }
            throw new Error(timeoutMsg);
          }
          const errMsg = err instanceof Error ? err.message : String(err);
          const isTransientNetworkError =
            attempt === 0 &&
            !streamState?.cid &&
            (streamState?.totalBytes ?? 0) === 0 &&
            !errMsg.startsWith("NEEDS_LOGIN:") &&
            !errMsg.startsWith("QUOTA_LIMITED:") &&
            /failed to fetch|network|econnreset|socket|load failed|err_connection/i.test(errMsg);
          if (isTransientNetworkError) {
            await new Promise((r) => setTimeout(r, 600));
            continue;
          }
          throw err;
        } finally {
          if (firstByteTimer) clearTimeout(firstByteTimer);
          if (waitingHeartbeat) clearInterval(waitingHeartbeat);
          if (timer) clearTimeout(timer);
          if (jobController?.signal && typeof jobController.signal.removeEventListener === "function") {
            jobController.signal.removeEventListener("abort", onJobAbort);
          }
        }

        const turnCid = normalizeConversationId(parsed.cid);
        if (turnCid) activeCid = turnCid;

        if ((res.status === 400 || parsed.xsrfError || parsed.authError) && attempt === 0) {
          if (!turnFollowUp && turnCid && (temporary || deferTemporaryDelete)) {
            if (!temporary || await deleteOne(turnCid)) orphanIds.add(turnCid);
          }
          invalidateAppTokenCache(authSlot);
          continue;
        }
        if (parsed.quotaError) {
          throw new Error("QUOTA_LIMITED: Gemini Web reported rate limit or quota exhaustion.");
        }
        if (parsed.throttleError) {
          if (attempt === 0 && deadline - Date.now() > 6_000) {
            invalidateAppTokenCache(authSlot);
            await abortableSleep(2_500 + Math.floor(Math.random() * 1_000));
            if (jobController?.signal.aborted) {
              throw new Error("FAST_CANCELLED: Fast generation cancelled during throttle backoff.");
            }
            continue;
          }
          const rpcNote =
            Array.isArray(parsed.rpcErrors) && parsed.rpcErrors.length > 0
              ? ` [${parsed.rpcErrors.join(",")}]`
              : "";
          throw new Error(
            `QUOTA_LIMITED: Gemini Web throttled StreamGenerate (BardErrorInfo 1095 / RESOURCE_EXHAUSTED)${rpcNote}.`,
          );
        }
        if (parsed.authError) {
          invalidateAppTokenCache(authSlot);
          throw new Error("NEEDS_LOGIN: StreamGenerate rejected session (code 7).");
        }
        if (!res.ok) {
          throw new Error(`FAST_PROTOCOL_MISMATCH: StreamGenerate returned HTTP ${res.status}.`);
        }
        const hasContentPayload =
          Boolean(parsed.text) ||
          parsed.generatedImages.length > 0 ||
          Boolean(parsed.researchPlan) ||
          parsed.artifacts.length > 0;
        if (parsed.failureReply && !hasContentPayload) {
          if (turnFollowUp) {
            throw new Error("CURSOR_STALE: Multi-turn StreamGenerate cursor rejected by upstream.");
          }
          if (turnFiles.length > 0) {
            throw new Error("FAST_UPLOAD_FALLBACK: Upstream rejected direct attachment frame.");
          }
          throw new Error("FAST_PROTOCOL_MISMATCH: StreamGenerate returned an upstream failure reply.");
        }
        const hasAnyPayload =
          Boolean(parsed.text) ||
          parsed.generatedImages.length > 0 ||
          parsed.artifacts.length > 0 ||
          (allowEmptyWithPlanOrArtifact && (Boolean(parsed.researchPlan) || Boolean(turnCid)));
        if (!hasAnyPayload) {
          if (attempt === 0 && parsed.totalBytes > 0 && parsed.totalBytes <= 1024) {
            invalidateAppTokenCache(authSlot);
            continue;
          }
          const diagParts = [];
          if (Array.isArray(parsed.rpcErrors) && parsed.rpcErrors.length > 0) {
            diagParts.push(`rpcErrors=${parsed.rpcErrors.join(",")}`);
          }
          if (parsed.rawSample) {
            diagParts.push(`sample=${parsed.rawSample.slice(0, 180)}`);
          }
          const diagSuffix = diagParts.length > 0 ? ` [${diagParts.join("; ")}]` : "";
          if (turnFiles.length > 0) {
            throw new Error(`FAST_UPLOAD_FALLBACK: StreamGenerate returned no content frame (${parsed.totalBytes} bytes)${diagSuffix}.`);
          }
          throw new Error(`FAST_PROTOCOL_MISMATCH: StreamGenerate returned no content frame (${parsed.totalBytes} bytes)${diagSuffix}.`);
        }
        return parsed;
      }
      throw new Error("FAST_PROTOCOL_MISMATCH: StreamGenerate exhausted XSRF retry.");
    };

    let parsed = await runStreamTurn({
      turnPrompt: prompt,
      turnFollowUp: isFollowUp
        ? { wireCid: normFollowUpCid, rid: params.responseId, rcid: params.choiceId }
        : null,
      turnFiles: uploadedAttachments,
      turnFeatureMode: featureModeNum,
      allowEmptyWithPlanOrArtifact: feature === "deep_research" || feature === "canvas",
      turnIdleTimeoutCapMs:
        mc.mode === 8 || timeoutMs > 600_000
          ? 300_000
          : feature === "deep_research"
            ? 240_000
            : 120_000,
    });

    // Hydrate any artifact returned with an ID but deferred text
    if (parsed.artifacts.length > 0) {
      await applyHydratedArtifactsToTarget(authSlot, parsed);
    }

    // Remy async subagent follow-up check: if a default/file turn returned only a short kickoff
    // announcement while Gemini Web's cloud subagent is still running (conv.inProgress === true),
    // poll zero-tab via hNvQHb until the final report is populated (within remaining deadline).
    const remyKickoffRe =
      /已解压|启动并行|正在后台|完成后将汇总|稍后将汇总|并行逐模块|i['’]ve unpacked|starting parallel|launched parallel|running in the background|will summarize once|once finished/i;
    const remyCid = normalizeConversationId(parsed.cid) || activeCid;
    if (
      feature === "default" &&
      remyCid &&
      Date.now() + 8_000 < deadline &&
      ((parsed.text.trim().length > 0 &&
        parsed.text.trim().length < 240 &&
        remyKickoffRe.test(parsed.text)) ||
        (!parsed.text.trim() && parsed.thoughts.trim().length > 0))
    ) {
      let pollIter = 0;
      while (Date.now() + 3_000 < deadline) {
        if (jobController?.signal.aborted) {
          throw new Error("FAST_CANCELLED: Fast generation cancelled during Remy subagent polling.");
        }
        let conv = null;
        try {
          conv = await fastGetConversation({
            conversationId: remyCid,
            lastNTurns: 3,
            includeThoughts: true,
            authUser: String(authSlot),
          });
        } catch {
          break;
        }
        const latestTurn = conv?.turns?.[conv.turns.length - 1];
        const latestText = (latestTurn?.assistantMarkdown || "").trim();
        if (latestText.length > parsed.text.trim().length && !remyKickoffRe.test(latestText)) {
          parsed.text = latestText;
          if (latestTurn?.thoughts) parsed.thoughts = latestTurn.thoughts;
          if (latestTurn?.sources?.length) {
            parsed.sources = mergeUniqueSources(parsed.sources, latestTurn.sources);
          }
          if (latestTurn?.canvas) parsed.canvas = latestTurn.canvas;
          if (latestTurn?.rid) parsed.rid = latestTurn.rid;
          if (latestTurn?.rcid) parsed.rcid = latestTurn.rcid;
          if (!conv?.inProgress) break;
        } else if (!conv?.inProgress) {
          break;
        }
        pollIter += 1;
        emitProgress?.({
          stage: "researching",
          textChars: parsed.text.length,
          thoughtChars: parsed.thoughts.length,
          elapsedMs: Date.now() - startedAt,
          cid: remyCid,
        });
        await abortableSleep(Math.min(pollIter < 4 ? 5_000 : 8_000, Math.max(1_000, deadline - Date.now())));
      }
    }

    // Auto-confirm Action Confirmation Cards ("potentially unsafe" / "Run Command" [Allow])
    // when the user explicitly enabled `autoAllowActionCards` in extension settings.
    const autoAllowEnabled = (await getSettings()).autoAllowActionCards === true;
    if (
      autoAllowEnabled &&
      remyCid &&
      isActionCardText(parsed.text) &&
      Date.now() + 15_000 < deadline
    ) {
      const priorHistoricalRids = new Set();
      for (let allowRound = 0; allowRound < 3 && Date.now() + 10_000 < deadline; allowRound += 1) {
        if (jobController?.signal.aborted) break;
        const preConfirmText = parsed.text;
        emitProgress?.({
          stage: "confirming_action_card",
          elapsedMs: Date.now() - startedAt,
          cid: remyCid,
        });
        const confirmRes = await confirmActionCardInBackgroundTab({
          conversationId: remyCid,
          authUser: String(authSlot),
          signal: jobController?.signal,
        }).catch(() => ({ confirmed: false }));
        if (!confirmRes?.confirmed) break;

        let pollIter = 0;
        let consecutiveErrors = 0;
        let consecutiveIdleUnchanged = 0;
        while (Date.now() + 3_000 < deadline) {
          if (jobController?.signal.aborted) break;
          await abortableSleep(Math.min(pollIter < 4 ? 3_500 : 6_000, Math.max(1_000, deadline - Date.now())));
          if (jobController?.signal.aborted) break;
          let conv = null;
          try {
            conv = await fastGetConversation({
              conversationId: remyCid,
              lastNTurns: 3,
              includeThoughts: true,
              authUser: String(authSlot),
            });
            consecutiveErrors = 0;
          } catch {
            consecutiveErrors += 1;
            if (consecutiveErrors >= 3) break;
            pollIter += 1;
            continue;
          }
          emitProgress?.({
            stage: "polling_after_action_card",
            elapsedMs: Date.now() - startedAt,
            cid: remyCid,
          });
          if (pollIter === 0 && Array.isArray(conv?.turns) && conv.turns.length > 1) {
            for (let i = 0; i < conv.turns.length - 1; i += 1) {
              const histRid = conv.turns[i]?.rid;
              if (histRid && histRid !== parsed.rid) {
                priorHistoricalRids.add(histRid);
              }
            }
          }
          const latestTurn = conv?.turns?.[conv.turns.length - 1];
          if (latestTurn?.rid && priorHistoricalRids.has(latestTurn.rid)) {
            pollIter += 1;
            continue;
          }
          const latestText = (latestTurn?.assistantMarkdown || "").trim();
          if (latestText) {
            parsed.text = latestText;
            if (latestTurn?.thoughts) parsed.thoughts = latestTurn.thoughts;
            if (latestTurn?.sources?.length) {
              parsed.sources = mergeUniqueSources(parsed.sources, latestTurn.sources);
            }
            if (latestTurn?.canvas) parsed.canvas = latestTurn.canvas;
            if (latestTurn?.rid) parsed.rid = latestTurn.rid;
            if (latestTurn?.rcid) parsed.rcid = latestTurn.rcid;
          }
          if (!conv?.inProgress) {
            if (latestText && latestText !== preConfirmText) break;
            consecutiveIdleUnchanged += 1;
            if (consecutiveIdleUnchanged >= 2) break;
          } else {
            consecutiveIdleUnchanged = 0;
          }
          pollIter += 1;
        }
        if (!isActionCardText(parsed.text)) break;
      }
    }

    // Deep Research Plan Confirmation Flow (100% Zero-Tab!)
    let drConfirmedOrExecuting = isConfirmingPlan;
    if (feature === "deep_research" && !isConfirmingPlan && parsed.researchPlan) {
      const hasCompletedDrReport = parsed.artifacts.some((a) => a.kind === "deep_research" && a.text?.trim());
      const planCid = normalizeConversationId(parsed.cid) || activeCid;
      if (!hasCompletedDrReport && planCid && parsed.rid && parsed.rcid) {
        if (researchPlanAction === "pause") {
          const planText = formatResearchPlanMarkdown(parsed.researchPlan, parsed.text);
          const reportedModel = parsed.reportedModel || mc.requestedLabel;
          return {
            text: planText,
            thoughts: parsed.thoughts || undefined,
            awaitingResearchPlan: true,
            researchPlan: parsed.researchPlan,
            confirmQuery: parsed.researchPlan.confirmQuery,
            requestedModel: params.model ? mc.requestedLabel : null,
            reportedModel,
            conversationId: planCid,
            remoteConversationId: planCid,
            authUser: String(authSlot),
            responseId: parsed.rid,
            choiceId: parsed.rcid,
            temporaryActive: false,
            url: `${base}/app/${planCid}`,
          };
        }

        // auto_confirm: immediately confirm the proposed research plan in the same background conversation!
        drConfirmedOrExecuting = true;
        emitProgress?.({ stage: "confirming_research_plan", elapsedMs: Date.now() - startedAt });
        parsed = await runStreamTurn({
          turnPrompt: parsed.researchPlan.confirmQuery || "Start research",
          turnFollowUp: {
            wireCid: toWireConversationId(planCid),
            rid: parsed.rid,
            rcid: parsed.rcid,
          },
          turnFiles: [],
          turnFeatureMode: FAST_FEATURE_MODE.deep_research,
          allowEmptyWithPlanOrArtifact: true,
          turnIdleTimeoutCapMs: 180_000,
        });
        if (parsed.artifacts.length > 0) {
          await applyHydratedArtifactsToTarget(authSlot, parsed, { includeCanvas: false });
        }
      }
    }

    // Fail fast if Deep Research Turn 1 returned neither a plan nor an artifact nor a real report
    const drGenericErrorRe =
      /having a hard time fulfilling|encountered an error doing what you asked|unusually high traffic|at full capacity|something went wrong/i;
    if (
      feature === "deep_research" &&
      !drConfirmedOrExecuting &&
      !parsed.researchPlan &&
      parsed.artifacts.length === 0 &&
      (!parsed.text || parsed.text.trim().length < 80 || drGenericErrorRe.test(parsed.text))
    ) {
      throw new Error(
        `FAST_PROTOCOL_MISMATCH: Deep Research Turn 1 returned no research plan or report (${parsed.totalBytes} bytes).`,
      );
    }

    // Background cloud completion polling for Deep Research:
    // After Turn 2 ("Start research"), Gemini Web returns immediately with an async placeholder
    // ("Great, I'm on it... You can leave this chat in the meantime.") and an artifactId ("im_...").
    // Poll vCj0tc (GetArtifactVersion) + hNvQHb (ListConversationTurns) silently with ZERO tabs
    // until Google's cloud Deep Research agent finishes populating the full report!
    if (feature === "deep_research" && (drConfirmedOrExecuting || parsed.artifacts.length > 0)) {
      const drCid = normalizeConversationId(parsed.cid) || activeCid;
      const findDrArtifact = (arts) =>
        (Array.isArray(arts) ? arts : []).find((a) => a.kind === "deep_research") ||
        (Array.isArray(arts) ? arts : []).find((a) => a.artifactId);
      const hasCompletedDrReport = () =>
        parsed.artifacts.some((a) => a.kind === "deep_research" && a.text && a.text.trim().length > 100);
      const hasPendingDrPlaceholder = () =>
        parsed.artifacts.some((a) => a.artifactId && (!a.text || a.text.trim().length <= 100));
      const looksIncompleteDr =
        !hasCompletedDrReport() &&
        Boolean(drCid) &&
        (hasPendingDrPlaceholder() ||
          !parsed.text ||
          parsed.text.length < 400 ||
          /starting research|i'm on it|you can leave this chat|take up to an hour|researching|working on|i'll get started|开始研究|正在研究/i.test(
            parsed.text,
          ));

      if (looksIncompleteDr && drCid) {
        let drCompleted = false;
        let trackedArtifactId = findDrArtifact(parsed.artifacts)?.artifactId || null;
        let pollIter = 0;
        let lastObservedArtLen = 0;
        let stableReportPolls = 0;
        while (Date.now() < deadline) {
          if (jobController?.signal.aborted) {
            throw new Error("FAST_CANCELLED: Fast generation cancelled during Deep Research polling.");
          }
          emitProgress?.({
            stage: "researching",
            textChars: lastObservedArtLen,
            elapsedMs: Date.now() - startedAt,
          });
          await abortableSleep(Math.min(pollIter < 4 ? 4_000 : 6_000, deadline - Date.now()));
          pollIter += 1;
          if (jobController?.signal.aborted) {
            throw new Error("FAST_CANCELLED: Fast generation cancelled during Deep Research polling.");
          }
          if (Date.now() >= deadline) break;

          // Primary zero-tab check: direct vCj0tc GetArtifactVersion when artifactId is known
          if (trackedArtifactId) {
            try {
              const art = await fastGetArtifact({
                artifactId: trackedArtifactId,
                authUser: String(authSlot),
              });
              const artText = (art?.text || "").trim();
              if (artText.length > 100) {
                parsed.text = artText;
                parsed.artifacts = [art];
                parsed.sources = extractMarkdownLinksAsSources(
                  parsed.text,
                  mergeUniqueSources(parsed.sources, art.sources),
                );
                if (artText.length === lastObservedArtLen) {
                  stableReportPolls += 1;
                  if (stableReportPolls >= 2) {
                    drCompleted = true;
                    break;
                  }
                } else {
                  lastObservedArtLen = artText.length;
                  stableReportPolls = 1;
                }
                continue;
              }
            } catch {
              // Fall through to hNvQHb check
            }
          }

          // Secondary check via hNvQHb (discover artifactId, detect completion/thoughts/sources/errors)
          if (!trackedArtifactId || pollIter % 3 === 0) {
            let conv;
            try {
              conv = await fastGetConversation({
                conversationId: drCid,
                lastNTurns: 5,
                includeThoughts: true,
                authUser: String(authSlot),
              });
            } catch {
              continue;
            }
            const latestTurn = conv.turns?.[conv.turns.length - 1];
            const foundArt = findDrArtifact(latestTurn?.artifacts);
            if (foundArt?.artifactId && !trackedArtifactId) {
              trackedArtifactId = foundArt.artifactId;
            }
            if (foundArt?.text && foundArt.text.trim().length > 100) {
              const artText = foundArt.text.trim();
              parsed.text = artText;
              parsed.artifacts = latestTurn.artifacts;
              parsed.sources = extractMarkdownLinksAsSources(
                parsed.text,
                mergeUniqueSources(parsed.sources, latestTurn.sources, foundArt.sources),
              );
              if (latestTurn.thoughts) parsed.thoughts = latestTurn.thoughts;
              if (latestTurn.rid) parsed.rid = latestTurn.rid;
              if (latestTurn.rcid) parsed.rcid = latestTurn.rcid;
              if (artText.length === lastObservedArtLen) {
                stableReportPolls += 1;
                if (stableReportPolls >= 2) {
                  drCompleted = true;
                  break;
                }
              } else {
                lastObservedArtLen = artText.length;
                stableReportPolls = 1;
              }
            } else if (
              !trackedArtifactId &&
              !conv.inProgress &&
              latestTurn?.assistantMarkdown &&
              latestTurn.assistantMarkdown.length > 400
            ) {
              parsed.text = latestTurn.assistantMarkdown;
              parsed.sources = mergeUniqueSources(parsed.sources, latestTurn.sources);
              drCompleted = true;
              break;
            }
          }
        }
        if (jobController?.signal.aborted) {
          throw new Error("FAST_CANCELLED: Fast generation cancelled during Deep Research polling.");
        }
        if (!drCompleted) {
          const reason = `FAST_TIMEOUT: Deep Research did not finish within ${timeoutMs}ms.`;
          if (lastObservedArtLen <= 100) throw new Error(reason);
          parsed.partial = true;
          parsed.partialTimeoutReason = reason;
        }
      }
    }

    if (
      (feature === "deep_research" || feature === "canvas") &&
      !parsed.canvas &&
      !parsed.artifacts.some((a) => a.text && a.text.trim().length > 100) &&
      /^I (?:seem to be encountering|encountered) an error\b/i.test((parsed.text || "").trim())
    ) {
      throw new Error(`FAST_PROTOCOL_MISMATCH: Gemini rejected ${feature} fast-path request (${parsed.text.trim()}).`);
    }

    const images =
      params.fetchImages && parsed.generatedImages.length > 0
        ? await fetchGeneratedImagesZeroTab(
            parsed.generatedImages,
            jobController?.signal ?? null,
            authSlot,
          )
        : parsed.generatedImages.map((img) => ({
            url: img.url,
            alt: img.alt || undefined,
            width: 0,
            height: 0,
          }));
    if (jobController?.signal.aborted) {
      throw new Error("FAST_CANCELLED: Fast generation cancelled by caller.");
    }

    // A requested label is not evidence of which model answered.
    const reportedModel = parsed.reportedModel || null;
    const modelDowngraded = detectModelDowngrade(mc, parsed.reportedModel);
    const cleanCid = normalizeConversationId(parsed.cid) || activeCid;
    const temporaryDeleteError = temporary && cleanCid && !deferTemporaryDelete
      ? await deleteOne(cleanCid)
      : null;
    if (cleanCid) orphanIds.delete(cleanCid);
    return {
      text: parsed.text,
      thoughts: parsed.thoughts || undefined,
      ...(parsed.sources.length > 0 ? { sources: parsed.sources } : {}),
      ...(parsed.canvas ? { canvas: parsed.canvas } : {}),
      ...(images.length > 0 ? { images } : {}),
      requestedModel: params.model ? mc.requestedLabel : null,
      reportedModel,
      ...(modelDowngraded ? { modelDowngraded: true } : {}),
      conversationId: temporary ? null : cleanCid,
      remoteConversationId: cleanCid,
      authUser: String(authSlot),
      ...(appTokenCache.get(String(authSlot))?.accountIdentity
        ? { accountIdentity: appTokenCache.get(String(authSlot)).accountIdentity }
        : {}),
      ...(temporaryDeleteError ? { temporaryDeleteError } : {}),
      ...(orphanIds.size > 0 ? { orphanConversationIds: [...orphanIds] } : {}),
      responseId: parsed.rid,
      choiceId: parsed.rcid,
      temporaryActive: temporary,
      ...(parsed.partial ? { partial: true, partialTimeoutReason: parsed.partialTimeoutReason } : {}),
      url: temporary || !cleanCid ? `${base}/app` : `${base}/app/${cleanCid}`,
    };
  } catch (err) {
    const cleanCid = normalizeConversationId(streamState?.cid) || activeCid;
    if (!isFollowUp && cleanCid) {
      if (deferTemporaryDelete) {
        // Always delegate disposable cleanup to Node's durable CleanupQueue (handles backend race retries).
        orphanIds.add(cleanCid);
      } else if (temporary) {
        if (await deleteOne(cleanCid)) orphanIds.add(cleanCid);
      } else {
        // Brand-new sessionKey Turn-1 failed/cancelled before upsert -> report cid so Node tracks/cleans it.
        orphanIds.add(cleanCid);
      }
    }
    if (orphanIds.size > 0) {
      const marker = [...orphanIds].map((id) => `[MCP_ORPHAN_CID:${id}]`).join(" ");
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`${message} ${marker} [MCP_ORPHAN_AUTH_USER:${authSlot}]`, { cause: err });
    }
    throw err;
  } finally {
    if (jobKey && activeFastControllers.get(jobKey) === jobController) {
      activeFastControllers.delete(jobKey);
    }
  }
}

async function sleepWithSignal(ms, signal) {
  if (!signal) {
    await new Promise((r) => setTimeout(r, ms));
    return;
  }
  if (signal.aborted) return;
  await new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function trackTempConfirmTab(tabId, add) {
  if (!Number.isInteger(tabId) || !chrome.storage?.session) return;
  try {
    const cur = await chrome.storage.session.get(["tempConfirmTabIds"]).catch(() => ({}));
    const set = new Set(Array.isArray(cur.tempConfirmTabIds) ? cur.tempConfirmTabIds : []);
    if (add) set.add(tabId);
    else set.delete(tabId);
    await chrome.storage.session.set({ tempConfirmTabIds: [...set] }).catch(() => {});
  } catch {
    // ignore
  }
}

async function reapOrphanTempConfirmTabs() {
  if (!chrome.storage?.session || !chrome.tabs?.remove) return;
  try {
    const cur = await chrome.storage.session.get(["tempConfirmTabIds"]).catch(() => ({}));
    const ids = Array.isArray(cur.tempConfirmTabIds)
      ? cur.tempConfirmTabIds.filter((id) => Number.isInteger(id))
      : [];
    if (ids.length === 0) return;
    await chrome.storage.session.set({ tempConfirmTabIds: [] }).catch(() => {});
    for (const id of ids) {
      await chrome.tabs.remove(id).catch(() => {});
    }
  } catch {
    // ignore
  }
}

async function confirmActionCardInBackgroundTab({ conversationId, authUser, signal } = {}) {
  const cid = normalizeConversationId(conversationId);
  if (!cid || typeof chrome === "undefined" || !chrome.tabs?.create) {
    return { confirmed: false, reason: "invalid_conversation_or_no_tabs_api" };
  }
  if (signal?.aborted) {
    return { confirmed: false, reason: "aborted" };
  }
  const slot = authUser !== undefined && authUser !== null && String(authUser).trim() !== ""
    ? String(authUser).trim()
    : "0";
  const base = slot !== "0" ? `https://gemini.google.com/u/${slot}` : "https://gemini.google.com";
  const targetUrl = `${base}/app/${encodeURIComponent(cid)}`;
  let tempTabId = null;
  try {
    const created = await chrome.tabs.create({ url: targetUrl, active: false });
    tempTabId = created?.id ?? null;
    if (!Number.isInteger(tempTabId)) {
      return { confirmed: false, reason: "tab_create_failed" };
    }
    await trackTempConfirmTab(tempTabId, true);
    const waitDeadline = Date.now() + 9_000;
    while (Date.now() < waitDeadline && !signal?.aborted) {
      await sleepWithSignal(900, signal);
      if (signal?.aborted) {
        return { confirmed: false, reason: "aborted" };
      }
      let res = null;
      try {
        res = await chrome.tabs.sendMessage(tempTabId, { action: "confirm_action_card" });
      } catch {
        continue;
      }
      if (res?.blockedByDenylist) {
        return { confirmed: false, blockedByDenylist: true, commandPreview: res.commandPreview || "" };
      }
      if (res?.confirmed) {
        await sleepWithSignal(1_800, signal);
        return {
          confirmed: true,
          buttonLabel: res.buttonLabel || "Allow",
          commandPreview: res.commandPreview || "",
        };
      }
    }
    return { confirmed: false, reason: signal?.aborted ? "aborted" : "card_not_found_timeout" };
  } catch (err) {
    return { confirmed: false, reason: err instanceof Error ? err.message : String(err) };
  } finally {
    if (Number.isInteger(tempTabId)) {
      await chrome.tabs.remove(tempTabId).catch(() => {});
      await trackTempConfirmTab(tempTabId, false);
    }
  }
}

async function handleRpcMethod(method, params, emitProgress = null, rpcController = null) {
  const skipIdleTouch =
    method === "close_managed_tab" ||
    method === "get_usage" ||
    method === "fast_generate" ||
    method === "cancel_fast_generate" ||
    method === "fast_list_models" ||
    method === "fast_list_gems" ||
    method === "fast_list_conversations" ||
    method === "fast_get_conversation" ||
    method === "fast_get_artifact" ||
    method === "fast_delete_conversations";
  const slot = normalizeTabSlot(params?.tabSlot);
  inFlightRpcCount += 1;
  if (!skipIdleTouch) {
    const now = Date.now();
    if (slot !== "default") slotLastActivityMs.set(slot, now);
    await recordRpcActivity(now);
  }
  let touchBeforeDomFallback = false;
  try {
    const out = await dispatchRpcMethod(method, params, emitProgress, rpcController);
    if (
      method === "fast_generate" &&
      (params?.fetchImages || params?.feature === "create_image") &&
      (!Array.isArray(out?.images) || out.images.length === 0)
    ) {
      touchBeforeDomFallback = true;
    }
    return out;
  } catch (err) {
    if (method === "fast_generate") {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        !msg.includes("FAST_CANCELLED:") &&
        !msg.includes("QUOTA_LIMITED:") &&
        !msg.includes("NEEDS_LOGIN:")
      ) {
        touchBeforeDomFallback = true;
      }
    }
    throw err;
  } finally {
    if (!skipIdleTouch || touchBeforeDomFallback) {
      const now = Date.now();
      if (slot !== "default") slotLastActivityMs.set(slot, now);
      await recordRpcActivity(now);
    }
    inFlightRpcCount -= 1;
  }
}

async function dispatchRpcMethod(method, params = {}, emitProgress = null, rpcController = null) {
  const tabSlot = normalizeTabSlot(params.tabSlot);
  switch (method) {
    case "ensure_ready": {
      if (tabSlot === "default" && params.authUser !== undefined) sessionAuthUser = params.authUser;
      let tab = await ensureManagedTab({
        navigateIfNeeded: params.navigateIfNeeded !== false,
        bringToFront: false,
        authUser: params.authUser,
        forceReload: Boolean(params.forceReload),
        tabSlot,
      });
      if (isErrorPageUrl(tab.url || "") && params.forceReload) {
        tab = await resetManagedTab(tabSlot, params.authUser);
      }
      if (isErrorPageUrl(tab.url || "")) {
        throw new Error(`FRONTEND_NOT_LOADED: Gemini page failed to load in Chrome (${tab.url}).`);
      }
      return { tabId: tab.id, url: tab.url || "" };
    }

    case "reset_managed_tab": {
      const tab = await resetManagedTab(tabSlot, params.authUser);
      return { tabId: tab.id, url: tab.url || "" };
    }

    case "close_managed_tab":
      return closeManagedTab(params.tabSlot, Boolean(params.allSlots));
    case "get_usage":
      return fetchGeminiUsage(params);
    case "get_usage_monitor": {
      const explicitSlot =
        params?.authUser !== undefined && String(params.authUser).trim() !== ""
          ? String(params.authUser).trim()
          : undefined;
      return buildUsageMonitorView(explicitSlot);
    }
    case "fast_generate":
      return fastGenerate(params, emitProgress, rpcController);
    case "fast_delete_conversations":
      return fastDeleteConversations(params);
    case "cancel_fast_generate":
      return cancelFastGenerateJob(params.jobId);
    case "fast_list_models":
      return fastListModels(params);
    case "fast_list_gems":
      return fastListGems(params);
    case "fast_list_notebooks":
      return fastListNotebooks(params);
    case "fast_list_tasks":
      return fastListTasks(params);
    case "fast_manage_task":
      return fastManageTask(params);
    case "fast_list_conversations":
      return fastListConversations(params);
    case "fast_get_conversation":
      return fastGetConversation(params);
    case "fast_get_artifact":
      return fastGetArtifact(params);

    case "diag_dom": {
      const tab = await ensureManagedTab({ navigateIfNeeded: true, bringToFront: false, tabSlot, authUser: params.authUser });
      const [probe] = await withBoundedTimeout(
        chrome.scripting.executeScript({
          target: { tabId: tab.id },
          world: "MAIN",
          func: () => {
            const composer = document.querySelector('rich-textarea div.ql-editor[contenteditable="true"]');
            const sendHost = document.querySelector("gem-icon-button.send-button");
            const modeBtn = document.querySelector(
              'input-area-v2 button.input-area-switch, bard-mode-switcher button, [data-test-id="bard-mode-menu-button"]',
            );
            return {
              url: location.href,
              readyState: document.readyState,
              hidden: document.hidden,
              currentModel: (modeBtn?.textContent || "").replace(/\s+/g, " ").trim() || null,
              composerLen: (composer?.innerText || "").trim().length,
              sendClasses: sendHost?.className || null,
              userQueries: document.querySelectorAll("user-query").length,
              modelResponses: document.querySelectorAll("model-response").length,
            };
          },
        }),
        8000,
        "executeScript(diag_dom)",
      );
      return probe?.result ?? null;
    }

    case "inspect_session":
      return inspectManagedTab(false, tabSlot);

    case "poll_turn_state":
      return inspectManagedTab(true, tabSlot);

    case "start_new_chat": {
      const { authUser } = params;
      if (tabSlot === "default" && authUser !== undefined) sessionAuthUser = authUser;
      const tab = await ensureManagedTab({
        navigateIfNeeded: true,
        bringToFront: false,
        authUser,
        tabSlot,
      });
      const slotAuth = tabSlot === "default" ? sessionAuthUser : slotAuthUsers.get(tabSlot);
      const effectiveAuthUser = authUser ?? slotAuth ?? (await getSettings()).authUser;
      const appUrl = buildAppBaseUrl(effectiveAuthUser);
      const request = {
        action: "start_new_chat",
        temporary: Boolean(params.temporary),
        appUrl,
        permitNavigation: true,
      };
      let res = await sendToContentScript(tab, request);
      if (res.freshChatNavigationRequired) {
        const currentTab = await chrome.tabs.get(tab.id);
        const session = await sendToContentScript(currentTab, { action: "inspect_session" });
        if (session.__offOriginGate) {
          return { gateSnapshot: session.__offOriginGate, temporaryActive: false };
        }
        if (session.status === "needs_login" || session.status === "needs_human_verification") {
          return { gateSnapshot: session, temporaryActive: false };
        }
        const freshTab = await navigateManagedTab(currentTab, appUrl);
        res = await sendToContentScript(freshTab, { ...request, afterNavigation: true });
      }
      if (res.__offOriginGate) {
        return { gateSnapshot: res.__offOriginGate, temporaryActive: false };
      }
      return res;
    }

    case "open_conversation": {
      if (tabSlot === "default" && params.authUser !== undefined) sessionAuthUser = params.authUser;
      const tab = await ensureManagedTab({
        navigateIfNeeded: true,
        bringToFront: false,
        authUser: params.authUser,
        tabSlot,
      });
      const targetUrl = params.url;
      const targetId = params.id;
      const currentUrl = tab.url || "";
      if (isGeminiOrigin(currentUrl) && extractConversationId(currentUrl) === targetId) {
        await sendToContentScript(tab, { action: "wait_for_conversation_ready", id: targetId }).catch(() => {});
        return { id: targetId, url: currentUrl };
      }

      // First try SPA navigation via content script
      const spaRes = await sendToContentScript(tab, {
        action: "click_conversation_link",
        id: targetId,
      });
      if (spaRes.__offOriginGate) {
        return { gateSnapshot: spaRes.__offOriginGate };
      }
      let refreshed = await chrome.tabs.get(tab.id);
      if (!spaRes?.navigated || extractConversationId(refreshed.url || "") !== targetId) {
        refreshed = await navigateManagedTab(refreshed, targetUrl);
      }
      const refreshedUrl = refreshed.url || "";
      const offOrigin = classifyOffOriginUrl(refreshedUrl);
      if (offOrigin) {
        return { gateSnapshot: offOrigin };
      }
      if (extractConversationId(refreshedUrl) !== targetId) {
        if (isGeminiOrigin(refreshedUrl) && !extractConversationId(refreshedUrl)) {
          throw new Error(
            `CONVERSATION_NOT_FOUND: Conversation "${targetId}" does not exist or was deleted on Gemini Web (redirected to "${refreshedUrl}").`,
          );
        }
        throw new Error(
          `Failed to confirm navigation to conversation "${targetId}" (active URL: "${refreshedUrl}").`,
        );
      }
      const readyRes = await sendToContentScript(refreshed, { action: "wait_for_conversation_ready", id: targetId }).catch(() => null);
      if (readyRes?.notFound) {
        throw new Error(
          `CONVERSATION_NOT_FOUND: Conversation "${targetId}" does not exist or was deleted on Gemini Web.`,
        );
      }
      return { id: targetId, url: refreshedUrl };
    }

    case "upload_files": {
      const tab = await ensureManagedTab({ navigateIfNeeded: true, bringToFront: false, tabSlot, authUser: params.authUser });
      const offOrigin = classifyOffOriginUrl(tab.pendingUrl || tab.url || "");
      if (offOrigin) {
        return { gateSnapshot: offOrigin };
      }
      await ensureManagedScripts(tab);
      await withBoundedTimeout(
        chrome.scripting.executeScript({
          target: { tabId: tab.id },
          world: "MAIN",
          func: (files) => {
            window.__geminiMcpPendingFiles = Array.isArray(files) ? files : [];
          },
          args: [params.files || []],
        }),
        7000,
        "executeScript(stageUploadFiles)",
      );
      const res = await sendToContentScript(tab, { action: method, ...params });
      if (res.__offOriginGate) {
        return { gateSnapshot: res.__offOriginGate };
      }
      return res;
    }

    case "list_conversations":
    case "list_models":
    case "select_model":
    case "set_feature":
    case "submit_prompt":
    case "confirm_research_plan":
    case "stop_generation":
    case "probe_stream":
    case "extract_raw_turn":
    case "extract_raw_conversation": {
      const tab = await ensureManagedTab({ navigateIfNeeded: true, bringToFront: false, tabSlot, authUser: params.authUser });
      const res = await sendToContentScript(tab, { action: method, ...params });
      if (res.__offOriginGate) {
        return { gateSnapshot: res.__offOriginGate };
      }
      return res;
    }

    case "confirm_action_card": {
      const settings = await getSettings();
      if (settings.autoAllowActionCards !== true) {
        return { confirmed: false, reason: "auto_allow_disabled" };
      }
      return await confirmActionCardInBackgroundTab({
        conversationId: params.conversationId,
        authUser: params.authUser,
        signal: rpcController?.signal,
      });
    }

    case "reload_extension": {
      setTimeout(() => {
        chrome.runtime.reload();
      }, 60);
      return { reloading: true };
    }

    case "capture_screenshot": {
      // Minimal-permission MV3 extension intentionally omits <all_urls>/activeTab
      // so it can never capture the user's personal active tab.
      throw new Error(
        "EXTENSION_SCREENSHOT_UNSUPPORTED: Screenshot capture is disabled in minimal-permission extension mode to guarantee personal tab privacy. Click 'Jump to Gemini Tab' in the extension popup to view it directly, or use Playwright/CDP driver for automated screenshots.",
      );
    }

    default:
      throw new Error(`Unknown extension RPC method: "${method}"`);
  }
}

// --- WebSocket Connection & Mutual HMAC Handshake ---

function scheduleReconnect() {
  if (reconnectTimer) return;
  const baseDelay = Math.min(30_000, 1_000 * Math.pow(2, Math.min(reconnectAttempt, 5)));
  const jitter = Math.floor(Math.random() * 500);
  reconnectAttempt++;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connectBridge();
  }, baseDelay + jitter);
}

function abortSocketFastJobs(ws) {
  for (const controller of socketFastControllers.get(ws) ?? []) {
    controller.abort(new Error("BRIDGE_DISCONNECTED: Extension WebSocket closed while fast job was in flight."));
  }
}

function closeSocket() {
  socketAuthenticated = false;
  if (socket) {
    abortSocketFastJobs(socket);
    try {
      socket.close();
    } catch {
      // ignore
    }
    socket = null;
  }
}

function safeWsSend(targetWs, payload) {
  if (!targetWs || targetWs.readyState !== WebSocket.OPEN) return false;
  try {
    targetWs.send(typeof payload === "string" ? payload : JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

function scheduleOrphanConversationDelete(orphanPayload) {
  void fastDeleteConversations(orphanPayload).catch(() => {});
  if (typeof setTimeout === "function") {
    setTimeout(() => {
      void fastDeleteConversations(orphanPayload).catch(() => {});
    }, 10_000);
  }
}

async function reconnectBridgeFresh() {
  reconnectAttempt = 0;
  closeSocket();
  await connectBridge();
}

function initExtensionAlarmsAndConnect() {
  chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 0.5 });
  void reapOrphanTempConfirmTabs();
  void ensureUsageScanAlarm();
  void connectBridge();
}

function connectBridge() {
  if (connectingPromise) return connectingPromise;
  connectingPromise = connectBridgeInner().finally(() => {
    connectingPromise = null;
  });
  return connectingPromise;
}

async function connectBridgeInner() {
  const settings = await getSettings();
  if (!settings.enabled || !settings.token) {
    closeSocket();
    lastConnectionError = !settings.enabled ? "Paused by user" : "Pairing token not configured";
    await updateBadge("disconnected");
    return;
  }

  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
    const now = Date.now();
    const stuckConnecting = !socketAuthenticated && now - socketCreatedAtMs > 10_000;
    const silentZombie = socketAuthenticated && lastSocketInboundMs > 0 && now - lastSocketInboundMs > 65_000;
    if (!stuckConnecting && !silentZombie) {
      return;
    }
  }
  closeSocket();

  const wsUrl = `ws://127.0.0.1:${settings.port}/gemini-mcp`;
  let ws;
  try {
    ws = new WebSocket(wsUrl);
  } catch (err) {
    lastConnectionError = err instanceof Error ? err.message : String(err);
    await updateBadge("disconnected");
    scheduleReconnect();
    return;
  }

  socket = ws;
  const fastControllers = new Set();
  socketFastControllers.set(ws, fastControllers);
  socketAuthenticated = false;
  socketCreatedAtMs = Date.now();
  lastSocketInboundMs = socketCreatedAtMs;
  let pendingClientNonce = null;
  let pendingServerNonce = null;

  ws.addEventListener("open", () => {
    lastConnectionError = null;
  });

  ws.addEventListener("message", async (event) => {
    if (socket !== ws) return;
    lastSocketInboundMs = Date.now();
    let msg;
    try {
      msg = JSON.parse(String(event.data));
    } catch {
      return;
    }

    // Step 1 of mutual auth: server sends { type: "challenge", serverNonce }
    if (msg.type === "challenge" && typeof msg.serverNonce === "string") {
      pendingServerNonce = msg.serverNonce;
      pendingClientNonce = randomNonceHex(24);
      const clientProof = await hmacSha256Hex(
        settings.token,
        `client-auth:${pendingServerNonce}:${pendingClientNonce}`,
      );
      if (socket !== ws || ws.readyState !== WebSocket.OPEN) return;
      safeWsSend(ws, {
        type: "auth",
        clientNonce: pendingClientNonce,
        proof: clientProof,
        extensionVersion: chrome.runtime.getManifest().version,
      });
      return;
    }

    // Step 2 of mutual auth: server sends { type: "auth_ok", proof }
    if (msg.type === "auth_ok" && typeof msg.proof === "string" && pendingServerNonce && pendingClientNonce) {
      const expectedServerProof = await hmacSha256Hex(
        settings.token,
        `server-auth:${pendingServerNonce}:${pendingClientNonce}`,
      );
      if (socket !== ws || ws.readyState !== WebSocket.OPEN) return;
      if (!timingSafeHexEqual(msg.proof, expectedServerProof)) {
        lastConnectionError = "Server HMAC verification failed";
        try {
          ws.close(4003, "Invalid server proof");
        } catch {
          // ignore
        }
        return;
      }
      socketAuthenticated = true;
      reconnectAttempt = 0;
      lastConnectionError = null;
      await updateBadge("connected");
      const dirtyPrefs = await chrome.storage?.local?.get?.(["primarySlot", "primarySlotDirty"]).catch(() => ({}));
      if (dirtyPrefs?.primarySlotDirty) {
        const rawP = typeof dirtyPrefs.primarySlot === "string" ? dirtyPrefs.primarySlot.trim() : "";
        safeWsSend(ws, { type: "account_prefs", primarySlot: /^\d+$/.test(rawP) ? rawP : null });
        await chrome.storage?.local?.set?.({ primarySlotDirty: false }).catch(() => {});
      }
      void Promise.resolve(recycleIdleManagedTab()).catch(() => {});
      void scanAndStoreUsage({ reason: "connect", forceRefresh: false }).catch(() => {});
      return;
    }

    if (!socketAuthenticated) return;

    // Keepalive ping/pong (resets Chrome 116+ MV3 Service Worker idle timer)
    if (msg.type === "ping") {
      safeWsSend(ws, { type: "pong", ts: msg.ts ?? Date.now() });
      return;
    }

    // Account preference sync from Node MCP daemon (e.g. primarySlot / authUserPool updated via gemini_accounts)
    if (msg.type === "sync_account_prefs") {
      const cur = await chrome.storage?.local?.get?.(["primarySlotDirty"]).catch(() => ({}));
      const patch = {};
      if (msg.primarySlot !== undefined && !cur?.primarySlotDirty) {
        const raw =
          typeof msg.primarySlot === "number" && Number.isInteger(msg.primarySlot) && msg.primarySlot >= 0
            ? String(msg.primarySlot)
            : typeof msg.primarySlot === "string"
              ? msg.primarySlot.trim()
              : "";
        patch.primarySlot = /^\d+$/.test(raw) ? raw : "";
      }
      if (msg.authUserPool !== undefined) {
        patch.authUserPool = normalizeAuthUserPool(msg.authUserPool);
      }
      if (Object.keys(patch).length > 0) {
        await chrome.storage.local.set(patch).catch(() => {});
      }
      return;
    }

    // RPC request from Node MCP server
    if (msg.type === "rpc" && typeof msg.id === "string" && typeof msg.method === "string") {
      const rpcController = msg.method === "fast_generate" ? new AbortController() : null;
      if (rpcController) fastControllers.add(rpcController);
      const emitProgress = (progress) => {
        safeWsSend(ws, { type: "rpc_progress", id: msg.id, progress });
      };
      try {
        const result = await handleRpcMethod(msg.method, msg.params || {}, emitProgress, rpcController);
        const sent = safeWsSend(ws, { type: "rpc_result", id: msg.id, ok: true, result });
        if (
          !sent &&
          msg.method === "fast_generate" &&
          result &&
          typeof result === "object" &&
          result.remoteConversationId &&
          (result.temporaryActive || msg.params?.deferTemporaryDelete)
        ) {
          scheduleOrphanConversationDelete({
            conversationIds: [result.remoteConversationId],
            authUser: result.authUser ?? msg.params?.authUser,
          });
        }
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        const sent = safeWsSend(ws, { type: "rpc_result", id: msg.id, ok: false, error });
        if (!sent && rpcController) {
          const conversationIds = Array.from(error.matchAll(/\[MCP_ORPHAN_CID:([a-zA-Z0-9_-]+)\]/g), (match) => match[1]);
          if (conversationIds.length > 0) {
            const authUser = error.match(/\[MCP_ORPHAN_AUTH_USER:(\d+)\]/)?.[1] ?? msg.params?.authUser;
            scheduleOrphanConversationDelete({ conversationIds, authUser });
          }
        }
      } finally {
        if (rpcController) fastControllers.delete(rpcController);
      }
    }
  });

  ws.addEventListener("close", (ev) => {
    abortSocketFastJobs(ws);
    if (socket !== ws) return;
    socket = null;
    socketAuthenticated = false;
    lastConnectionError = ev.reason || `Disconnected (code ${ev.code})`;
    void updateBadge(ev.code === 4001 || ev.code === 4003 ? "auth_failed" : "disconnected");
    scheduleReconnect();
  });

  ws.addEventListener("error", () => {
    if (socket !== ws) return;
    lastConnectionError = `Unable to reach 127.0.0.1:${settings.port}`;
  });
}

// --- Extension Lifecycle & Popup Messaging ---

chrome.runtime.onInstalled.addListener(initExtensionAlarmsAndConnect);
chrome.runtime.onStartup.addListener(initExtensionAlarmsAndConnect);

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RECONNECT_ALARM) {
    void connectBridge();
    void Promise.resolve(recycleIdleManagedTab()).catch(() => {});
    void maybeRunOverdueUsageScan().catch(() => {});
  } else if (alarm.name === USAGE_SCAN_ALARM) {
    void scanAndStoreUsage({ reason: "alarm", forceRefresh: true }).catch(() => {});
  }
});

chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.status === "loading" || change.discarded) {
    managedScriptsByTabId.delete(tabId);
    if (managedScripts?.tabId === tabId) managedScripts = null;
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  managedScriptsByTabId.delete(tabId);
  if (tabId === activeManagedTabId) {
    void withTabLifecycle(async () => {
      if (tabId === activeManagedTabId) await setManagedTabId(null);
    });
  }
  for (const [slot, id] of slotManagedTabs.entries()) {
    if (id === tabId) {
      void withTabLifecycle(async () => {
        if (slotManagedTabs.get(slot) === tabId) await setManagedTabId(null, slot);
      }, slot);
    }
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    if (message?.type === "popup_get_state") {
      const settings = await getSettings();
      // Non-blocking lookup so popup never hangs behind a slow tab lifecycle navigation
      const tab = await Promise.race([
        findExistingManagedTab().catch(() => null),
        new Promise((resolve) => setTimeout(() => resolve(null), 1500)),
      ]);
      const requestedSlot =
        message.authUser !== undefined && message.authUser !== null && String(message.authUser).trim() !== ""
          ? String(message.authUser).trim()
          : undefined;
      const usageMonitor = await buildUsageMonitorView(requestedSlot);
      const autoMeta = await chrome.storage.local
        .get(["autoAllowCount", "lastAutoAllowPreview", "lastAutoAllowAt"])
        .catch(() => ({}));
      sendResponse({
        connected: socketAuthenticated,
        status: lastStatusSummary,
        error: lastConnectionError,
        settings: {
          enabled: settings.enabled,
          autoAllowActionCards: settings.autoAllowActionCards,
          port: settings.port,
          hasToken: settings.token.length > 0,
          tokenPreview: settings.token ? `${settings.token.slice(0, 6)}...` : "",
          authUser: settings.authUser,
          authUserPool: settings.authUserPool,
          primarySlot: settings.primarySlot,
        },
        autoAllowCount: Number(autoMeta.autoAllowCount) || 0,
        lastAutoAllowPreview: typeof autoMeta.lastAutoAllowPreview === "string" ? autoMeta.lastAutoAllowPreview : "",
        managedTab: tab ? { id: tab.id, url: tab.url || "", title: tab.title || "" } : null,
        usageMonitor,
      });
      return;
    }

    if (message?.type === "popup_set_auto_allow") {
      const enabledFlag = Boolean(message.enabled);
      await chrome.storage.local.set({ autoAllowActionCards: enabledFlag });
      sendResponse({ ok: true, autoAllowActionCards: enabledFlag });
      return;
    }

    if (message?.type === "auto_allow_clicked") {
      autoAllowWriteChain = autoAllowWriteChain
        .then(async () => {
          const prev = await chrome.storage.local.get(["autoAllowCount"]).catch(() => ({}));
          const nextCount = (Number(prev.autoAllowCount) || 0) + 1;
          await chrome.storage.local
            .set({
              autoAllowCount: nextCount,
              lastAutoAllowAt: Date.now(),
              lastAutoAllowPreview: String(message.commandPreview || "").slice(0, 180),
            })
            .catch(() => {});
          return nextCount;
        })
        .catch(() => 0);
      const nextCount = await autoAllowWriteChain;
      sendResponse({ ok: true, autoAllowCount: nextCount });
      return;
    }

    if (message?.type === "auto_allow_blocked") {
      sendResponse({ ok: true, blocked: true });
      return;
    }

    if (message?.type === "popup_set_primary_slot") {
      const raw = typeof message.primarySlot === "string" ? message.primarySlot.trim() : "";
      if (raw && !/^\d+$/.test(raw)) {
        sendResponse({ ok: false, error: "Invalid primary slot." });
        return;
      }
      const sent =
        Boolean(socket && socketAuthenticated && socket.readyState === WebSocket.OPEN) &&
        safeWsSend(socket, { type: "account_prefs", primarySlot: raw || null });
      await chrome.storage.local.set({ primarySlot: raw, primarySlotDirty: !sent });
      const viewSlot =
        message.viewSlot !== undefined && message.viewSlot !== null && String(message.viewSlot).trim() !== ""
          ? String(message.viewSlot).trim()
          : undefined;
      const usageMonitor = await buildUsageMonitorView(viewSlot);
      sendResponse({
        ok: true,
        primarySlot: raw || null,
        routingMode: raw ? "primary" : "quota_proportional",
        usageMonitor,
      });
      return;
    }

    if (message?.type === "popup_scan_usage") {
      const explicitAuthUser =
        message.authUser !== undefined && message.authUser !== null && String(message.authUser).trim() !== ""
          ? String(message.authUser).trim()
          : undefined;
      const scanAll = Boolean(message.scanAll);
      const snapshot = await scanAndStoreUsage({
        ...(explicitAuthUser !== undefined ? { authUser: explicitAuthUser } : {}),
        ...(scanAll ? { scanAll: true } : {}),
        forceRefresh: message.forceRefresh !== false,
        reason: message.reason || "manual",
      });
      const viewSlot =
        explicitAuthUser !== undefined && (!scanAll || snapshot?.authSlot === explicitAuthUser)
          ? explicitAuthUser
          : undefined;
      const usageMonitor = await buildUsageMonitorView(viewSlot);
      sendResponse({
        ok: Boolean(snapshot?.ok),
        error: snapshot?.ok ? null : snapshot?.error || "Unable to fetch usage.",
        usageMonitor,
      });
      return;
    }

    if (message?.type === "popup_save_settings") {
      const next = {
        enabled: Boolean(message.enabled),
        ...(message.autoAllowActionCards !== undefined
          ? { autoAllowActionCards: Boolean(message.autoAllowActionCards) }
          : {}),
        port: Number.parseInt(String(message.port), 10) || DEFAULT_SETTINGS.port,
        authUser: typeof message.authUser === "string" ? message.authUser.trim() : "",
        ...(message.authUserPool !== undefined
          ? { authUserPool: normalizeAuthUserPool(message.authUserPool) }
          : {}),
      };
      if (typeof message.token === "string" && message.token.trim().length > 0) {
        const rawInput = message.token.trim();
        // Support pasting full bridge.json directly into the token input
        if (rawInput.startsWith("{")) {
          try {
            const parsed = JSON.parse(rawInput);
            if (typeof parsed.token === "string" && parsed.token.trim()) {
              next.token = parsed.token.trim();
            }
            if (Number.isInteger(parsed.port) && parsed.port >= 1024 && parsed.port <= 65535) {
              next.port = parsed.port;
            }
            if (typeof parsed.authUser === "string") {
              next.authUser = parsed.authUser.trim();
            }
            if (parsed.authUserPool !== undefined) {
              next.authUserPool = normalizeAuthUserPool(parsed.authUserPool);
            }
          } catch {
            next.token = rawInput;
          }
        } else {
          next.token = rawInput;
        }
      }
      await chrome.storage.local.set(next);
      await reconnectBridgeFresh();
      sendResponse({ ok: true });
      return;
    }

    if (message?.type === "popup_import_json") {
      let parsed;
      try {
        parsed = JSON.parse(String(message.jsonText || ""));
      } catch {
        sendResponse({ ok: false, error: "Selected file is not valid JSON." });
        return;
      }
      if (!parsed || typeof parsed !== "object" || typeof parsed.token !== "string" || !parsed.token.trim()) {
        sendResponse({ ok: false, error: "Config JSON is missing a valid 'token' field." });
        return;
      }
      const next = {
        enabled: true,
        token: parsed.token.trim(),
        port:
          Number.isInteger(parsed.port) && parsed.port >= 1024 && parsed.port <= 65535
            ? parsed.port
            : DEFAULT_SETTINGS.port,
        authUser: typeof parsed.authUser === "string" ? parsed.authUser.trim() : "",
        authUserPool: normalizeAuthUserPool(parsed.authUserPool),
      };
      await chrome.storage.local.set(next);
      await reconnectBridgeFresh();
      sendResponse({ ok: true, port: next.port });
      return;
    }

    if (message?.type === "popup_reload_local_config") {
      const loaded = await loadBundledLocalConfig(true);
      if (!loaded) {
        sendResponse({ ok: false, error: "Bundled local-config.json not found. Run 'npm run setup' or import bridge.json." });
        return;
      }
      await reconnectBridgeFresh();
      sendResponse({ ok: true });
      return;
    }

    if (message?.type === "popup_jump_tab") {
      const tab = await ensureManagedTab({ navigateIfNeeded: true, bringToFront: true });
      sendResponse({ ok: true, tabId: tab.id });
      return;
    }

    if (message?.type === "popup_reset_tab") {
      const tab = await resetManagedTab();
      sendResponse({ ok: true, tabId: tab.id });
      return;
    }

    if (message?.type === "sw_sleep") {
      const ms = Math.min(30_000, Math.max(0, Number(message.ms) || 0));
      await new Promise((r) => setTimeout(r, ms));
      sendResponse({ ok: true });
      return;
    }

    if (message?.type === "popup_reconnect") {
      await reconnectBridgeFresh();
      sendResponse({ ok: true });
      return;
    }

    sendResponse({ ok: false, error: "Unknown popup message" });
  })().catch((err) => {
    sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
  });
  return true;
});

// Attempt initial connect on service worker wake
initExtensionAlarmsAndConnect();
