import { describe, expect, it, vi } from "vitest";
import type { Page } from "playwright";
import { inspectSession, isAllowedGeminiAppUrl, isVerificationUrl, waitForReady } from "../src/dom/gates.js";

function fakePage(url: string, opts?: { composerVisible?: boolean; innerTextDelayMs?: number }): Page {
  const composerVisible = opts?.composerVisible ?? true;
  const innerTextDelayMs = opts?.innerTextDelayMs ?? 0;
  const locator = (selector: string) => {
    const isComposer = selector.includes("ql-editor") || selector.includes("contenteditable");
    const isModelSwitcher = selector.includes("bard-mode-menu-button") || selector.includes("model");
    const visible = isComposer ? composerVisible : isModelSwitcher;
    const single = {
      isVisible: async () => visible,
      innerText: async ({ timeout }: { timeout?: number } = {}) => {
        if (innerTextDelayMs > 0) {
          const cap = timeout ?? 30_000;
          if (innerTextDelayMs > cap) {
            throw new Error("Timeout exceeded");
          }
          await new Promise((r) => setTimeout(r, innerTextDelayMs));
        }
        return isModelSwitcher ? "4 Neon" : "";
      },
      locator: () => ({ count: async () => 0, nth: () => ({ isVisible: async () => false }) }),
    };
    return {
      count: async () => (visible ? 1 : 0),
      nth: () => single,
      first: () => single,
    };
  };
  return {
    isClosed: () => false,
    url: () => url,
    title: async () => "Google Gemini",
    locator,
  } as unknown as Page;
}

describe("Wave 13 gates origin, verification URL, and timeout guards", () => {
  it("matches verification URLs strictly on Google host + pathname, ignoring query/fragment", () => {
    expect(isVerificationUrl("https://www.google.com/sorry/index?continue=https://gemini.google.com")).toBe(true);
    expect(isVerificationUrl("https://accounts.google.com/v3/signin/challenge/pwd")).toBe(true);
    expect(isVerificationUrl("https://gemini.google.com/app?ref=/challenge/demo#/recaptcha/test")).toBe(false);
    expect(isVerificationUrl("https://evil.example/challenge/foo")).toBe(false);
  });

  it("enforces Gemini origin boundary and blocks arbitrary websites from reporting ready", async () => {
    expect(isAllowedGeminiAppUrl("https://gemini.google.com/app")).toBe(true);
    expect(isAllowedGeminiAppUrl("https://docs.google.com/document/d/123")).toBe(false);
    expect(isAllowedGeminiAppUrl("https://evil.example/app")).toBe(false);
    expect(isAllowedGeminiAppUrl("https://127.0.0.1:4321/app", "https://gemini.google.com")).toBe(false);

    const evilSnap = await inspectSession(fakePage("https://docs.google.com/document/d/123"), "cdp");
    expect(evilSnap.status).toBe("error");
    expect(evilSnap.actionRequired).toContain("unexpected origin");

    const okSnap = await inspectSession(fakePage("https://gemini.google.com/app"), "cdp");
    expect(okSnap.status).toBe("ready");
  });

  it("bounds innerText timeout and never reports disconnected as timedOut in waitForReady", async () => {
    const stalledPage = fakePage("https://gemini.google.com/app", {
      composerVisible: true,
      innerTextDelayMs: 5_000,
    });
    const start = Date.now();
    const res = await waitForReady(stalledPage, "cdp", 300, 50);
    expect(Date.now() - start).toBeLessThan(1_500);
    expect(res.session.status).toBe("ready");

    const closedPage = { isClosed: () => true } as unknown as Page;
    const disc = await waitForReady(closedPage, "cdp", 0, 50);
    expect(disc.ok).toBe(false);
    expect(disc.timedOut).toBe(false);
    expect(disc.session.status).toBe("disconnected");
  });

  it("models.ts and chat.ts honor authUser isolation, ready status, and job error propagation", async () => {
    const { registerModelTools } = await import("../src/tools/models.js");
    const { registerChatTools } = await import("../src/tools/chat.js");
    const handlers = new Map<string, (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>>();
    const server = {
      registerTool: (name: string, _cfg: unknown, fn: (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>) => {
        handlers.set(name, fn);
      },
    } as never;
    const inspectSessionMock = vi.fn(async () => ({
      status: "needs_login",
      url: "https://accounts.google.com",
      conversationId: null,
      title: null,
      currentModel: null,
      connectionMode: "extension",
    }));
    const driver = {
      listModels: vi.fn(async () => ({ currentModel: "Neon", models: ["Neon"] })),
      selectModel: vi.fn(async () => ({ previousModel: "Neon", selectedModel: "Carbon" })),
      inspectSession: inspectSessionMock,
    } as never;
    const jobManager = {
      withExclusiveLease: async (_name: string, fn: () => Promise<unknown>) => ({ acquired: true, value: await fn() }),
      submitAsk: vi.fn(async () => ({
        ok: false,
        job: {
          jobId: "job_fail_1",
          status: "failed",
          error: "RATE_LIMITED",
          session: { status: "ready", url: "https://gemini.google.com/app", conversationId: null, title: null, currentModel: "Neon", connectionMode: "extension" },
          turnIndex: 0,
        },
      })),
    } as never;

    registerModelTools(server, driver, jobManager, true);
    registerChatTools(server, driver, jobManager);

    const listRes = JSON.parse((await handlers.get("gemini_list_models")!({ authUser: "1" })).content[0].text);
    expect(listRes.ok).toBe(true);
    expect(listRes.session).toBeUndefined();

    const selRes = JSON.parse((await handlers.get("gemini_select_model")!({ model: "Carbon" })).content[0].text);
    expect(selRes.ok).toBe(false);

    const sendRes = JSON.parse((await handlers.get("gemini_send_message")!({ prompt: "hi", newChat: false, keepInHistory: true, waitForCompletion: true, includeThoughts: false, timeoutMs: 30_000 })).content[0].text);
    expect(sendRes.ok).toBe(false);
    expect(sendRes.status).toBe("failed");
    expect(sendRes.error).toBe("RATE_LIMITED");
  });
});
