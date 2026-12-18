import type { Page } from "playwright";
import { combinedSelector, SELECTORS } from "../browser/selectors.js";
import { finalizeExtraction, htmlToMarkdown } from "../core/markdown.js";
import type {
  CodeBlock,
  ConnectionMode,
  ConversationTurn,
  ExtractedResponse,
  RawDomResponseExtraction,
  SendMessageResponse,
  SessionSnapshot,
} from "../types.js";
import { inspectSession } from "./gates.js";

export { finalizeExtraction, htmlToMarkdown };

export async function extractResponseByIndex(
  page: Page,
  responseIndex: number,
  includeThoughts: boolean,
): Promise<ExtractedResponse> {
  const responseSelector = combinedSelector(SELECTORS.modelResponse);
  const contentSelectors = [...SELECTORS.responseContent];
  const thoughtsSelectors = [...SELECTORS.responseThoughts];

  const raw = await page.evaluate(
    ({ responseSelector: respSel, contentSelectors: contentSels, thoughtsSelectors: thoughtSels, idx, wantThoughts }) => {
      const nodes = Array.from(document.querySelectorAll(respSel));
      const root = nodes[idx];
      if (!root) {
        return { cleanedHtml: "", plainText: "", codeBlocks: [] as Array<{ language: string; code: string }> };
      }

      const clone = root.cloneNode(true) as HTMLElement;

      let thoughts: string | undefined;
      const thoughtPieces: string[] = [];
      for (const sel of thoughtSels) {
        clone.querySelectorAll(sel).forEach((el) => {
          if (wantThoughts) {
            const t = (el.textContent || "").trim();
            if (t) thoughtPieces.push(t);
          }
          el.remove();
        });
      }
      if (wantThoughts && thoughtPieces.length > 0) {
        thoughts = thoughtPieces.join("\n\n");
      }

      let contentRoot: HTMLElement = clone;
      for (const sel of contentSels) {
        const found = clone.querySelector(sel);
        if (found) {
          contentRoot = found as HTMLElement;
          break;
        }
      }

      const stripSelectors = [
        "message-actions",
        "button",
        "mat-icon",
        ".code-block-decoration button",
        ".citation-container",
        "source-footnote",
        "sources-carousel",
        ".response-footer",
        ".tts-button",
      ];
      for (const sel of stripSelectors) {
        contentRoot.querySelectorAll(sel).forEach((el) => {
          if (!el.closest("pre")) {
            el.remove();
          }
        });
      }

      const codeBlocks: Array<{ language: string; code: string }> = [];
      const customBlocks = Array.from(
        contentRoot.querySelectorAll("code-block, .code-block"),
      ).filter((el) => !el.parentElement?.closest("code-block, .code-block"));
      for (const block of customBlocks) {
        const langEl =
          block.querySelector(".code-block-decoration span") ||
          block.querySelector("[data-test-id='code-language']") ||
          block.querySelector(".language-label");
        const codeEl = block.querySelector("pre code") || block.querySelector("pre");
        if (!codeEl) continue;

        let language = (langEl?.textContent || "").trim().toLowerCase();
        if (!language) {
          const cls = codeEl.getAttribute("class") || "";
          const m = cls.match(/language-([a-zA-Z0-9_+#.-]+)/);
          if (m) language = m[1].toLowerCase();
        }
        language = language.replace(/[^a-z0-9_+#.-]+/g, "-").replace(/^-+|-+$/g, "");
        const code = (codeEl.textContent || "").replace(/\r\n/g, "\n").replace(/\n$/, "");
        codeBlocks.push({ language, code });

        const pre = document.createElement("pre");
        pre.setAttribute("data-gemini-extracted", "1");
        const codeTag = document.createElement("code");
        if (language) {
          codeTag.className = `language-${language}`;
        }
        codeTag.textContent = code;
        pre.appendChild(codeTag);
        block.replaceWith(pre);
      }

      contentRoot.querySelectorAll("pre code").forEach((codeEl) => {
        if (codeEl.closest("pre[data-gemini-extracted='1']")) return;
        const cls = codeEl.getAttribute("class") || "";
        const m = cls.match(/language-([a-zA-Z0-9_+#.-]+)/);
        const language = m ? m[1].toLowerCase() : "";
        const code = (codeEl.textContent || "").replace(/\r\n/g, "\n").replace(/\n$/, "");
        codeBlocks.push({ language, code });
      });

      const plainText = (contentRoot.innerText || contentRoot.textContent || "")
        .replace(/\n{3,}/g, "\n\n")
        .trim();

      return {
        cleanedHtml: contentRoot.innerHTML,
        plainText,
        thoughts,
        codeBlocks,
      };
    },
    {
      responseSelector,
      contentSelectors,
      thoughtsSelectors,
      idx: responseIndex,
      wantThoughts: includeThoughts,
    },
  );

  return finalizeExtraction(raw, includeThoughts);
}

export async function extractConversationTurns(
  page: Page,
  options: { lastNTurns: number; includeThoughts: boolean },
): Promise<ConversationTurn[]> {
  const userSel = combinedSelector(SELECTORS.userQuery);
  const respSel = combinedSelector(SELECTORS.modelResponse);

  const counts = await page.evaluate(
    ({ uSel, rSel }) => {
      const users = Array.from(document.querySelectorAll(uSel)).map((el) =>
        (el.textContent || "").trim(),
      );
      const responseCount = document.querySelectorAll(rSel).length;
      return { users, responseCount };
    },
    { uSel: userSel, rSel: respSel },
  );

  const totalTurns = Math.max(counts.users.length, counts.responseCount);
  if (totalTurns === 0) return [];

  const startIdx = Math.max(0, totalTurns - options.lastNTurns);
  const turns: ConversationTurn[] = [];

  for (let i = startIdx; i < totalTurns; i++) {
    const userText = counts.users[i] ?? "";
    const extracted =
      i < counts.responseCount
        ? await extractResponseByIndex(page, i, options.includeThoughts)
        : { markdown: "", plainText: "", codeBlocks: [], sources: [], images: [] };

    turns.push({
      index: i,
      userText,
      assistantMarkdown: extracted.markdown,
      assistantPlainText: extracted.plainText,
      ...(extracted.thoughts ? { thoughts: extracted.thoughts } : {}),
      codeBlocks: extracted.codeBlocks,
    });
  }

  return turns;
}

export interface WaitForCompletionOptions {
  prevResponseCount: number;
  prevLastResponseHtmlLength: number;
  timeoutMs: number;
  quiescenceMs: number;
  includeThoughts: boolean;
  connectionMode: ConnectionMode;
  signal: AbortSignal;
}

export interface WaitForCompletionResult {
  response: SendMessageResponse;
  turnIndex: number | null;
  gateSnapshot?: SessionSnapshot;
}

async function readStreamProbe(page: Page): Promise<{
  responseCount: number;
  stopVisible: boolean;
  busyVisible: boolean;
  actionBarVisible: boolean;
  lastHtmlLength: number;
  lastHtmlHash: string;
  lastHtmlNonEmpty: boolean;
  bannerText: string | null;
}> {
  const respSel = combinedSelector(SELECTORS.modelResponse);
  const stopSel = combinedSelector(SELECTORS.stopButton);
  const busySel = combinedSelector(SELECTORS.responseBusy);
  const actionSel = combinedSelector(SELECTORS.responseActions);
  const contentSels = [...SELECTORS.responseContent];
  const bannerSel = combinedSelector(SELECTORS.errorBanner);

  return page.evaluate(
    ({ rSel, sSel, bSel, aSel, cSels, errSel }) => {
      const isElVisible = (el: Element | null): boolean => {
        if (!el) return false;
        const style = window.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
          return false;
        }
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };

      const responses = Array.from(document.querySelectorAll(rSel));
      const responseCount = responses.length;
      const last = responses[responseCount - 1] ?? null;

      const stopVisible = Array.from(document.querySelectorAll(sSel)).some(isElVisible);
      const busyVisible = last
        ? Array.from(last.querySelectorAll(bSel)).some(isElVisible)
        : false;
      const actionBarVisible = last
        ? Array.from(last.querySelectorAll(aSel)).some(isElVisible)
        : false;

      let lastHtml = "";
      if (last) {
        let contentEl: Element = last;
        for (const sel of cSels) {
          const found = last.querySelector(sel);
          if (found) {
            contentEl = found;
            break;
          }
        }
        lastHtml = contentEl.innerHTML;
      }

      let bannerText: string | null = null;
      for (const el of Array.from(document.querySelectorAll(errSel))) {
        if (isElVisible(el)) {
          const t = (el.textContent || "").trim();
          if (t) {
            bannerText = t;
            break;
          }
        }
      }

      let hash = 0x811c9dc5;
      for (let index = 0; index < lastHtml.length; index++) {
        hash = Math.imul(hash ^ lastHtml.charCodeAt(index), 0x01000193);
      }
      return {
        responseCount,
        stopVisible,
        busyVisible,
        actionBarVisible,
        lastHtmlLength: lastHtml.length,
        lastHtmlHash: (hash >>> 0).toString(16).padStart(8, "0"),
        lastHtmlNonEmpty: lastHtml.trim().length > 0,
        bannerText,
      };
    },
    {
      rSel: respSel,
      sSel: stopSel,
      bSel: busySel,
      aSel: actionSel,
      cSels: contentSels,
      errSel: bannerSel,
    },
  );
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function resolveSubmittedTurnIndex(
  responseCount: number,
  lastHtmlLength: number,
  prevResponseCount: number,
  prevLastResponseHtmlLength: number,
): number | null {
  if (responseCount > prevResponseCount) {
    return responseCount - 1;
  }
  // Only allow in-place growth attribution when no prior response existed
  // (first turn). In multi-turn chats, minor mutations on the previous turn
  // (tooltips, citations, lazy images) must never be misattributed to the new turn.
  if (prevResponseCount === 0 && responseCount > 0 && lastHtmlLength > prevLastResponseHtmlLength) {
    return responseCount - 1;
  }
  return null;
}

/**
 * Two-phase streaming quiescence detector:
 * Phase 1: Wait for a response node belonging to the newly submitted turn (or Stop/busy indicator).
 * Phase 2: Wait until a response belonging to this turn exists, Stop & busy indicators vanish,
 * AND response HTML remains unchanged for `quiescenceMs` continuously.
 */
export async function waitForResponseCompletion(
  page: Page,
  options: WaitForCompletionOptions,
): Promise<WaitForCompletionResult> {
  const startedAt = Date.now();
  const deadline = startedAt + options.timeoutMs;
  const phase1Deadline = startedAt + Math.min(15_000, options.timeoutMs);
  const pollMs = 200;

  let started = false;
  let lastObservedHash = "";
  let lastObservedLength = 0;
  let stableSince: number | null = null;
  let lastBanner: string | null = null;
  let bannerSince: number | null = null;

  while (Date.now() < deadline) {
    if (options.signal.aborted) {
      const probe = await readStreamProbe(page).catch(() => null);
      const targetIdx = probe
        ? resolveSubmittedTurnIndex(
            probe.responseCount,
            probe.lastHtmlLength,
            options.prevResponseCount,
            options.prevLastResponseHtmlLength,
          )
        : null;
      const extracted =
        targetIdx !== null
          ? await extractResponseByIndex(page, targetIdx, options.includeThoughts)
          : { markdown: "", plainText: "", codeBlocks: [], sources: [], images: [] };
      return {
        turnIndex: targetIdx,
        response: {
          ...extracted,
          stoppedEarly: true,
          timedOut: false,
          durationMs: Date.now() - startedAt,
          ...(lastBanner ? { uiBanner: lastBanner } : {}),
        },
      };
    }

    const gate = await inspectSession(page, options.connectionMode);
    if (
      gate.status === "needs_login" ||
      gate.status === "needs_human_verification" ||
      gate.status === "disconnected"
    ) {
      return {
        turnIndex: null,
        gateSnapshot: gate,
        response: {
          markdown: "",
          plainText: "",
          codeBlocks: [],
          sources: [],
          images: [],
          stoppedEarly: true,
          timedOut: false,
          durationMs: Date.now() - startedAt,
        },
      };
    }

    const probe = await readStreamProbe(page);
    const now = Date.now();

    if (probe.bannerText) {
      if (lastBanner !== probe.bannerText) {
        lastBanner = probe.bannerText;
        bannerSince = now;
      }
    } else {
      lastBanner = null;
      bannerSince = null;
    }

    const targetIdx = resolveSubmittedTurnIndex(
      probe.responseCount,
      probe.lastHtmlLength,
      options.prevResponseCount,
      options.prevLastResponseHtmlLength,
    );

    if (!started) {
      if (targetIdx !== null || probe.stopVisible || probe.busyVisible) {
        started = true;
        if (targetIdx !== null) {
          lastObservedHash = probe.lastHtmlHash;
          lastObservedLength = probe.lastHtmlLength;
        }
      } else if (lastBanner && bannerSince !== null && now - bannerSince >= 600) {
        return {
          turnIndex: null,
          response: {
            markdown: "",
            plainText: "",
            codeBlocks: [],
            sources: [],
            images: [],
            stoppedEarly: false,
            timedOut: false,
            durationMs: now - startedAt,
            uiBanner: lastBanner,
          },
        };
      } else if (now >= phase1Deadline) {
        break;
      }
    }

    if (started) {
      const isBusy = probe.stopVisible || probe.busyVisible;

      // Never let an old turn's response satisfy quiescence before a new turn node exists
      if (targetIdx === null) {
        stableSince = null;
        if (!isBusy && lastBanner && bannerSince !== null && now - bannerSince >= 800) {
          return {
            turnIndex: null,
            response: {
              markdown: "",
              plainText: "",
              codeBlocks: [],
              sources: [],
              images: [],
              stoppedEarly: false,
              timedOut: false,
              durationMs: now - startedAt,
              uiBanner: lastBanner,
            },
          };
        }
        if (!isBusy && now >= phase1Deadline) {
          break;
        }
      } else {
        const hasContentOrActions = probe.lastHtmlNonEmpty || probe.actionBarVisible;
        if (isBusy || probe.lastHtmlHash !== lastObservedHash || probe.lastHtmlLength !== lastObservedLength) {
          lastObservedHash = probe.lastHtmlHash;
          lastObservedLength = probe.lastHtmlLength;
          stableSince = null;
        } else if (hasContentOrActions) {
          if (stableSince === null) {
            stableSince = now;
          }
          if (now - stableSince >= options.quiescenceMs) {
            const extracted = await extractResponseByIndex(
              page,
              targetIdx,
              options.includeThoughts,
            );
            return {
              turnIndex: targetIdx,
              response: {
                ...extracted,
                stoppedEarly: false,
                timedOut: false,
                durationMs: Date.now() - startedAt,
                ...(lastBanner ? { uiBanner: lastBanner } : {}),
              },
            };
          }
        } else if (lastBanner && bannerSince !== null && now - bannerSince >= 800) {
          return {
            turnIndex: targetIdx,
            response: {
              markdown: "",
              plainText: "",
              codeBlocks: [],
              sources: [],
              images: [],
              stoppedEarly: false,
              timedOut: false,
              durationMs: Date.now() - startedAt,
              uiBanner: lastBanner,
            },
          };
        }
      }
    }

    await sleepAbortable(pollMs, options.signal);
  }

  // Timed out: return partial ONLY if a response belongs to the submitted turn
  const finalProbe = await readStreamProbe(page).catch(() => null);
  const targetIdx = finalProbe
    ? resolveSubmittedTurnIndex(
        finalProbe.responseCount,
        finalProbe.lastHtmlLength,
        options.prevResponseCount,
        options.prevLastResponseHtmlLength,
      )
    : null;
  const extracted =
    targetIdx !== null
      ? await extractResponseByIndex(page, targetIdx, options.includeThoughts)
      : { markdown: "", plainText: "", codeBlocks: [], sources: [], images: [] };

  return {
    turnIndex: targetIdx,
    response: {
      ...extracted,
      stoppedEarly: false,
      timedOut: true,
      durationMs: Date.now() - startedAt,
      ...(lastBanner ? { uiBanner: lastBanner } : {}),
    },
  };
}
