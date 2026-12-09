const I18N = {
  en: {
    langSwitch: "中文",
    subtitle: "Local Bridge",
    drawerSummary: "Connection & Tab Settings",
    checking: "Checking...",
    connected: "Connected",
    actionRequired: "Action Required",
    disconnected: "Disconnected",
    standby: "Standby",
    standbyMsg: "Paired. Waiting for the local MCP daemon.",
    importBtn: "Import bridge.json",
    autoLoadBtn: "Load Local Config",
    enableBridge: "Enable Local Bridge",
    portLabel: "Local Port (127.0.0.1)",
    authUserLabel: "Account Slot (/u/N, optional)",
    authUserPlaceholder: "Blank for default /app",
    tokenLabel: "Pairing Token (or paste full bridge.json)",
    tokenPlaceholder: "Paste token or full JSON",
    tokenConfigured: (preview) => `Configured (${preview}), leave blank to keep`,
    saveBtn: "Save & Connect",
    reconnectBtn: "Reconnect",
    jumpBtn: "Open Isolated Tab",
    resetBtn: "Reset Tab",
    readyMsg: "Bridge ready — MCP agents can call Gemini zero-tab.",
    missingTokenErr: "Config JSON is missing a valid 'token' field.",
    saveFailedErr: "Failed to save settings.",
    missingLocalConfigErr: (status) =>
      `Bundled local-config.json not found (HTTP ${status}). Run 'npm run setup' or import bridge.json.`,
    importingMsg: "Importing config...",
    importedMsg: (port) => `Imported config (port ${port}), connecting...`,
    loadingLocalMsg: "Loading local config...",
    loadedLocalMsg: (port) => `Loaded local config (port ${port}), connecting...`,
    autoLoadingMsg: "Auto-loading local pairing config...",
    savingMsg: "Saving and connecting...",
    reconnectingMsg: "Reconnecting...",
    resettingTabMsg: "Resetting isolated tab...",
    tabActive: (id, label) => `Isolated tab #${id}: ${label}`,
    tabNone: "Background direct mode active (no extra tab needed)",
  },
  zh: {
    langSwitch: "EN",
    subtitle: "本地连接桥",
    drawerSummary: "连接配置与标签页管理",
    checking: "检查中...",
    connected: "已连接",
    actionRequired: "需人工处理",
    disconnected: "未连接",
    standby: "待命",
    standbyMsg: "已配对，正在等待本地 MCP 守护进程启动。",
    importBtn: "一键导入 bridge.json",
    autoLoadBtn: "读取本地配置",
    enableBridge: "启用本地桥接",
    portLabel: "本地端口 (127.0.0.1)",
    authUserLabel: "账号槽位 (/u/N，可选)",
    authUserPlaceholder: "留空默认 /app",
    tokenLabel: "配对 Token（也支持直接粘贴整段 bridge.json）",
    tokenPlaceholder: "粘贴 Token 或整段 JSON",
    tokenConfigured: (preview) => `已配置 (${preview})，留空则保持不变`,
    saveBtn: "保存并连接",
    reconnectBtn: "重连",
    jumpBtn: "切到隔离标签页",
    resetBtn: "重置标签页",
    readyMsg: "桥接已就绪，MCP Agent 可直接零标签页调用",
    missingTokenErr: "配置 JSON 中缺少有效的 token 字段",
    saveFailedErr: "保存配置失败",
    missingLocalConfigErr: (status) =>
      `未找到扩展内置 local-config.json (HTTP ${status})，请运行 npm run setup 或导入 bridge.json`,
    importingMsg: "正在导入配置...",
    importedMsg: (port) => `已导入配置（端口 ${port}），正在连接...`,
    loadingLocalMsg: "正在读取本地配置...",
    loadedLocalMsg: (port) => `已自动读取本地配置（端口 ${port}），正在连接...`,
    autoLoadingMsg: "正在自动加载本地配对配置...",
    savingMsg: "正在保存并连接...",
    reconnectingMsg: "正在重连...",
    resettingTabMsg: "正在重置隔离标签页...",
    tabActive: (id, label) => `专属隔离标签页 #${id}：${label}`,
    tabNone: "后台直连运行中（无需额外标签页）",
  },
};

const statusPill = document.getElementById("status-pill");
const langBtn = document.getElementById("lang-btn");
const enabledEl = document.getElementById("enabled");
const portEl = document.getElementById("port");
const authUserEl = document.getElementById("auth-user");
const tokenEl = document.getElementById("token");
const tabInfoEl = document.getElementById("tab-info");
const feedbackEl = document.getElementById("feedback");
const importFileEl = document.getElementById("import-file");

let currentLang = navigator.language?.toLowerCase().startsWith("zh") ? "zh" : "en";
let autoLoadAttempted = false;

function t() {
  return I18N[currentLang] || I18N.en;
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
  authUserEl.placeholder = dict.authUserPlaceholder;
  if (!tokenEl.value) {
    tokenEl.placeholder = dict.tokenPlaceholder;
  }
}

async function initLanguage() {
  try {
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
  await chrome.storage.local.set({ uiLang: currentLang }).catch(() => {});
  applyStaticLabels();
  await refresh();
});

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

  const res = await chrome.runtime.sendMessage({
    type: "popup_save_settings",
    enabled: true,
    port,
    authUser,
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
    statusPill.className = "pill ok";
    statusPill.textContent = dict.standby;
    tabInfoEl.textContent = dict.tabNone;
    return;
  }
  const state = await chrome.runtime.sendMessage({ type: "popup_get_state" });
  if (!state) return;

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
  portEl.value = String(state.settings.port || 17321);
  authUserEl.value = state.settings.authUser || "";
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
      const res = await chrome.runtime.sendMessage({
        type: "popup_save_settings",
        enabled: enabledEl.checked,
        port,
        authUser,
        token: rawToken,
      });
      if (!res?.ok) {
        throw new Error(res?.error || t().saveFailedErr);
      }
    }
    tokenEl.value = "";
    setTimeout(refresh, 400);
  } catch (err) {
    feedbackEl.textContent = err instanceof Error ? err.message : String(err);
  }
});

document.getElementById("reconnect-btn").addEventListener("click", async () => {
  feedbackEl.textContent = t().reconnectingMsg;
  await chrome.runtime.sendMessage({ type: "popup_reconnect" });
  setTimeout(refresh, 400);
});

document.getElementById("jump-btn").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "popup_jump_tab" });
  window.close();
});

document.getElementById("reset-btn").addEventListener("click", async () => {
  feedbackEl.textContent = t().resettingTabMsg;
  await chrome.runtime.sendMessage({ type: "popup_reset_tab" });
  setTimeout(refresh, 400);
});

void initLanguage().then(() => refresh());
