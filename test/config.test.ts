import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  loadConfig,
  sanitizeUrlForLogs,
  validateAppUrl,
  validateCdpUrl,
  validateUserDataDir,
} from "../src/config.js";
import { extractConversationIdFromUrl } from "../src/browser/session-manager.js";
import { normalizeConversationTarget } from "../src/dom/sidebar.js";

describe("config & URL validation", () => {
  it("loads sane defaults when env and argv are empty", () => {
    const cfg = loadConfig([], { LOCALAPPDATA: "C:\\Users\\Test\\AppData\\Local" }, "win32");
    expect(cfg.driver).toBe("extension");
    expect(cfg.appUrl).toBe("https://gemini.google.com/app");
    expect(cfg.browserChannel).toBe("chrome");
    expect(cfg.headless).toBe(false);
    expect(cfg.cdpUrl).toBeUndefined();
    expect(cfg.quiescenceMs).toBe(1200);
    expect(cfg.userDataDir).toContain("gemini-app-mcp");
  });

  it("gives CLI flags precedence over env vars", () => {
    const cfg = loadConfig(
      [
        "--browser-channel",
        "msedge",
        "--headless",
        "--cdp-url",
        "http://127.0.0.1:9222/",
      ],
      {
        GEMINI_BROWSER_CHANNEL: "chrome",
        GEMINI_HEADLESS: "false",
        GEMINI_CDP_URL: "http://127.0.0.1:9333",
      },
      "win32",
    );
    expect(cfg.browserChannel).toBe("msedge");
    expect(cfg.driver).toBe("playwright");
    expect(cfg.headless).toBe(true);
    expect(cfg.cdpUrl).toBe("http://127.0.0.1:9222");
  });

  it("selects Playwright for CDP or explicit driver selection", () => {
    const cdpEnv = { GEMINI_CDP_URL: "http://127.0.0.1:9222" };
    expect(loadConfig([], cdpEnv).driver).toBe("playwright");
    expect(loadConfig([], { GEMINI_DRIVER: "playwright" }).driver).toBe("playwright");
    expect(loadConfig(["--driver", "extension"], cdpEnv).driver).toBe("extension");
  });

  it("rejects non-gemini app URLs unless allowLocalUrl is true for localhost", () => {
    expect(() => validateAppUrl("https://evil.example.com/app", false)).toThrow();
    expect(() => validateAppUrl("http://127.0.0.1:4567/app", false)).toThrow();
    expect(validateAppUrl("http://127.0.0.1:4567/app", true)).toBe(
      "http://127.0.0.1:4567/app",
    );
    expect(validateAppUrl("https://gemini.google.com/app", false)).toBe(
      "https://gemini.google.com/app",
    );
  });

  it("rejects system default Chrome/Edge User Data directories", () => {
    const fakeEnv = { LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local" };
    expect(() =>
      validateUserDataDir(
        "C:\\Users\\Alice\\AppData\\Local\\Google\\Chrome\\User Data",
        fakeEnv,
        "win32",
      ),
    ).toThrow(/default browser profile/i);

    expect(() =>
      validateUserDataDir(
        "C:\\Users\\Alice\\AppData\\Local\\Google\\Chrome\\User Data\\Default",
        fakeEnv,
        "win32",
      ),
    ).toThrow(/default browser profile/i);

    const safe = validateUserDataDir(
      "C:\\Users\\Alice\\AppData\\Local\\gemini-app-mcp\\profile",
      fakeEnv,
      "win32",
    );
    expect(path.resolve(safe)).toBe(
      path.resolve("C:\\Users\\Alice\\AppData\\Local\\gemini-app-mcp\\profile"),
    );
  });

  it("validates and sanitizes CDP URLs cleanly", () => {
    expect(validateCdpUrl("http://127.0.0.1:9222/")).toBe("http://127.0.0.1:9222");
    expect(validateCdpUrl("ws://127.0.0.1:9222/devtools/browser/abc")).toBe(
      "ws://127.0.0.1:9222/devtools/browser/abc",
    );
    expect(() => validateCdpUrl("file:///etc/passwd")).toThrow();
    expect(
      sanitizeUrlForLogs("ws://user:secret@127.0.0.1:9222/devtools/browser/tok?auth=123"),
    ).toBe("ws://127.0.0.1:9222");
  });

  it("extracts conversation IDs and normalizes targets", () => {
    expect(extractConversationIdFromUrl("https://gemini.google.com/app/abc123def")).toBe(
      "abc123def",
    );
    expect(extractConversationIdFromUrl("https://gemini.google.com/gem/mygem/conv999")).toBe(
      "conv999",
    );
    expect(extractConversationIdFromUrl("https://gemini.google.com/app")).toBeNull();

    expect(
      normalizeConversationTarget("conv_42", "https://gemini.google.com/app"),
    ).toEqual({
      id: "conv_42",
      url: "https://gemini.google.com/app/conv_42",
    });

    expect(() =>
      normalizeConversationTarget(
        "https://other.example.com/app/conv_42",
        "https://gemini.google.com/app",
      ),
    ).toThrow(/origin/i);
  });

  it("parses and deduplicates GEMINI_AUTH_USER_POOL and CLI --auth-user-pool", () => {
    const fromEnv = loadConfig([], { GEMINI_AUTH_USER_POOL: "0, 1, 0" }, "win32");
    expect(fromEnv.authUserPool).toEqual(["0", "1"]);
    const fromCli = loadConfig(["--auth-user-pool", "1,0"], { GEMINI_AUTH_USER_POOL: "0" }, "win32");
    expect(fromCli.authUserPool).toEqual(["1", "0"]);
    expect(() => loadConfig([], { GEMINI_AUTH_USER_POOL: "0,abc" }, "win32")).toThrow(/GEMINI_AUTH_USER_POOL/i);
  });
});
