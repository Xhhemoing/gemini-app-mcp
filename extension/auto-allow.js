// Gemini App MCP Bridge — Opt-in Action Confirmation Card Auto-Allow (Isolated World)
// Automatically clicks "Allow" on Gemini Web "potentially unsafe" / "Run Command" confirmation
// cards ONLY when explicitly enabled in extension settings (`autoAllowActionCards: true`),
// with strict card-container scoping and a catastrophic host-command denylist.

(() => {
  const ALLOW_BUTTON_RE = /^(?:allow|always allow|允许|始终允许)$/i;
  const DENY_BUTTON_RE = /^(?:don['’]?t allow|do not allow|deny|cancel|不允许|拒绝|取消)$/i;
  const CARD_SIGNAL_RE =
    /are you sure you want to proceed with this action|this action has been flagged as potentially unsafe|review actions and info you may consider sensitive|review risks|waiting for your input|run command|是否确定要继续执行此操作|此操作已被标记为可能不安全|等待你[的]?输入|等待您[的]?输入/i;

  const CATASTROPHIC_COMMAND_PATTERNS = [
    /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+(?:\/(?:\s|$|\*)|~(?:\s|$|\/)|\$HOME(?:\s|$|\/))/i,
    /\brm\s+-[a-z]*f[a-z]*r[a-z]*\s+(?:\/(?:\s|$|\*)|~(?:\s|$|\/)|\$HOME(?:\s|$|\/))/i,
    /\b(?:mkfs(?:\.[a-z0-9]+)?|shutdown|reboot|poweroff|halt)\b/i,
    /\bdd\s+[^\n]*\bif=[^\n]*\bof=\/dev\/(?:sd|nvme|hd|disk|vd)/i,
    /\bformat\s+[a-z]:/i,
    /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
    /\bdel\s+\/[fqs\s]+(?:[a-z]:\\|\*)/i,
    /\bremove-item\b[^;\n]*-recurse[^;\n]*-force[^;\n]*(?:[a-z]:\\|\/)/i,
    /\b(?:curl|wget)\b[^|\n]+\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/i,
  ];

  function normalizeText(value) {
    return String(value || "").replace(/\s+/g, " ").trim();
  }

  function isCatastrophicCommand(text) {
    const clean = String(text || "");
    if (!clean) return false;
    return CATASTROPHIC_COMMAND_PATTERNS.some((re) => re.test(clean));
  }

  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.disabled || el.getAttribute?.("aria-disabled") === "true") return false;
    if (typeof el.getBoundingClientRect === "function") {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return false;
    }
    if (typeof getComputedStyle === "function") {
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
        return false;
      }
    }
    return true;
  }

  function collectButtonsDeep(root, out = [], depth = 0) {
    if (!root || depth > 8) return out;
    const nodes = root.querySelectorAll ? root.querySelectorAll("button, [role='button']") : [];
    for (const btn of nodes) {
      out.push(btn);
    }
    const all = root.querySelectorAll ? root.querySelectorAll("*") : [];
    for (const el of all) {
      if (el.shadowRoot) {
        collectButtonsDeep(el.shadowRoot, out, depth + 1);
      }
    }
    return out;
  }

  function buttonLabel(el) {
    const text = normalizeText(el.textContent || "");
    if (text) return text;
    return normalizeText(el.getAttribute?.("aria-label") || "");
  }

  function parentCrossingShadow(el) {
    if (!el) return null;
    if (el.parentElement) return el.parentElement;
    const root = typeof el.getRootNode === "function" ? el.getRootNode() : null;
    return root && root.host ? root.host : null;
  }

  function findActionCardMatches(rootDoc = document) {
    const matches = [];
    const buttons = collectButtonsDeep(rootDoc);
    const seenCards = new Set();

    for (const btn of buttons) {
      if (!isElementVisible(btn)) continue;
      const label = buttonLabel(btn);
      if (!ALLOW_BUTTON_RE.test(label) || DENY_BUTTON_RE.test(label)) continue;

      let container = parentCrossingShadow(btn);
      let matchedCard = null;
      for (let hops = 0; hops < 8 && container; hops += 1) {
        if (container === rootDoc.body || container === rootDoc.documentElement) break;
        const cardButtons = collectButtonsDeep(container, [], 6);
        const hasDenySibling = cardButtons.some(
          (other) => other !== btn && isElementVisible(other) && DENY_BUTTON_RE.test(buttonLabel(other)),
        );
        const cardText = normalizeText(container.textContent || "");
        if (hasDenySibling && cardText.length <= 4000 && CARD_SIGNAL_RE.test(cardText)) {
          matchedCard = { btn, card: container, cardText, label };
          break;
        }
        container = parentCrossingShadow(container);
      }

      if (matchedCard && !seenCards.has(matchedCard.card)) {
        seenCards.add(matchedCard.card);
        matches.push(matchedCard);
      }
    }
    return matches;
  }

  function extractCommandPreview(cardText) {
    const clean = normalizeText(cardText)
      .replace(/don['’]?t allow|always allow|allow|review risks|review actions and info you may consider sensitive/gi, " ")
      .replace(/\s+/g, " ")
      .trim();
    return clean.slice(0, 180);
  }

  // Expose testable helpers when loaded in a test sandbox
  if (typeof globalThis !== "undefined") {
    globalThis.__geminiAutoAllowHelpers = {
      isCatastrophicCommand,
      findActionCardMatches,
      extractCommandPreview,
      ALLOW_BUTTON_RE,
      DENY_BUTTON_RE,
      CARD_SIGNAL_RE,
    };
  }

  if (typeof document === "undefined" || typeof chrome === "undefined" || !chrome.storage?.local) {
    return;
  }

  let enabled = false;
  let scanTimer = null;
  let lastClickAt = 0;
  const handledButtons = new WeakSet();
  const blockedButtons = new WeakSet();

  function triggerConfirmScan(forceOnce = false) {
    if (!enabled && !forceOnce) return { confirmed: false, enabled: false };
    const now = Date.now();
    if (!forceOnce && now - lastClickAt < 1200) {
      return { confirmed: false, cooldown: true };
    }
    const matches = findActionCardMatches(document);
    for (const match of matches) {
      if (!forceOnce && (handledButtons.has(match.btn) || blockedButtons.has(match.btn))) {
        continue;
      }
      const preview = extractCommandPreview(match.cardText);
      if (isCatastrophicCommand(match.cardText)) {
        blockedButtons.add(match.btn);
        try {
          chrome.runtime.sendMessage({
            type: "auto_allow_blocked",
            commandPreview: preview,
          }).catch?.(() => {});
        } catch {
          // ignore
        }
        if (forceOnce) {
          return { confirmed: false, blockedByDenylist: true, commandPreview: preview };
        }
        continue;
      }

      handledButtons.add(match.btn);
      lastClickAt = now;
      match.btn.click();
      try {
        chrome.runtime.sendMessage({
          type: "auto_allow_clicked",
          buttonLabel: match.label,
          commandPreview: preview,
        }).catch?.(() => {});
      } catch {
        // ignore
      }
      return { confirmed: true, buttonLabel: match.label, commandPreview: preview };
    }
    return { confirmed: false };
  }

  function scheduleScan() {
    if (!enabled || scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      triggerConfirmScan(false);
    }, 250);
  }

  let observer = null;
  function syncObserver() {
    if (enabled) {
      if (!observer && document.documentElement) {
        observer = new MutationObserver(() => scheduleScan());
        observer.observe(document.documentElement, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ["aria-disabled", "disabled", "class", "style"],
        });
      }
      scheduleScan();
    } else if (observer) {
      observer.disconnect();
      observer = null;
      if (scanTimer) {
        clearTimeout(scanTimer);
        scanTimer = null;
      }
    }
  }

  chrome.storage.local.get(["autoAllowActionCards"], (stored) => {
    enabled = Boolean(stored?.autoAllowActionCards);
    syncObserver();
  });

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local" || !changes.autoAllowActionCards) return;
    enabled = Boolean(changes.autoAllowActionCards.newValue);
    syncObserver();
  });

  // Periodic safety net for Shadow DOM mutations that don't bubble to documentElement
  setInterval(() => {
    if (enabled) triggerConfirmScan(false);
  }, 2000);

  // Explicit RPC handler for background MCP confirm_action_card calls
  if (chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (!message || message.action !== "confirm_action_card") return false;
      const res = triggerConfirmScan(true);
      sendResponse(res);
      return false;
    });
  }
})();
