import type { Page } from "playwright";
import { combinedSelector, SELECTORS } from "../browser/selectors.js";
import { extractConversationIdFromUrl } from "../core/primitives.js";
import type { ConnectionMode, SessionSnapshot, SessionStatus } from "../types.js";

const LOGIN_HOST_PATTERN = /^(accounts|workspace)\.google\.com$/i;
const GEMINI_HOST_PATTERN = /^gemini\.google\.com$/i;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const DEFAULT_TEXT_READ_TIMEOUT_MS = 1_500;

export function isVerificationUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.toLowerCase();
    const isGoogleHost = host === "google.com" || host.endsWith(".google.com");
    return (
      isGoogleHost &&
      (pathname.startsWith("/sorry") ||
        pathname.includes("/challenge/") ||
        pathname.includes("/recaptcha/") ||
        (host === "accounts.google.com" && pathname.startsWith("/v3/signin/challenge")))
    );
  } catch {
    return false;
  }
}

export function isAllowedGeminiAppUrl(rawUrl: string, expectedOrigin?: string): boolean {
  if (!expectedOrigin && rawUrl === "about:blank") return true;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    if (expectedOrigin) {
      return parsed.origin === new URL(expectedOrigin).origin;
    }
    const host = parsed.hostname.toLowerCase();
    return GEMINI_HOST_PATTERN.test(host) || LOOPBACK_HOSTS.has(host);
  } catch {
    return false;
  }
}

async function hasAnyVisible(page: Page, selectors: readonly string[]): Promise<boolean> {
  const combined = combinedSelector(selectors);
  const loc = page.locator(combined);
  const count = await loc.count().catch(() => 0);
  const limit = Math.min(count, 8);
  for (let i = 0; i < limit; i++) {
    const visible = await loc
      .nth(i)
      .isVisible()
      .catch(() => false);
    if (visible) return true;
  }
  return false;
}

async function readFirstVisibleText(
  page: Page,
  selectors: readonly string[],
  deadlineMs?: number,
): Promise<string | null> {
  for (const selector of selectors) {
    let boundedTimeout = DEFAULT_TEXT_READ_TIMEOUT_MS;
    if (deadlineMs !== undefined) {
      const remaining = deadlineMs - Date.now();
      if (remaining <= 0) return null;
      boundedTimeout = Math.min(DEFAULT_TEXT_READ_TIMEOUT_MS, remaining);
    }
    const loc = page.locator(selector).first();
    const visible = await loc.isVisible().catch(() => false);
    if (!visible) continue;
    if (deadlineMs !== undefined) {
      const remaining = deadlineMs - Date.now();
      if (remaining <= 0) return null;
      boundedTimeout = Math.min(DEFAULT_TEXT_READ_TIMEOUT_MS, remaining);
    }
    const text = await loc.innerText({ timeout: boundedTimeout }).catch(() => "");
    const cleaned = text.replace(/\s+/g, " ").trim();
    if (cleaned.length > 0) return cleaned;
  }
  return null;
}

function cleanPageTitle(rawTitle: string): string | null {
  const cleaned = rawTitle
    .replace(/\s*[-–|]\s*Google Gemini$/i, "")
    .replace(/^Google Gemini$/i, "")
    .replace(/^Gemini$/i, "")
    .trim();
  return cleaned.length > 0 ? cleaned : null;
}

/**
 * Passively inspects the current Gemini page state without clicking, typing,
 * or modifying the DOM in any way.
 */
export async function inspectSession(
  page: Page | null,
  connectionMode: ConnectionMode,
  options?: { expectedOrigin?: string; deadlineMs?: number },
): Promise<SessionSnapshot> {
  if (!page || page.isClosed()) {
    return {
      status: "disconnected",
      url: "",
      conversationId: null,
      title: null,
      currentModel: null,
      connectionMode,
      actionRequired: "Browser session is not connected. Call gemini_status with ensureOpen=true.",
    };
  }

  let url = "";
  try {
    url = page.url();
  } catch {
    return {
      status: "disconnected",
      url: "",
      conversationId: null,
      title: null,
      currentModel: null,
      connectionMode,
    };
  }

  const conversationId = extractConversationIdFromUrl(url);

  let host = "";
  try {
    host = new URL(url).hostname;
  } catch {
    host = "";
  }

  // 1. Human verification / CAPTCHA / 2FA challenge gate (highest priority, NEVER interact)
  const verificationByUrl = isVerificationUrl(url);
  const verificationByDom = await hasAnyVisible(page, SELECTORS.humanVerification);
  if (verificationByUrl || verificationByDom) {
    return {
      status: "needs_human_verification",
      url,
      conversationId,
      title: null,
      currentModel: null,
      connectionMode,
      actionRequired:
        "Human verification (CAPTCHA / 2FA / security challenge) detected in the visible browser window. Please complete it manually, then call gemini_wait_for_ready.",
    };
  }

  // 2. Login gate
  const loginByHost = LOGIN_HOST_PATTERN.test(host);
  const [composerVisible, signInVisible, accountVisible] = await Promise.all([
    hasAnyVisible(page, SELECTORS.composer),
    hasAnyVisible(page, SELECTORS.signInTriggers),
    hasAnyVisible(page, SELECTORS.authenticatedAccount),
  ]);

  if (loginByHost || (signInVisible && !accountVisible)) {
    return {
      status: "needs_login",
      url,
      conversationId,
      title: null,
      currentModel: null,
      connectionMode,
      actionRequired:
        "Please sign in to your Google account in the visible browser window, then call gemini_wait_for_ready.",
    };
  }

  // 2b. Origin boundary: never treat an unexpected website's contenteditable as Gemini ready
  if (!isAllowedGeminiAppUrl(url, options?.expectedOrigin)) {
    return {
      status: "error",
      url,
      conversationId: null,
      title: null,
      currentModel: null,
      connectionMode,
      actionRequired: `Managed tab is on unexpected origin "${host || url || "unknown"}". Navigate to https://gemini.google.com/ first.`,
    };
  }

  // 3. Generating vs Ready
  const deadlineMs = options?.deadlineMs;
  const [stopVisible, lastResponseBusy, currentModel, rawTitle] = await Promise.all([
    hasAnyVisible(page, SELECTORS.stopButton),
    isLastResponseBusy(page),
    readFirstVisibleText(page, SELECTORS.modelSwitcherTrigger, deadlineMs),
    readConversationTitle(page, deadlineMs),
  ]);

  let status: SessionStatus;
  let actionRequired: string | undefined;

  if (stopVisible || lastResponseBusy) {
    status = "generating";
  } else if (composerVisible) {
    status = "ready";
  } else {
    status = "error";
    actionRequired =
      "Gemini composer was not found on the current page. Ensure the page finished loading and you are signed into Gemini App.";
  }

  return {
    status,
    url,
    conversationId,
    title: rawTitle,
    currentModel,
    connectionMode,
    ...(actionRequired ? { actionRequired } : {}),
  };
}

async function isLastResponseBusy(page: Page): Promise<boolean> {
  const responses = page.locator(combinedSelector(SELECTORS.modelResponse));
  const count = await responses.count().catch(() => 0);
  if (count === 0) return false;
  const last = responses.nth(count - 1);
  const busyLoc = last.locator(combinedSelector(SELECTORS.responseBusy));
  const busyCount = await busyLoc.count().catch(() => 0);
  for (let i = 0; i < Math.min(busyCount, 5); i++) {
    if (await busyLoc.nth(i).isVisible().catch(() => false)) {
      return true;
    }
  }
  return false;
}

async function readConversationTitle(page: Page, deadlineMs?: number): Promise<string | null> {
  const fromDom = await readFirstVisibleText(page, SELECTORS.conversationTitle, deadlineMs);
  if (fromDom) return fromDom;
  if (deadlineMs !== undefined && Date.now() >= deadlineMs) return null;
  const pageTitle = await page.title().catch(() => "");
  return cleanPageTitle(pageTitle);
}

/**
 * Passively polls session state until status becomes "ready" or timeout expires.
 * Never clicks, types, or dismisses challenges.
 */
export async function waitForReady(
  page: Page,
  connectionMode: ConnectionMode,
  timeoutMs: number,
  pollIntervalMs = 500,
  options?: { expectedOrigin?: string },
): Promise<{ ok: boolean; timedOut: boolean; session: SessionSnapshot }> {
  const budgetMs = Math.max(0, timeoutMs);
  const deadline = Date.now() + budgetMs;
  const inspectOpts = {
    ...options,
    ...(budgetMs > 0 ? { deadlineMs: deadline } : {}),
  };
  let snapshot = await inspectSession(page, connectionMode, inspectOpts);

  while (snapshot.status !== "ready" && Date.now() < deadline) {
    if (snapshot.status === "disconnected") {
      return { ok: false, timedOut: false, session: snapshot };
    }
    const left = deadline - Date.now();
    if (left <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollIntervalMs, left)));
    if (Date.now() >= deadline) break;
    snapshot = await inspectSession(page, connectionMode, inspectOpts);
  }

  if (snapshot.status === "disconnected") {
    return { ok: false, timedOut: false, session: snapshot };
  }
  const pastDeadline = budgetMs > 0 && Date.now() > deadline;
  const ok = snapshot.status === "ready" && !pastDeadline;
  return {
    ok,
    timedOut: !ok,
    session: snapshot,
  };
}
