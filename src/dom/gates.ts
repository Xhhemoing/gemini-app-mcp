import type { Page } from "playwright";
import { combinedSelector, SELECTORS } from "../browser/selectors.js";
import { extractConversationIdFromUrl } from "../browser/session-manager.js";
import type { ConnectionMode, SessionSnapshot, SessionStatus } from "../types.js";

const VERIFICATION_URL_PATTERN =
  /google\.com\/sorry|\/challenge\/|\/recaptcha\/|accounts\.google\.com\/v3\/signin\/challenge/i;

const LOGIN_HOST_PATTERN = /^(accounts|workspace)\.google\.com$/i;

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
): Promise<string | null> {
  for (const selector of selectors) {
    const loc = page.locator(selector).first();
    const visible = await loc.isVisible().catch(() => false);
    if (!visible) continue;
    const text = await loc.innerText().catch(() => "");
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
  const verificationByUrl = VERIFICATION_URL_PATTERN.test(url);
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

  // 3. Generating vs Ready
  const [stopVisible, lastResponseBusy, currentModel, rawTitle] = await Promise.all([
    hasAnyVisible(page, SELECTORS.stopButton),
    isLastResponseBusy(page),
    readFirstVisibleText(page, SELECTORS.modelSwitcherTrigger),
    readConversationTitle(page),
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

async function readConversationTitle(page: Page): Promise<string | null> {
  const fromDom = await readFirstVisibleText(page, SELECTORS.conversationTitle);
  if (fromDom) return fromDom;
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
): Promise<{ ok: boolean; timedOut: boolean; session: SessionSnapshot }> {
  const deadline = Date.now() + timeoutMs;
  let snapshot = await inspectSession(page, connectionMode);

  while (snapshot.status !== "ready" && Date.now() < deadline) {
    if (snapshot.status === "disconnected") {
      return { ok: false, timedOut: false, session: snapshot };
    }
    const remaining = deadline - Date.now();
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollIntervalMs, Math.max(remaining, 50))));
    snapshot = await inspectSession(page, connectionMode);
  }

  return {
    ok: snapshot.status === "ready",
    timedOut: snapshot.status !== "ready",
    session: snapshot,
  };
}
