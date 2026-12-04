// Gemini App MCP Bridge — Unfocused/Occluded Window Timer, Animation, rAF & Quill Driver (MAIN world)
// Injected ONLY into the isolated MCP-managed Gemini tab.
// Completely inert on personal tabs (mcpManagedTab is true ONLY when window.name === "__gemini_mcp_isolated_tab__" or __gemini_mcp_tick fires).

(() => {
  const MANAGED_WINDOW_NAME = "__gemini_mcp_isolated_tab__";
  const MANAGED_HASH_TOKEN = "__gemini_mcp";
  const hasHashBootstrap =
    typeof location !== "undefined" &&
    typeof location.hash === "string" &&
    location.hash.includes(MANAGED_HASH_TOKEN);
  if (hasHashBootstrap) {
    try {
      window.name = MANAGED_WINDOW_NAME;
      if (typeof history?.replaceState === "function") {
        const cleanedHash = location.hash
          .replace(/#?__gemini_mcp&?/, "")
          .replace(/^&/, "");
        history.replaceState(
          null,
          "",
          location.pathname + location.search + (cleanedHash ? `#${cleanedHash}` : ""),
        );
      }
    } catch {
      // ignore
    }
  }

  // Zero-overhead fast exit on all personal Gemini tabs (unless explicitly bootstrapped or dynamically injected on managed tab)
  const isManagedAtBoot = Boolean(
    hasHashBootstrap ||
      window.__geminiMcpManagedFlag ||
      window.name === MANAGED_WINDOW_NAME ||
      (typeof document !== "undefined" &&
        document.documentElement?.getAttribute("data-gemini-mcp-managed") === "1"),
  );
  if (!isManagedAtBoot && typeof document !== "undefined" && document.readyState === "loading") {
    return;
  }

  if (window.__geminiMcpPageAwakeVersion === 17) {
    if (window.__geminiMcpInputClickHooked) {
      document.documentElement?.setAttribute("data-gemini-mcp-hook-ready", "1");
    }
    return;
  }
  window.__geminiMcpPageAwakeVersion = 17;
  window.__geminiMcpPageAwakeInstalled = true;

  const nativeRAF =
    window.__geminiMcpNativeRAF ||
    (window.__geminiMcpNativeRAF = window.requestAnimationFrame.bind(window));
  const nativeCAF =
    window.__geminiMcpNativeCAF ||
    (window.__geminiMcpNativeCAF = window.cancelAnimationFrame.bind(window));
  const nativeST =
    window.__geminiMcpNativeST ||
    (window.__geminiMcpNativeST = window.setTimeout.bind(window));
  const nativeCT =
    window.__geminiMcpNativeCT ||
    (window.__geminiMcpNativeCT = window.clearTimeout.bind(window));

  // Keep synthetic IDs strictly positive 31-bit signed ints (< 2^31 - 1) so Closure/Wiz `(id | 0) > 0` checks never overflow!
  let nextSyntheticId = 10_000_000;
  let nextSyntheticTimerId = 50_000_000;
  const pendingCallbacks = new Map(); // id -> { cb, nativeId }
  const pendingTimers = new Map(); // id -> { fn, args, dueAt, nativeId }
  let flushScheduled = false;
  let timerFlushScheduled = false;
  let mcChainDepth = 0;
  let mcWindowStart = 0;
  let burstRemaining = 0;
  let activeAssistUntilMs = 0;
  let lastAnimFlushMs = -1000;
  let lastTickDedupMs = -1;
  let sharedMc = null;
  const sharedMcQueue = [];

  let mcpManagedTab = Boolean(
    window.__geminiMcpManagedFlag || window.name === MANAGED_WINDOW_NAME,
  );

  function checkManagedFlag() {
    if (!mcpManagedTab && window.name === MANAGED_WINDOW_NAME) {
      mcpManagedTab = true;
      window.__geminiMcpManagedFlag = true;
    }
    return mcpManagedTab;
  }

  function needsAwakeAssist() {
    if (!checkManagedFlag()) return false;
    try {
      // Only assist when the tab is actually hidden (background tab) or actively leased by an MCP DOM action.
      // Never spin rAF/timers merely because the user focused another desktop app while Chrome is visible.
      if (document.hidden) return true;
      return performance.now() < activeAssistUntilMs &&
        (typeof document.hasFocus !== "function" || !document.hasFocus());
    } catch {
      return true;
    }
  }

  function renewAssistLease(durationMs = 2000) {
    activeAssistUntilMs = Math.max(activeAssistUntilMs, performance.now() + durationMs);
  }

  function postUnthrottledTask(fn) {
    if (typeof MessageChannel !== "undefined") {
      try {
        if (!sharedMc) {
          sharedMc = new MessageChannel();
          sharedMc.port1.onmessage = () => {
            const next = sharedMcQueue.shift();
            if (next) next();
          };
        }
        sharedMcQueue.push(fn);
        sharedMc.port2.postMessage(null);
        return;
      } catch {
        sharedMc = null;
      }
      const mc = new MessageChannel();
      mc.port1.onmessage = () => {
        mc.port1.close();
        fn();
      };
      mc.port2.postMessage(null);
    } else {
      nativeST(fn, 0);
    }
  }

  function finishHiddenFiniteAnimations(force = false) {
    if (!needsAwakeAssist() || typeof document.getAnimations !== "function") return;
    const now = performance.now();
    if (!force && now - lastAnimFlushMs < 200) return;
    lastAnimFlushMs = now;
    try {
      const anims = document.getAnimations();
      for (const anim of anims) {
        if (!anim || anim.playState === "finished" || anim.playState === "idle") continue;
        const timing =
          anim.effect && typeof anim.effect.getComputedTiming === "function"
            ? anim.effect.getComputedTiming()
            : null;
        if (!timing) continue;
        const iterations = timing.iterations;
        const duration = Number(timing.duration);
        if (
          iterations !== Infinity &&
          Number.isFinite(iterations) &&
          Number.isFinite(duration) &&
          duration >= 0 &&
          duration <= 5000
        ) {
          try {
            anim.finish();
          } catch {
            // Ignore non-finishable animations
          }
        }
      }
    } catch {
      // Ignore transient animation inspection errors
    }
  }

  function flushDueTimers() {
    timerFlushScheduled = false;
    if (pendingTimers.size === 0) return;
    const now = performance.now();
    const ready = [];
    for (const [id, entry] of pendingTimers.entries()) {
      if (now >= entry.dueAt) {
        ready.push([id, entry]);
      }
    }
    for (const [id, entry] of ready) {
      if (!pendingTimers.has(id)) continue;
      pendingTimers.delete(id);
      if (entry.nativeId !== null) {
        nativeCT(entry.nativeId);
      }
      try {
        entry.fn(...entry.args);
      } catch (err) {
        nativeST(() => {
          throw err;
        }, 0);
      }
    }
  }

  function scheduleUnthrottledTimerFlush() {
    const now = performance.now();
    if (now - mcWindowStart > 50) {
      mcWindowStart = now;
      mcChainDepth = 0;
    }
    if (timerFlushScheduled || mcChainDepth >= 200) return;
    timerFlushScheduled = true;
    mcChainDepth += 1;
    postUnthrottledTask(flushDueTimers);
  }

  // Bypass Chromium's 5-minute Intensive Wake-Up Throttling (60s setTimeout freeze)
  // for short Angular/Zone.js/Quill/streaming timers (<= 250ms) in the isolated tab.
  window.setTimeout = function geminiMcpSetTimeout(handler, timeout, ...args) {
    if (typeof handler !== "function" || !needsAwakeAssist()) {
      return nativeST(handler, timeout, ...args);
    }
    const ms = Math.max(0, Number(timeout) || 0);
    if (ms > 250) {
      return nativeST(handler, timeout, ...args);
    }
    const id = nextSyntheticTimerId >= 1_000_000_000 ? (nextSyntheticTimerId = 50_000_000) : nextSyntheticTimerId++;
    const immediate = ms <= 16;
    const entry = {
      fn: handler,
      args,
      dueAt: immediate ? 0 : performance.now() + ms,
      nativeId: null,
    };
    pendingTimers.set(id, entry);
    entry.nativeId = nativeST(() => {
      if (!pendingTimers.has(id)) return;
      pendingTimers.delete(id);
      handler(...args);
    }, ms);
    if (immediate) {
      scheduleUnthrottledTimerFlush();
    }
    return id;
  };

  window.clearTimeout = function geminiMcpClearTimeout(id) {
    const entry = pendingTimers.get(id);
    if (entry) {
      pendingTimers.delete(id);
      if (entry.nativeId !== null) {
        nativeCT(entry.nativeId);
      }
      return;
    }
    nativeCT(id);
  };

  function flushPendingFrame(forceAnim = false) {
    flushScheduled = false;
    flushDueTimers();
    if (forceAnim) finishHiddenFiniteAnimations(true);
    if (pendingCallbacks.size === 0) return;

    const batch = Array.from(pendingCallbacks.entries());
    pendingCallbacks.clear();
    const ts = performance.now();
    for (const [, entry] of batch) {
      if (entry.nativeId !== null) {
        nativeCAF(entry.nativeId);
      }
      try {
        entry.cb(ts);
      } catch (err) {
        nativeST(() => {
          throw err;
        }, 0);
      }
    }
    flushDueTimers();
    if (forceAnim) finishHiddenFiniteAnimations(false);
  }

  function scheduleHiddenFlush() {
    if (flushScheduled) return;
    flushScheduled = true;
    if (burstRemaining > 0) {
      burstRemaining -= 1;
      postUnthrottledTask(() => flushPendingFrame(false));
    } else {
      // Passive background cadence (120ms = ~8fps max instead of 42fps spin) when idle
      const delayMs = performance.now() < activeAssistUntilMs ? 48 : 160;
      nativeST(() => flushPendingFrame(false), delayMs);
    }
  }

  window.requestAnimationFrame = function geminiMcpRAF(callback) {
    if (typeof callback !== "function") {
      return nativeRAF(callback);
    }
    if (!needsAwakeAssist()) {
      return nativeRAF(callback);
    }
    const id = nextSyntheticId >= 49_000_000 ? (nextSyntheticId = 10_000_000) : nextSyntheticId++;
    const entry = { cb: callback, nativeId: null };
    pendingCallbacks.set(id, entry);
    entry.nativeId = nativeRAF((ts) => {
      if (!pendingCallbacks.has(id)) return;
      pendingCallbacks.delete(id);
      callback(ts);
    });
    scheduleHiddenFlush();
    return id;
  };

  window.cancelAnimationFrame = function geminiMcpCAF(id) {
    const entry = pendingCallbacks.get(id);
    if (entry) {
      pendingCallbacks.delete(id);
      if (entry.nativeId !== null) {
        nativeCAF(entry.nativeId);
      }
      return;
    }
    nativeCAF(id);
  };

  function isQuillLike(val) {
    return Boolean(
      val &&
        typeof val === "object" &&
        (typeof val.insertText === "function" || typeof val.setText === "function"),
    );
  }

  function findQuillInstance(composer) {
    if (!composer) return null;
    const candidates = [
      composer.closest("rich-textarea"),
      composer,
      composer.parentElement,
      composer.closest(".ql-container"),
    ];
    for (const el of candidates) {
      if (!el) continue;
      if (isQuillLike(el.__quill)) return el.__quill;
      if (isQuillLike(el.quill)) return el.quill;
      for (const key of Object.keys(el)) {
        const val = el[key];
        if (isQuillLike(val) && typeof val.getLength === "function") {
          return val;
        }
      }
    }
    try {
      const rich = composer.closest("rich-textarea");
      if (rich && window.ng && typeof window.ng.getComponent === "function") {
        const comp = window.ng.getComponent(rich);
        if (comp) {
          for (const key of Object.keys(comp)) {
            const val = comp[key];
            if (isQuillLike(val)) {
              return val;
            }
          }
        }
      }
    } catch {
      // ignore
    }
    return null;
  }

  if (typeof HTMLInputElement !== "undefined" && !window.__geminiMcpInputClickHooked) {
    const nativeInputClick = HTMLInputElement.prototype.click;
    HTMLInputElement.prototype.click = function geminiMcpInputClick(...args) {
      const root = document.documentElement;
      if (
        this &&
        this.type === "file" &&
        root &&
        root.getAttribute("data-gemini-mcp-intercept-file") === "1"
      ) {
        this.setAttribute("data-gemini-mcp-captured-input", "1");
        if (!this.isConnected && document.body) {
          this.setAttribute("data-gemini-mcp-temp-attached", "1");
          this.style.display = "none";
          document.body.appendChild(this);
        }
        return;
      }
      return nativeInputClick.apply(this, args);
    };
    window.__geminiMcpInputClickHooked = true;
    document.documentElement?.setAttribute("data-gemini-mcp-hook-ready", "1");
  }

  if (!window.__geminiMcpTickListenerV17) {
    window.__geminiMcpTickListenerV17 = true;
    const findComposerEl = () =>
      document.querySelector('rich-textarea div.ql-editor[contenteditable="true"]') ||
      document.querySelector('rich-textarea [contenteditable="true"]') ||
      document.querySelector('div[role="textbox"][contenteditable="true"]');

    const base64ToBytes = (b64) => {
      const bin = atob(b64 || "");
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    };

    const onUploadFiles = () => {
      mcpManagedTab = true;
      window.__geminiMcpManagedFlag = true;
      mcChainDepth = 0;
      const root = document.documentElement;
      if (!root) return;
      const mode = root.getAttribute("data-gemini-mcp-upload-mode") || "auto";
      root.removeAttribute("data-gemini-mcp-upload-mode");
      root.removeAttribute("data-gemini-mcp-upload-ok");
      if (mode === "clear") {
        window.__geminiMcpPendingFiles = [];
        return;
      }

      const pending = Array.isArray(window.__geminiMcpPendingFiles)
        ? window.__geminiMcpPendingFiles
        : [];
      if (pending.length === 0 || typeof DataTransfer === "undefined" || typeof File === "undefined") {
        return;
      }

      const makeDt = () => {
        const dt = new DataTransfer();
        for (const f of pending) {
          dt.items.add(
            new File([base64ToBytes(f.base64)], f.name, {
              type: f.mimeType || "application/octet-stream",
            }),
          );
        }
        return dt;
      };

      const allMedia = pending.every(
        (f) =>
          /^(image|video)\//i.test(f.mimeType || "") ||
          /\.(png|jpe?g|gif|webp|bmp|svg|mp4|webm|mov)$/i.test(f.name || ""),
      );

      if (mode === "input" || mode === "auto") {
        const captured = document.querySelector('input[data-gemini-mcp-captured-input="1"]');
        const directInputs = Array.from(document.querySelectorAll('uploader > input[type="file"]'));
        let targetInput = captured;
        if (!targetInput && directInputs.length > 0) {
          const matching = allMedia
            ? directInputs.filter((i) => /image|video/i.test(i.getAttribute("accept") || ""))
            : directInputs.filter(
                (i) => !/^(image\/\*,\s*video\/\*|image\/\*)$/i.test((i.getAttribute("accept") || "").trim()),
              );
          targetInput = matching[matching.length - 1] || directInputs[directInputs.length - 1];
        }
        if (targetInput) {
          try {
            targetInput.files = makeDt().files;
            targetInput.dispatchEvent(new Event("input", { bubbles: true }));
            targetInput.dispatchEvent(new Event("change", { bubbles: true }));
            if (targetInput.getAttribute("data-gemini-mcp-temp-attached") === "1") {
              targetInput.removeAttribute("data-gemini-mcp-temp-attached");
              targetInput.removeAttribute("data-gemini-mcp-captured-input");
              targetInput.remove();
            }
            root.setAttribute("data-gemini-mcp-upload-ok", "input");
            renewAssistLease(3000);
            burstRemaining = 8;
            postUnthrottledTask(() => flushPendingFrame(true));
            return;
          } catch {
            // fall through
          }
        }
        if (mode === "input") return;
      }

      if ((mode === "drop" || mode === "auto") && typeof DragEvent !== "undefined") {
        const dropTarget =
          document.querySelector("[xapfileselectordropzone]") ||
          document.querySelector(".text-input-field") ||
          document.querySelector("xap-deferred-uploader") ||
          document.querySelector("uploader") ||
          document.querySelector("input-area-v2") ||
          findComposerEl();
        if (dropTarget) {
          try {
            for (const evtName of ["dragenter", "dragover", "drop"]) {
              dropTarget.dispatchEvent(
                new DragEvent(evtName, {
                  dataTransfer: makeDt(),
                  bubbles: true,
                  cancelable: true,
                  composed: true,
                }),
              );
            }
            root.setAttribute("data-gemini-mcp-upload-ok", "drop");
            renewAssistLease(2500);
            burstRemaining = 4;
            postUnthrottledTask(() => flushPendingFrame(false));
          } catch {
            // ignore
          }
        }
      }
    };

    const onTick = () => {
      const now = performance.now();
      if (now === lastTickDedupMs && mcpManagedTab && pendingCallbacks.size === 0) return;
      lastTickDedupMs = now;
      mcpManagedTab = true;
      window.__geminiMcpManagedFlag = true;
      mcChainDepth = 0;
      renewAssistLease(2000);
      if (!needsAwakeAssist()) return;
      burstRemaining = 4;
      postUnthrottledTask(() => flushPendingFrame(true));
    };

    const onClearComposer = () => {
      mcpManagedTab = true;
      window.__geminiMcpManagedFlag = true;
      renewAssistLease(2000);
      const composer = findComposerEl();
      if (!composer) return;
      const quill = findQuillInstance(composer);
      if (quill && typeof quill.deleteText === "function") {
        try {
          const len = typeof quill.getLength === "function" ? Math.max(0, quill.getLength() - 1) : 0;
          if (len > 0) {
            quill.deleteText(0, len, "user");
          }
          burstRemaining = 4;
          postUnthrottledTask(() => flushPendingFrame(false));
        } catch {
          // ignore
        }
      }
    };

    const onInjectPrompt = () => {
      mcpManagedTab = true;
      window.__geminiMcpManagedFlag = true;
      mcChainDepth = 0;
      renewAssistLease(2500);
      const root = document.documentElement;
      if (!root) return;
      const prompt = root.getAttribute("data-gemini-mcp-prompt");
      if (typeof prompt !== "string") return;
      root.removeAttribute("data-gemini-mcp-prompt");
      root.removeAttribute("data-gemini-mcp-prompt-ok");

      const composer = findComposerEl();
      if (!composer) return;
      const quill = findQuillInstance(composer);

      // Primary path: quill.insertText(0, prompt, "user") emits a pure user-delta that
      // transitions <gem-icon-button class="send-button has-input submit"> and binds Angular
      // form state immediately without needing document.hasFocus() or window.getSelection()!
      if (quill && typeof quill.insertText === "function") {
        try {
          const len = typeof quill.getLength === "function" ? Math.max(0, quill.getLength() - 1) : 0;
          if (len > 0 && typeof quill.deleteText === "function") {
            quill.deleteText(0, len, "user");
          }
          quill.setSelection?.(0, 0, "silent");
          quill.insertText(0, prompt, "user");
          if (typeof InputEvent !== "undefined") {
            composer.dispatchEvent(
              new InputEvent("input", {
                bubbles: true,
                cancelable: false,
                inputType: "insertText",
                data: prompt,
              }),
            );
          }
          const qText =
            typeof quill.getText === "function"
              ? quill.getText().replace(/\r\n/g, "\n").replace(/\n$/, "")
              : "";
          const normPrompt = prompt.replace(/\r\n/g, "\n");
          root.setAttribute(
            "data-gemini-mcp-prompt-ok",
            qText === normPrompt ? "quill_verified" : "quill",
          );
          burstRemaining = 8;
          postUnthrottledTask(() => flushPendingFrame(true));
          return;
        } catch {
          // fall through to paste fallback
        }
      }

      if (typeof DataTransfer !== "undefined" && typeof ClipboardEvent !== "undefined") {
        try {
          const dt = new DataTransfer();
          dt.setData("text/plain", prompt);
          const handled = !composer.dispatchEvent(
            new ClipboardEvent("paste", {
              clipboardData: dt,
              bubbles: true,
              cancelable: true,
            }),
          );
          if (handled) {
            root.setAttribute("data-gemini-mcp-prompt-ok", "paste_async");
            burstRemaining = 4;
            postUnthrottledTask(() => flushPendingFrame(false));
            return;
          }
        } catch {
          // ignore
        }
      }
    };

    const onPressEnter = () => {
      mcpManagedTab = true;
      window.__geminiMcpManagedFlag = true;
      renewAssistLease(2500);
      const root = document.documentElement;
      const forceCtrl = root?.getAttribute("data-gemini-mcp-enter-mod") === "ctrl";
      if (root) root.removeAttribute("data-gemini-mcp-enter-mod");
      const composer = findComposerEl();
      if (!composer) return;
      const quill = findQuillInstance(composer);
      let rawText = "";
      if (quill && typeof quill.getText === "function") {
        rawText = quill.getText().replace(/\r\n/g, "\n").replace(/\n$/, "");
      } else {
        rawText = (composer.innerText || composer.textContent || "").replace(/\r\n/g, "\n").trim();
      }
      if (quill) {
        try {
          const bindings13 = quill.keyboard?.bindings?.[13] || quill.keyboard?.bindings?.Enter;
          if (Array.isArray(bindings13)) {
            const enterBinding = bindings13.find(
              (b) => b && typeof b.handler === "function" && String(b.handler).includes(".enter.emit"),
            );
            if (enterBinding) {
              enterBinding.ctrlKey = null;
              enterBinding.metaKey = null;
            }
          }
          if (typeof quill.setSelection === "function") {
            const selLen = typeof quill.getLength === "function" ? Math.max(0, quill.getLength() - 1) : 0;
            quill.setSelection(selLen, 0, "silent");
          }
        } catch {
          // ignore
        }
      }
      const useCtrl = forceCtrl || rawText.includes("\n");
      const evInit = {
        key: "Enter",
        code: "Enter",
        keyCode: 13,
        which: 13,
        ctrlKey: useCtrl,
        metaKey: useCtrl,
        bubbles: true,
        cancelable: true,
        composed: true,
      };
      composer.dispatchEvent(new KeyboardEvent("keydown", evInit));
      burstRemaining = 8;
      postUnthrottledTask(() => flushPendingFrame(true));
    };

    window.addEventListener("__gemini_mcp_tick", onTick);
    window.addEventListener("__gemini_mcp_clear_composer", onClearComposer);
    window.addEventListener("__gemini_mcp_inject_prompt", onInjectPrompt);
    window.addEventListener("__gemini_mcp_press_enter", onPressEnter);
    window.addEventListener("__gemini_mcp_upload_files", onUploadFiles);
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("__gemini_mcp_tick", onTick, true);
      document.addEventListener("__gemini_mcp_clear_composer", onClearComposer, true);
      document.addEventListener("__gemini_mcp_inject_prompt", onInjectPrompt, true);
      document.addEventListener("__gemini_mcp_press_enter", onPressEnter, true);
      document.addEventListener("__gemini_mcp_upload_files", onUploadFiles, true);
    }
  }
})();
