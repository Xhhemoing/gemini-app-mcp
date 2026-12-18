import type { Page } from "playwright";
import { combinedSelector, SELECTORS } from "../browser/selectors.js";
import {
  extractConversationIdFromUrl,
  isConfiguredOrigin,
} from "../core/primitives.js";
import type { ConversationSummary } from "../types.js";

export async function ensureSidebarOpen(page: Page): Promise<boolean> {
  const convItems = page.locator(combinedSelector(SELECTORS.conversationItem));
  if ((await convItems.count().catch(() => 0)) > 0) {
    const firstVisible = await convItems.first().isVisible().catch(() => false);
    if (firstVisible) return true;
  }

  const toggle = page.locator(combinedSelector(SELECTORS.sidebarToggle)).first();
  if (await toggle.isVisible().catch(() => false)) {
    await toggle.click();
    await convItems
      .first()
      .waitFor({ state: "visible", timeout: 3_000 })
      .catch(() => {});
    return true;
  }

  return false;
}

export async function listConversations(
  page: Page,
  options: { limit: number; query?: string },
): Promise<ConversationSummary[]> {
  await ensureSidebarOpen(page);

  const itemSel = combinedSelector(SELECTORS.conversationItem);
  const currentUrl = page.url();
  const currentId = extractConversationIdFromUrl(currentUrl);
  const origin = new URL(currentUrl).origin;

  const rawItems = await page.evaluate(
    ({ sel, baseOrigin, activeId }) => {
      const elements = Array.from(document.querySelectorAll(sel));
      const seen = new Set<string>();
      const results: Array<{
        id: string;
        title: string;
        url: string;
        pinned: boolean;
        active: boolean;
      }> = [];

      for (const el of elements) {
        const style = window.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden") continue;

        const anchor = el.tagName === "A" ? el : el.querySelector("a[href]");
        const rawHref = anchor?.getAttribute("href") || el.getAttribute("data-conversation-id") || "";
        let id = "";
        let resolvedUrl = "";

        if (rawHref.startsWith("http://") || rawHref.startsWith("https://")) {
          resolvedUrl = rawHref;
          const m = rawHref.match(/\/app\/([a-zA-Z0-9_-]{3,})/);
          id = m ? m[1] : rawHref;
        } else if (rawHref.startsWith("/")) {
          resolvedUrl = `${baseOrigin}${rawHref}`;
          const m = rawHref.match(/\/app\/([a-zA-Z0-9_-]{3,})/);
          id = m ? m[1] : rawHref;
        } else if (rawHref) {
          id = rawHref;
          resolvedUrl = `${baseOrigin}/app/${rawHref}`;
        }

        if (!id || seen.has(id)) continue;
        seen.add(id);

        const title = (el.textContent || "").replace(/\s+/g, " ").trim() || "(Untitled)";
        const pinned =
          el.getAttribute("data-pinned") === "true" ||
          Boolean(el.querySelector('[data-mat-icon-name="push_pin"], [aria-label*="Pinned" i]'));
        const active =
          (activeId !== null && id === activeId) ||
          el.getAttribute("aria-current") === "page" ||
          el.classList.contains("selected") ||
          el.classList.contains("active");

        results.push({ id, title, url: resolvedUrl, pinned, active });
      }
      return results;
    },
    { sel: itemSel, baseOrigin: origin, activeId: currentId },
  );

  const filter = options.query?.trim().toLowerCase();
  const filtered = filter
    ? rawItems.filter(
        (item) =>
          item.title.toLowerCase().includes(filter) ||
          item.id.toLowerCase().includes(filter),
      )
    : rawItems;

  return filtered.slice(0, options.limit);
}

export async function startNewChat(page: Page, appUrl: string): Promise<void> {
  const prevId = extractConversationIdFromUrl(page.url());
  const configuredOrigin = new URL(appUrl).origin;
  const newChatBtn = page.locator(combinedSelector(SELECTORS.newChatButton)).first();
  if (await newChatBtn.isVisible().catch(() => false)) {
    await newChatBtn.click();
    const navDeadline = Date.now() + 5_000;
    while (Date.now() < navDeadline) {
      if (extractConversationIdFromUrl(page.url()) === null) break;
      await page.waitForTimeout(150);
    }
    if (extractConversationIdFromUrl(page.url()) !== null) {
      await page.goto(appUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
    }
  } else {
    await page.goto(appUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
  }

  await page
    .locator(combinedSelector(SELECTORS.composer))
    .first()
    .waitFor({ state: "visible", timeout: 10_000 });

  const afterUrl = page.url();
  let afterOrigin = "";
  try {
    afterOrigin = new URL(afterUrl).origin;
  } catch {
    afterOrigin = "";
  }
  if (afterOrigin !== configuredOrigin) {
    throw new Error(
      `startNewChat landed on unexpected origin "${afterOrigin || afterUrl}" (expected "${configuredOrigin}").`,
    );
  }
  const afterId = extractConversationIdFromUrl(afterUrl);
  if (afterId !== null) {
    if (prevId && afterId === prevId) {
      throw new Error(`startNewChat failed to leave previous conversation "${prevId}".`);
    }
    throw new Error(`startNewChat landed on existing conversation "${afterId}" instead of a blank chat.`);
  }
}

export function normalizeConversationTarget(
  conversationIdOrUrl: string,
  appUrl: string,
): { id: string; url: string } {
  const trimmed = conversationIdOrUrl.trim();
  const configured = new URL(appUrl);

  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    const parsed = new URL(trimmed);
    if (parsed.origin !== configured.origin) {
      throw new Error(
        `Conversation URL origin "${parsed.origin}" does not match configured Gemini origin "${configured.origin}".`,
      );
    }
    const id = extractConversationIdFromUrl(trimmed);
    if (!id) {
      throw new Error(`Could not extract conversationId from URL "${trimmed}".`);
    }
    return { id, url: parsed.toString() };
  }

  const cleanId = trimmed.replace(/^\/?app\//, "");
  if (!/^[a-zA-Z0-9_-]{3,}$/.test(cleanId)) {
    throw new Error(`Invalid conversationId "${conversationIdOrUrl}".`);
  }

  const basePath = configured.pathname.endsWith("/app")
    ? configured.pathname
    : `${configured.pathname.replace(/\/$/, "")}/app`;
  return {
    id: cleanId,
    url: `${configured.origin}${basePath}/${cleanId}`,
  };
}

async function findExactSidebarLinkIndex(
  page: Page,
  targetId: string,
  expectedOrigin: string,
): Promise<number> {
  const itemSel = combinedSelector(SELECTORS.conversationItem);
  return page.evaluate(
    ({ sel, wantedId, origin }) => {
      const items = Array.from(document.querySelectorAll(sel));
      for (let i = 0; i < items.length; i++) {
        const el = items[i];
        const style = window.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden") continue;
        const anchor = el.tagName === "A" ? el : el.querySelector("a[href]");
        const rawHref = anchor?.getAttribute("href");
        if (!rawHref) continue;
        try {
          const resolved = new URL(rawHref, window.location.href);
          if (resolved.origin !== origin) continue;
          const m = resolved.pathname.match(/\/(?:app|gem\/[^/]+)\/([a-zA-Z0-9_-]{3,})(?:\/|$)/);
          if (m && m[1] === wantedId) {
            return i;
          }
        } catch {
          // Ignore malformed hrefs
        }
      }
      return -1;
    },
    { sel: itemSel, wantedId: targetId, origin: expectedOrigin },
  );
}

async function waitForRouteMatch(
  page: Page,
  targetId: string,
  appUrl: string,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const currentUrl = page.url();
    if (
      isConfiguredOrigin(currentUrl, appUrl) &&
      extractConversationIdFromUrl(currentUrl) === targetId
    ) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

export async function openConversation(
  page: Page,
  appUrl: string,
  conversationIdOrUrl: string,
): Promise<string> {
  const target = normalizeConversationTarget(conversationIdOrUrl, appUrl);
  const configuredOrigin = new URL(appUrl).origin;

  if (
    isConfiguredOrigin(page.url(), appUrl) &&
    extractConversationIdFromUrl(page.url()) === target.id
  ) {
    return target.id;
  }

  // Try exact-ID sidebar link click first to preserve SPA state without substring collisions
  const exactIndex = await findExactSidebarLinkIndex(page, target.id, configuredOrigin);
  let matched = false;
  if (exactIndex >= 0) {
    const link = page.locator(combinedSelector(SELECTORS.conversationItem)).nth(exactIndex);
    if (await link.isVisible().catch(() => false)) {
      await link.click();
      matched = await waitForRouteMatch(page, target.id, appUrl, 3_000);
    }
  }

  if (!matched) {
    await page.goto(target.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    matched = await waitForRouteMatch(page, target.id, appUrl, 5_000);
  }

  // If redirected off-origin (e.g. Google login / verification gate), let caller's gate check report it
  if (!matched && isConfiguredOrigin(page.url(), appUrl)) {
    throw new Error(
      `Failed to confirm navigation to conversation "${target.id}" (active URL: "${page.url()}").`,
    );
  }

  await page
    .locator(combinedSelector(SELECTORS.composer))
    .first()
    .waitFor({ state: "visible", timeout: 10_000 })
    .catch(() => {});

  return target.id;
}
