import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Page } from "playwright";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isGeminiOrGateUrl, isTrustedAuthGateUrl, SessionManager } from "../src/browser/session-manager.js";
import { JobManager } from "../src/core/job-manager.js";
import { SessionStore } from "../src/core/session-store.js";
import { PlaywrightDriver } from "../src/drivers/playwright-driver.js";
import { createLogger } from "../src/logger.js";
import { registerHistoryTools } from "../src/tools/history.js";
import { registerStatusTools } from "../src/tools/status.js";
import type { AppConfig, SessionSnapshot } from "../src/types.js";
import type { GeminiDriver } from "../src/drivers/types.js";

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    appUrl: "https://gemini.google.com/app",
    userDataDir: path.join(os.tmpdir(), "gemini-w11-profile"),
    browserChannel: "chrome",
    headless: true,
    quiescenceMs: 50,
    defaultTimeoutMs: 5_000,
    debug: false,
    ...overrides,
  } as AppConfig;
}

describe("Wave 11 Playwright / SessionManager / History / Status guards", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!().catch(() => {});
    }
  });

  it("rejects arbitrary third-party URLs containing /challenge/, /recaptcha/, or query-embedded accounts.google.com", () => {
    const appUrl = "https://gemini.google.com/app";
    expect(isTrustedAuthGateUrl("https://bank.example/challenge/mfa")).toBe(false);
    expect(isTrustedAuthGateUrl("https://evil.test/?next=accounts.google.com")).toBe(false);
    expect(isTrustedAuthGateUrl("https://other.site/recaptcha/api")).toBe(false);
    expect(isTrustedAuthGateUrl("http://accounts.google.com/signin")).toBe(false);
    expect(isGeminiOrGateUrl("https://bank.example/challenge/mfa", appUrl)).toBe(false);
    expect(isGeminiOrGateUrl("https://evil.test/?next=accounts.google.com", appUrl)).toBe(false);

    expect(isTrustedAuthGateUrl("https://accounts.google.com/v3/signin")).toBe(true);
    expect(isTrustedAuthGateUrl("https://workspace.google.com/auth")).toBe(true);
    expect(isTrustedAuthGateUrl("https://www.google.com/sorry/index")).toBe(true);
    expect(isGeminiOrGateUrl("https://gemini.google.com/u/1/app", appUrl)).toBe(true);
  });

  it("PlaywrightDriver refuses to inject content.js or capture screenshot on auth/off-origin tabs and sanitizes URLs", async () => {
    const driver = new PlaywrightDriver(makeConfig(), createLogger(false));
    const addScriptTag = vi.fn();
    const screenshot = vi.fn(async () => Buffer.from("png"));
    const evaluate = vi.fn();
    const fakePage = {
      isClosed: () => false,
      url: () => "https://accounts.google.com/v3/signin?code=secret_oauth&state=xyz",
      addScriptTag,
      screenshot,
      evaluate,
      goto: vi.fn(),
      bringToFront: vi.fn(async () => {}),
    } as unknown as Page;

    vi.spyOn(driver.manager, "ensurePage").mockResolvedValue(fakePage);
    vi.spyOn(driver.manager, "getActivePageIfConnected").mockReturnValue(fakePage);

    const snap = await driver.inspectSession({ ensureOpen: true });
    expect(snap.status).toBe("needs_login");
    expect(snap.url).not.toContain("secret_oauth");
    expect(addScriptTag).not.toHaveBeenCalled();
    expect(evaluate).not.toHaveBeenCalled();

    await expect(driver.captureScreenshot({ fullPage: false })).rejects.toThrow(/Sign-In|gated/i);
    expect(screenshot).not.toHaveBeenCalled();
    expect(addScriptTag).not.toHaveBeenCalled();
  });

  it("PlaywrightDriver enforces authUser in listConversations and rejects conflicting URL slot vs authUser in openConversation", async () => {
    const driver = new PlaywrightDriver(makeConfig(), createLogger(false));
    let currentUrl = "https://gemini.google.com/u/0/app";
    const goto = vi.fn(async (url: string) => {
      currentUrl = url;
    });
    const fakePage = {
      isClosed: () => false,
      url: () => currentUrl,
      goto,
      evaluate: vi.fn(async (fn: unknown, arg?: { act?: string }) => {
        if (!arg) return true; // __geminiMcpContentApi loaded
        if (arg.act === "inspect_session") {
          return {
            status: "ready",
            url: currentUrl,
            conversationId: null,
            title: null,
            currentModel: "4 Neon",
            connectionMode: "persistent_profile",
          } satisfies SessionSnapshot;
        }
        if (arg.act === "list_conversations") {
          return [{ id: "c1", title: "Slot 2 Chat", url: "https://gemini.google.com/u/2/app/c1", pinned: false }];
        }
        return {};
      }),
      addScriptTag: vi.fn(),
      bringToFront: vi.fn(async () => {}),
    } as unknown as Page;

    vi.spyOn(driver.manager, "ensurePage").mockResolvedValue(fakePage);

    const listed = await driver.listConversations({ limit: 10, authUser: "2" });
    expect(goto).toHaveBeenCalledWith("https://gemini.google.com/u/2/app", expect.any(Object));
    expect(listed.conversations).toHaveLength(1);

    await expect(
      driver.openConversation("https://gemini.google.com/u/1/app/abc", { authUser: "0" }),
    ).rejects.toThrow(/Conflicting account slot/i);
  });

  it("SessionManager concurrent shutdown() awaits in-flight teardown instead of resolving early", async () => {
    const mgr = new SessionManager(makeConfig(), createLogger(false));
    let finishClose!: () => void;
    let closed = false;
    (mgr as unknown as { ownsBrowser: boolean; context: { close: () => Promise<void> } }).ownsBrowser = true;
    (mgr as unknown as { context: { close: () => Promise<void> } }).context = {
      close: () =>
        new Promise<void>((resolve) => {
          finishClose = () => {
            closed = true;
            resolve();
          };
        }),
    };

    const p1 = mgr.shutdown();
    const p2 = mgr.shutdown();
    let p2Done = false;
    void p2.then(() => {
      p2Done = true;
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(closed).toBe(false);
    expect(p2Done).toBe(false);

    finishClose();
    await Promise.all([p1, p2]);
    expect(closed).toBe(true);
    expect(p2Done).toBe(true);
  });

  it("gemini_screenshot refuses gated/off-origin tabs and gemini_get_conversation acquires exclusive lease even without conversationId", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-w11-tools-"));
    cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }));

    const tools = new Map<string, (args: Record<string, unknown>) => Promise<{ content: Array<{ text?: string }>; isError?: boolean }>>();
    const server = {
      registerTool: (name: string, _meta: unknown, handler: (args: Record<string, unknown>) => Promise<{ content: Array<{ text?: string }>; isError?: boolean }>) => {
        tools.set(name, handler);
      },
    } as unknown as McpServer;

    const captureScreenshot = vi.fn(async () => Buffer.from("png"));
    const extractRawConversation = vi.fn(async () => []);
    const fakeDriver = {
      connectionMode: "cdp",
      config: makeConfig({ outputRoot: tmpDir }),
      inspectSession: vi.fn(async () => ({
        status: "needs_login" as const,
        url: "https://accounts.google.com/signin",
        conversationId: null,
        title: null,
        currentModel: null,
        connectionMode: "cdp" as const,
        actionRequired: "Sign in required",
      })),
      captureScreenshot,
      extractRawConversation,
      ensureReady: vi.fn(async () => {}),
      openConversation: vi.fn(async () => ({ id: "c1" })),
      listConversations: vi.fn(async () => ({ conversations: [] })),
      probeStream: vi.fn(),
      getDiagnostics: () => ({}),
    } as unknown as GeminiDriver;

    const sessionStore = new SessionStore(path.join(tmpDir, "sessions.json"));
    const jobManager = new JobManager(fakeDriver, sessionStore);
    cleanups.push(async () => jobManager.dispose());

    registerStatusTools(server, fakeDriver, jobManager, true);
    registerHistoryTools(server, fakeDriver, jobManager, sessionStore, true);

    const shotRes = await tools.get("gemini_screenshot")!({
      outputPath: path.join(tmpDir, "shot.png"),
      fullPage: false,
      includeImage: true,
      bringToFront: false,
    });
    const shotJson = JSON.parse(shotRes.content[0]!.text!) as { ok: boolean };
    expect(shotJson.ok).toBe(false);
    expect(captureScreenshot).not.toHaveBeenCalled();

    // Hold exclusive lease and verify gemini_get_conversation without conversationId respects busy lease
    let releaseLease!: () => void;
    const leaseHeld = new Promise<void>((r) => {
      releaseLease = r;
    });
    let acquiredLease!: () => void;
    const leaseStarted = new Promise<void>((r) => {
      acquiredLease = r;
    });
    const holder = jobManager.withExclusiveLease("active_job_1", async () => {
      acquiredLease();
      await leaseHeld;
    });
    await leaseStarted;

    const convRes = await tools.get("gemini_get_conversation")!({
      lastNTurns: 5,
      includeThoughts: false,
    });
    const convJson = JSON.parse(convRes.content[0]!.text!) as { ok: boolean; busy?: boolean };
    expect(convJson.ok).toBe(false);
    expect(convJson.busy).toBe(true);
    expect(extractRawConversation).not.toHaveBeenCalled();

    releaseLease();
    await holder;
  });
});
