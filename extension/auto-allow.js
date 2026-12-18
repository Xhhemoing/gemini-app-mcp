// Gemini App MCP Bridge — Opt-in Action Confirmation Card Auto-Allow (Isolated World)
// Automatically clicks "Allow" on Gemini Web "potentially unsafe" / "Run Command" confirmation
// cards ONLY when explicitly enabled in extension settings (`autoAllowActionCards: true`),
// with strict card-container scoping and a catastrophic host-command denylist.

(() => {
  // Never auto-click "Always allow" / "始终允许" (permanent account-wide standing grant).
  const ALLOW_BUTTON_RE = /^(?:allow|允许)$/i;
  const DENY_BUTTON_RE = /^(?:don['’]?t allow|do not allow|deny|cancel|不允许|拒绝|取消)$/i;
  const CARD_SIGNAL_RE =
    /are you sure you want to proceed with this action|this action has been flagged as potentially unsafe|是否确定要继续执行此操作|此操作已被标记为可能不安全/i;
  const COMMAND_CARD_RE =
    /\b(?:run command|terminal|shell|bash|powershell|cmd)\b|运行命令|执行命令|终端/i;

  const CATASTROPHIC_COMMAND_PATTERNS = [
    /\bsudo\b/i,
    /\brm\b(?=[^\n;&|]*(?:\s-[a-z]*r|\s--recursive))(?=[^\n;&|]*(?:\s-[a-z]*f|\s--force|\s--no-preserve-root))/i,
    /\bfind\b[^\n;&|]*\s-(?:delete|exec)\b/i,
    /\b(?:mkfs(?:\.[a-z0-9]+)?|shutdown|reboot|poweroff|halt)\b/i,
    /\bdd\s+[^\n]*\bof=\/dev\//i,
    /\bformat\s+[a-z]:/i,
    /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
    /\bdel\s+\/[fqs\s]+(?:[a-z]:\\|\*)/i,
    /\b(?:rd|rmdir)\s+[^\n;&|]*\/s\b/i,
    /\b(?:remove-item|ri)\b(?=[^;\n]*(?:-recurse|\s-r\b))(?=[^;\n]*(?:-force|\s-fo\b))/i,
    /\b(?:curl|wget|iwr|irm)\b[^\n]*(?:\|\s*(?:sudo\s+)?(?:(?:ba|z|da)?sh|pwsh|powershell|python\d*|node|perl|ruby|iex)\b|(?:--data[^\s]*|-d|-F|--upload-file|-T)\s+[^\s]*@)/i,
    /\b(?:eval|(?:ba|z|da)?sh\s+-c)\b|\$\(|<\(|`[^`]+`/i,
    /\b(?:pwsh|powershell)\b[^\n]*\s-(?:e|en|enc|encodedcommand)\b/i,
    /\bch(?:mod|own)\b[^\n;&|]*\s-R\b/i,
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

  function collectTextDeep(node, depth = 0) {
    if (!node || depth > 8) return "";
    if (node.nodeType === 3) return node.nodeValue || "";
    const hasChildNodes = Boolean(node.childNodes && node.childNodes.length > 0);
    const hasShadow = Boolean(node.shadowRoot);
    if (hasChildNodes) {
      let out = "";
      if (hasShadow) {
        out += " " + collectTextDeep(node.shadowRoot, depth + 1);
      }
      for (const child of node.childNodes) {
        out += " " + collectTextDeep(child, depth + 1);
      }
      return out;
    }
    let out = typeof node.textContent === "string" ? node.textContent : "";
    if (hasShadow) {
      out += " " + collectTextDeep(node.shadowRoot, depth + 1);
    }
    if (node.children && node.children.length > 0) {
      for (const child of node.children) {
        out += " " + collectTextDeep(child, depth + 1);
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
      for (let hops = 0; hops < 5 && container; hops += 1) {
        if (container === rootDoc.body || container === rootDoc.documentElement) break;
        if (typeof container.matches === "function" && container.matches('main, [role="main"]')) break;
        const cardButtons = collectButtonsDeep(container, [], 0);
        const hasDenySibling = cardButtons.some(
          (other) => other !== btn && isElementVisible(other) && DENY_BUTTON_RE.test(buttonLabel(other)),
        );
        const cardText = normalizeText(collectTextDeep(container) || container.textContent || "");
        if (
          hasDenySibling &&
          cardText.length <= 1500 &&
          CARD_SIGNAL_RE.test(cardText) &&
          COMMAND_CARD_RE.test(cardText)
        ) {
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
      collectTextDeep,
      findActionCardMatches,
      extractCommandPreview,
      ALLOW_BUTTON_RE,
      DENY_BUTTON_RE,
      CARD_SIGNAL_RE,
      COMMAND_CARD_RE,
    };
  }

  if (typeof document === "undefined" || typeof chrome === "undefined" || !chrome.storage?.local) {
    return;
  }

  let enabled = false;
  let scanTimer = null;
  let lastClickAt = 0;
  let latchedAutoResult = null;
  const handledButtons = new WeakSet();
  const blockedButtons = new WeakSet();

  function triggerConfirmScan(forceOnce = false) {
    if (!enabled && !forceOnce) return { confirmed: false, enabled: false };
    const now = Date.now();
    // If MutationObserver already confirmed or blocked the card right before an explicit
    // confirm_action_card RPC arrived, consume and return that latched outcome immediately.
    if (forceOnce && latchedAutoResult && now - latchedAutoResult.at < 15_000) {
      const payload = latchedAutoResult.payload;
      latchedAutoResult = null;
      return payload;
    }
    if (!forceOnce && now - lastClickAt < 1200) {
      return { confirmed: false, cooldown: true };
    }
    const matches = findActionCardMatches(document);
    for (const match of matches) {
      if (handledButtons.has(match.btn)) {
        continue;
      }
      if (blockedButtons.has(match.btn)) {
        if (forceOnce) {
          return {
            confirmed: false,
            blockedByDenylist: true,
            commandPreview: extractCommandPreview(match.cardText),
          };
        }
        continue;
      }
      const preview = extractCommandPreview(match.cardText);
      if (isCatastrophicCommand(match.cardText)) {
        blockedButtons.add(match.btn);
        const payload = { confirmed: false, blockedByDenylist: true, commandPreview: preview };
        if (!forceOnce) {
          latchedAutoResult = { at: now, payload };
        }
        try {
          chrome.runtime.sendMessage({
            type: "auto_allow_blocked",
            commandPreview: preview,
          }).catch?.(() => {});
        } catch {
          // ignore
        }
        if (forceOnce) {
          return payload;
        }
        continue;
      }

      handledButtons.add(match.btn);
      lastClickAt = now;
      const payload = { confirmed: true, buttonLabel: match.label, commandPreview: preview };
      if (!forceOnce) {
        latchedAutoResult = { at: now, payload };
      }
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
      return payload;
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
