import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { mergeCrossReviewFinalMarkdown } from "../src/core/cross-review.js";
import { JobManager } from "../src/core/job-manager.js";
import { SessionStore } from "../src/core/session-store.js";
import { ExtensionDriver } from "../src/drivers/extension-driver.js";
import type { GeminiDriver } from "../src/drivers/types.js";
import { ExtensionBridgeServer } from "../src/extension/bridge.js";
import { createLogger } from "../src/logger.js";
import { createOpenAiCompatHandler } from "../src/openai-compat.js";
import type { AppConfig } from "../src/types.js";

function hmacHex(secret: string, msg: string): string {
  return crypto.createHmac("sha256", secret).update(msg, "utf8").digest("hex");
}

async function connectAuthWs(port: number, token: string, origin: string): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/gemini-mcp`, {
    headers: { Origin: origin },
  });
  await new Promise<void>((resolve, reject) => {
    let serverNonce = "";
    let clientNonce = "";
    ws.once("error", reject);
    ws.once("close", (code, reason) => {
      reject(new Error(`Closed before auth_ok: ${code} ${reason.toString()}`));
    });
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      if (msg.type === "challenge" && typeof msg.serverNonce === "string") {
        serverNonce = msg.serverNonce;
        clientNonce = crypto.randomBytes(24).toString("hex");
        ws.send(
          JSON.stringify({
            type: "auth",
            clientNonce,
            proof: hmacHex(token, `client-auth:${serverNonce}:${clientNonce}`),
            extensionVersion: "2.11.0",
          }),
        );
      } else if (msg.type === "auth_ok") {
        resolve();
      }
    });
  });
  return ws;
}

describe("v2.12 reliability deep-audit regression suite (Fixes 1..6)", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn().catch(() => {});
    }
  });

  it("Fix 1: caps attachment upload concurrency at <=2, retries transient failures/20s timeouts once without sibling abort, and emits per-file upload progress", async () => {
    const source = await fs.readFile("extension/background.js", "utf8");
    const noListener = { addListener: () => {} };
    let inFlightUploads = 0;
    let peakInFlightUploads = 0;
    const attemptsByFile = new Map<string, number>();
    const redirectsSeen: Array<string | undefined> = [];
    const progressEvents: Array<{ stage: string; keepalive?: boolean }> = [];
    let streamReqBody = "";

    const fetchMock = vi.fn(
      async (
        url: string,
        init?: {
          method?: string;
          redirect?: string;
          headers?: Record<string, string>;
          body?: unknown;
          signal?: AbortSignal;
        },
      ) => {
        if (url.endsWith("/app")) {
          return {
            ok: true,
            status: 200,
            type: "basic",
            text: async () =>
              `{"SNlM0e":"xsrf_fix1_tok","cfb2h":"boq_gemini-web-uiserver_20261208.01_p0"}`,
          };
        }
        if (url.includes("content-push.googleapis.com/upload")) {
          redirectsSeen.push(init?.redirect);
          const form = init?.body as FormData;
          const fileEntry = form.get("file") as File;
          const fileName = fileEntry.name;
          const attempt = (attemptsByFile.get(fileName) ?? 0) + 1;
          attemptsByFile.set(fileName, attempt);

          inFlightUploads += 1;
          peakInFlightUploads = Math.max(peakInFlightUploads, inFlightUploads);
          try {
            await new Promise((r) => setTimeout(r, 15));
            if (attempt === 1 && fileName === "shot-0.png") {
              throw new TypeError("Failed to fetch");
            }
            if (attempt === 1 && fileName === "shot-1.png") {
              // Simulate a 20s stalled upload that must abort via attemptTimeoutMs (20_000ms) and retry once
              await new Promise((_resolve, reject) => {
                init?.signal?.addEventListener(
                  "abort",
                  () => {
                    const err = new Error("The operation was aborted");
                    err.name = "AbortError";
                    reject(err);
                  },
                  { once: true },
                );
              });
            }
            if (attempt === 1 && fileName === "shot-2.png") {
              return {
                ok: false,
                status: 503,
                type: "basic",
                text: async () => "Service Unavailable",
              };
            }
            return {
              ok: true,
              status: 200,
              type: "basic",
              text: async () => `/contrib_service/ttl_1d/ok_${fileName}`,
            };
          } finally {
            inFlightUploads -= 1;
          }
        }
        if (url.includes("StreamGenerate")) {
          streamReqBody = decodeURIComponent(String(init?.body || ""));
          const inner = [
            null,
            ["c_upload_pool_1", "r_up_1"],
            null,
            null,
            [["rc_up_1", ["ALL_SIX_UPLOADED_ZERO_TAB"]]],
            "e6fa609c3fa255c0",
            null,
            null,
            "4 Neon",
          ];
          return {
            ok: true,
            status: 200,
            type: "basic",
            text: async () => `)]}'\n100\n${JSON.stringify([["wrb.fr", null, JSON.stringify(inner)]])}\n`,
          };
        }
        return { ok: false, status: 404, type: "basic", text: async () => "" };
      },
    );

    const context = vm.createContext({
      URL,
      URLSearchParams,
      AbortController,
      FormData,
      Blob,
      atob,
      TextDecoder,
      crypto: { randomUUID: () => "11111111-2222-3333-4444-555555555555" },
      // Accelerate only the 20_000ms single-attempt upload timeout & 600ms retry backoff
      setTimeout: (fn: () => void, ms?: number) =>
        setTimeout(fn, ms === 20_000 || ms === 600 ? 20 : ms),
      clearTimeout,
      fetch: fetchMock,
      onProgressHook: (p: { stage: string; keepalive?: boolean }) => progressEvents.push(p),
      chrome: {
        runtime: { onInstalled: noListener, onStartup: noListener, onMessage: noListener },
        alarms: { create() {}, onAlarm: noListener },
        storage: {
          local: { get: async () => ({ token: "t".repeat(32), enabled: false }), set: async () => {} },
          session: { get: async () => ({}), set: async () => {} },
        },
        tabs: { onRemoved: noListener, onUpdated: noListener, create: vi.fn() },
        action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
      },
    });

    vm.runInContext(source, context);

    const files = Array.from({ length: 6 }, (_, i) => ({
      name: `shot-${i}.png`,
      mimeType: "image/png",
      bytes: 4,
      base64: "iVBORw==",
    }));

    const res = (await vm.runInContext(
      `handleRpcMethod("fast_generate", ${JSON.stringify({
        prompt: "Audit 6 screenshots",
        model: "Neon",
        temporary: false,
        files,
      })}, onProgressHook);`,
      context,
    )) as { text: string };

    expect(res.text).toBe("ALL_SIX_UPLOADED_ZERO_TAB");
    expect(peakInFlightUploads).toBeLessThanOrEqual(2);
    expect(redirectsSeen.every((r) => r === "manual")).toBe(true);
    expect(attemptsByFile.get("shot-0.png")).toBe(2);
    expect(attemptsByFile.get("shot-1.png")).toBe(2);
    expect(attemptsByFile.get("shot-2.png")).toBe(2);
    for (let i = 0; i < 6; i++) {
      expect(streamReqBody).toContain(`/contrib_service/ttl_1d/ok_shot-${i}.png`);
    }
    const uploadingEvents = progressEvents.filter((e) => e.stage === "uploading");
    expect(uploadingEvents).toHaveLength(6);

    // Sibling isolation: a permanent 400 on file A must NOT abort in-flight sibling file B
    let siblingAborted = false;
    fetchMock.mockImplementation(async (url: string, init?: { body?: unknown; signal?: AbortSignal }) => {
      if (url.includes("content-push.googleapis.com/upload")) {
        const form = init?.body as FormData;
        const name = (form.get("file") as File).name;
        if (name === "bad-400.png") {
          return { ok: false, status: 400, type: "basic", text: async () => "bad" };
        }
        init?.signal?.addEventListener("abort", () => {
          siblingAborted = true;
        });
        await new Promise((r) => setTimeout(r, 40));
        return { ok: true, status: 200, type: "basic", text: async () => "/contrib_service/ttl_1d/good_b" };
      }
      return { ok: true, status: 200, type: "basic", text: async () => `{"SNlM0e":"xsrf_fix1_tok"}` };
    });

    await expect(
      vm.runInContext(
        `handleRpcMethod("fast_generate", ${JSON.stringify({
          prompt: "Sibling check",
          model: "Neon",
          files: [
            { name: "bad-400.png", mimeType: "image/png", bytes: 4, base64: "iVBORw==" },
            { name: "good-b.png", mimeType: "image/png", bytes: 4, base64: "iVBORw==" },
          ],
        })});`,
        context,
      ),
    ).rejects.toThrow(/FAST_UPLOAD_FALLBACK:/);
    expect(siblingAborted).toBe(false);
  });

  it("Fix 2: excludes create_image from inner[45]=1 ACL lock and falls back 403 -> ?authuser=slot -> credentials:omit -> explicit status", async () => {
    const source = await fs.readFile("extension/background.js", "utf8");
    const noListener = { addListener: () => {} };
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    let capturedInner: unknown[] = [];
    const imageFetchCalls: Array<{ url: string; credentials?: string }> = [];
    let fallbackScenario: "authuser_wins" | "omit_wins" | "all_403" = "authuser_wins";

    const fetchMock = vi.fn(async (url: string, init?: { body?: string; credentials?: string }) => {
      if (url.endsWith("/app")) {
        return {
          ok: true,
          status: 200,
          type: "basic",
          text: async () =>
            `{"SNlM0e":"xsrf_img_tok","cfb2h":"boq_gemini-web-uiserver_20261208.01_p0"}`,
        };
      }
      if (url.includes("StreamGenerate")) {
        const outer = JSON.parse(new URLSearchParams(String(init?.body || "")).get("f.req") || "[]");
        capturedInner = JSON.parse(outer[1]);
        const richBlock = [
          {
            "8": [
              [
                [
                  [
                    null,
                    null,
                    null,
                    [null, null, "Generated lotus", "https://lh3.googleusercontent.com/gg-dl/gen-img-403"],
                  ],
                  ["img_lotus_1"],
                ],
              ],
            ],
          },
        ];
        const cand: unknown[] = new Array(13).fill(null);
        cand[0] = "rc_img_1";
        cand[1] = ["Here is your image"];
        cand[12] = richBlock;
        const frame = [null, ["c_img_403", "r_img_1"], null, null, [cand], "e6fa609c3fa255c0", null, null, "4 Neon"];
        return {
          ok: true,
          status: 200,
          type: "basic",
          text: async () => `)]}'\n100\n${JSON.stringify([["wrb.fr", null, JSON.stringify(frame)]])}\n`,
        };
      }
      if (url.includes("lh3.googleusercontent.com/gg-dl/gen-img-403")) {
        imageFetchCalls.push({ url, credentials: init?.credentials });
        if (fallbackScenario === "authuser_wins" && url.includes("authuser=1") && init?.credentials === "include") {
          return {
            ok: true,
            status: 200,
            headers: { get: () => "image/png" },
            arrayBuffer: async () => pngBytes.buffer,
          };
        }
        if (fallbackScenario === "omit_wins" && init?.credentials === "omit") {
          return {
            ok: true,
            status: 200,
            headers: { get: () => "image/png" },
            arrayBuffer: async () => pngBytes.buffer,
          };
        }
        return {
          ok: false,
          status: 403,
          headers: { get: () => "text/plain" },
          arrayBuffer: async () => new ArrayBuffer(0),
        };
      }
      return { ok: false, status: 404, type: "basic", text: async () => "" };
    });

    const context = vm.createContext({
      URL,
      URLSearchParams,
      AbortController,
      TextDecoder,
      Uint8Array,
      btoa,
      crypto: { randomUUID: () => "22222222-3333-4444-5555-666666666666" },
      setTimeout,
      clearTimeout,
      fetch: fetchMock,
      chrome: {
        runtime: { onInstalled: noListener, onStartup: noListener, onMessage: noListener },
        alarms: { create() {}, onAlarm: noListener },
        storage: {
          local: { get: async () => ({ token: "t".repeat(32), enabled: false }), set: async () => {} },
          session: { get: async () => ({}), set: async () => {} },
        },
        tabs: { onRemoved: noListener, onUpdated: noListener, create: vi.fn() },
        action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
      },
    });
    vm.runInContext(source, context);

    // Scenario A: ?authuser=1 retry succeeds without manifest host_permissions expansion
    const resAuth = (await vm.runInContext(
      `handleRpcMethod("fast_generate", {
        prompt: "Draw a lotus",
        feature: "create_image",
        authUser: "1",
        fetchImages: true,
        temporary: true,
        deferTemporaryDelete: true,
      });`,
      context,
    )) as {
      remoteConversationId: string;
      images: Array<{ base64?: string; mimeType?: string; extractionError?: string }>;
    };
    expect(capturedInner[45]).toBeNull(); // Excluded from inner[45]=1 temporary-chat ACL lock!
    expect(capturedInner[49]).toBe(14); // FAST_FEATURE_MODE.create_image
    expect(resAuth.remoteConversationId).toBe("img_403"); // Returned for deferTemporaryDelete
    expect(resAuth.images[0]?.base64).toBeTruthy();
    expect(resAuth.images[0]?.mimeType).toBe("image/png");
    expect(imageFetchCalls.map((c) => `${c.credentials}:${c.url.includes("authuser=1")}`)).toEqual([
      "include:false",
      "include:true",
    ]);

    // Scenario B: signed URL succeeds on credentials: "omit"
    imageFetchCalls.length = 0;
    fallbackScenario = "omit_wins";
    const resOmit = (await vm.runInContext(
      `handleRpcMethod("fast_generate", {
        prompt: "Draw a lotus",
        feature: "create_image",
        authUser: "1",
        fetchImages: true,
        temporary: true,
        deferTemporaryDelete: true,
      });`,
      context,
    )) as { images: Array<{ base64?: string }> };
    expect(resOmit.images[0]?.base64).toBeTruthy();
    expect(imageFetchCalls.map((c) => `${c.credentials}:${c.url.includes("authuser=1")}`)).toEqual([
      "include:false",
      "include:true",
      "omit:false",
    ]);

    // Scenario C: all 3 steps return 403 -> explicit HTTP 403 status preserved
    imageFetchCalls.length = 0;
    fallbackScenario = "all_403";
    const resFail = (await vm.runInContext(
      `handleRpcMethod("fast_generate", {
        prompt: "Draw a lotus",
        feature: "create_image",
        authUser: "1",
        fetchImages: true,
        temporary: true,
        deferTemporaryDelete: true,
      });`,
      context,
    )) as { images: Array<{ base64?: string; extractionError?: string }> };
    expect(resFail.images[0]?.base64).toBeUndefined();
    expect(resFail.images[0]?.extractionError).toBe("HTTP 403");
  });

  it("Fix 3: warms cold dynamicModelCache single-flight with Argon matching, decouples slot tab recycling, touches activity before DOM fallback, and ref-counts slotMutexes without split-brain", async () => {
    const source = await fs.readFile("extension/background.js", "utf8");
    const noListener = { addListener: () => {} };
    let otAq7bCalls = 0;
    const seenModelHeaders: string[] = [];

    const fetchMock = vi.fn(async (url: string, init?: { headers?: Record<string, string>; body?: string }) => {
      if (url.endsWith("/app")) {
        return {
          ok: true,
          status: 200,
          type: "basic",
          text: async () =>
            `{"SNlM0e":"xsrf_argon_tok","cfb2h":"boq_gemini-web-uiserver_20261208.01_p0"}`,
        };
      }
      if (url.includes("rpcids=otAQ7b")) {
        otAq7bCalls += 1;
        await new Promise((r) => setTimeout(r, 20));
        const body: unknown[] = new Array(16).fill(null);
        body[15] = [
          ["a1b2c3d4e5f60718", "Argon", "Deep reasoning", null, null, null, null, null, null, null, null, "4 Argon"],
          ["e6fa609c3fa255c0", "Neon", "Deeper analysis", null, null, null, null, null, null, null, null, "4 Neon"],
        ];
        return {
          ok: true,
          status: 200,
          type: "basic",
          text: async () =>
            `)]}'\n100\n${JSON.stringify([["wrb.fr", "otAQ7b", JSON.stringify(body), null, null, null, "generic"]])}\n`,
        };
      }
      if (url.includes("StreamGenerate")) {
        const hdr = String(init?.headers?.["x-goog-ext-525001261-jspb"] || "");
        seenModelHeaders.push(hdr);
        const inner = [
          null,
          ["c_argon_1", "r_argon_1"],
          null,
          null,
          [["rc_argon_1", ["ARGON_ZERO_TAB_OK"]]],
          "a1b2c3d4e5f60718",
          null,
          null,
          "4 Argon",
        ];
        return {
          ok: true,
          status: 200,
          type: "basic",
          text: async () => `)]}'\n100\n${JSON.stringify([["wrb.fr", null, JSON.stringify(inner)]])}\n`,
        };
      }
      return { ok: false, status: 404, type: "basic", text: async () => "" };
    });

    const removedTabIds: number[] = [];
    const context = vm.createContext({
      URL,
      URLSearchParams,
      AbortController,
      FormData,
      Blob,
      atob,
      TextDecoder,
      crypto: { randomUUID: () => "33333333-4444-5555-6666-777777777777" },
      setTimeout,
      clearTimeout,
      fetch: fetchMock,
      chrome: {
        runtime: { onInstalled: noListener, onStartup: noListener, onMessage: noListener },
        alarms: { create() {}, onAlarm: noListener },
        storage: {
          local: { get: async () => ({ token: "t".repeat(32), enabled: false }), set: async () => {} },
          session: { get: async () => ({}), set: async () => {} },
        },
        windows: {
          getAll: async () => [{ id: 1, focused: true, type: "normal" }],
          get: async () => ({ id: 1, type: "normal" }),
        },
        tabs: {
          onRemoved: noListener,
          onUpdated: noListener,
          get: async (id: number) => ({
            id,
            windowId: 1,
            url: "https://gemini.google.com/app",
            active: false,
            status: "complete",
          }),
          remove: async (id: number) => {
            removedTabIds.push(id);
          },
          query: async () => [],
          sendMessage: async (tabId: number) => {
            if (tabId === 901) {
              // Slow non-default slot inspection must not block default tabLifecycleTail
              await new Promise((r) => setTimeout(r, 80));
            }
            return { status: "ready", url: "https://gemini.google.com/app" };
          },
        },
        scripting: { executeScript: async () => [{ documentId: "doc1" }] },
        action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
      },
    });
    vm.runInContext(source, context);
    // Corrupt hardcoded FAST_MODEL_HEX.carbon to prove cold warm-up + Argon matching saves zero-tab
    vm.runInContext(`FAST_MODEL_HEX.carbon = "0000000000000000";`, context);

    const [c1, c2] = (await vm.runInContext(
      `Promise.all([
        handleRpcMethod("fast_generate", { prompt: "Task 1", model: "Carbon", temporary: false }),
        handleRpcMethod("fast_generate", { prompt: "Task 2", model: "Carbon", temporary: false }),
      ]);`,
      context,
    )) as Array<{ text: string; modelDowngraded?: boolean }>;

    expect(otAq7bCalls).toBe(1); // Single-flight warm-up!
    expect(c1.text).toBe("ARGON_ZERO_TAB_OK");
    expect(c2.text).toBe("ARGON_ZERO_TAB_OK");
    expect(c1.modelDowngraded).toBeUndefined();
    expect(seenModelHeaders[0]).toContain("a1b2c3d4e5f60718");
    expect(seenModelHeaders[1]).toContain("a1b2c3d4e5f60718");

    // Decoupled recycleIdleSlotTabs: a slow slot 901 inspect_session does NOT block default tabLifecycleTail
    await vm.runInContext(
      `
      (async () => {
        slotManagedTabs.set("job_slow", 901);
        slotLastActivityMs.set("job_slow", Date.now() - 120_000);
        await setManagedTabId(55, "default");
        lastRpcActivityMs = Date.now();
      })();
      `,
      context,
    );
    const recyclePromise = vm.runInContext(`recycleIdleManagedTab();`, context) as Promise<void>;
    const tDefault0 = Date.now();
    await vm.runInContext(`withTabLifecycle(async () => true, "default");`, context);
    expect(Date.now() - tDefault0).toBeLessThan(65);
    await recyclePromise;

    // Touch lastRpcActivityMs before DOM fallback so recycleIdleManagedTab doesn't kill the tab
    await vm.runInContext(
      `
      (async () => {
        await setManagedTabId(55, "default");
        lastRpcActivityMs = Date.now() - 120_000;
      })();
      `,
      context,
    );
    await expect(
      vm.runInContext(
        `handleRpcMethod("fast_generate", {
          prompt: "Fallback trigger",
          files: [{ name: "bad.bin", mimeType: "application/octet-stream", base64: null }],
        });`,
        context,
      ),
    ).rejects.toThrow(/FAST_UPLOAD_FALLBACK:/);
    await vm.runInContext(`recycleIdleManagedTab();`, context);
    expect(removedTabIds).not.toContain(55);

    // JobManager isolates DOM fallback per task tabSlot
    const observedSlots: string[] = [];
    const tmpFallbackDir = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-fix3-slot-"));
    cleanups.push(() => fs.rm(tmpFallbackDir, { recursive: true, force: true }));
    const fallbackDriver = {
      connectionMode: "extension",
      config: {
        appUrl: "https://gemini.google.com/app",
        quiescenceMs: 0,
        cleanupQueuePath: path.join(tmpFallbackDir, "cleanup.json"),
      },
      supportsTabSlots: () => true,
      runInTabSlot: async <T>(slot: string, fn: () => Promise<T>) => {
        observedSlots.push(slot);
        return fn();
      },
      closeTabSlot: async () => {},
      fastGenerate: async () => {
        throw new Error("FAST_UPLOAD_FALLBACK: forced test fallback");
      },
      ensureReady: async () => {},
      inspectSession: async () => ({
        status: "ready" as const,
        url: "https://gemini.google.com/app/dom_fb_1",
        conversationId: "dom_fb_1",
        title: "Fallback",
        currentModel: "4 Carbon",
        connectionMode: "extension" as const,
      }),
      startNewChat: async () => ({ temporaryActive: true }),
      selectModel: async () => ({ previousModel: null, selectedModel: "4 Carbon" }),
      submitPrompt: async () => ({ prevUserCount: 0, prevResponseCount: 0, prevLastResponseHtmlLength: 0 }),
      pollTurnState: async () => ({
        session: {
          status: "ready" as const,
          url: "https://gemini.google.com/app/dom_fb_1",
          conversationId: "dom_fb_1",
          title: "Fallback",
          currentModel: "4 Carbon",
          connectionMode: "extension" as const,
        },
        probe: {
          userCount: 1,
          responseCount: 1,
          stopVisible: false,
          busyVisible: false,
          actionBarVisible: true,
          researchPlanVisible: false,
          lastHtmlLength: 12,
          lastHtmlHash: "h1",
          lastHtmlNonEmpty: true,
          bannerText: null,
          quotaLimited: false,
        },
      }),
      extractRawTurn: async () => ({
        cleanedHtml: "<p>DOM ok</p>",
        plainText: "DOM ok",
        codeBlocks: [],
      }),
      deleteConversations: async (ids: string[]) => ({ deleted: ids, failed: [] }),
    } as unknown as GeminiDriver;
    const fbManager = new JobManager(
      fallbackDriver,
      new SessionStore(path.join(tmpFallbackDir, "sessions.json")),
    );
    cleanups.push(async () => fbManager.dispose());
    const fbRes = await fbManager.submitAsk({
      prompt: "Test DOM fallback slot",
      model: "Carbon",
      crossReview: false,
      wait: true,
    });
    expect(fbRes.ok).toBe(true);
    expect(observedSlots.length).toBeGreaterThan(0);
    expect(observedSlots.every((s) => s.startsWith("job_"))).toBe(true);

    // ExtensionDriver slotMutexes reference-counting: releaseTabSlotMutex during A must NOT split-brain B & C
    const rpcCalls: Array<{ method: string; timeoutMs?: number }> = [];
    const fakeBridge = {
      extensionVersion: "2.11.0",
      port: 17321,
      tokenConfigPath: "unused",
      isClientConnected: () => true,
      onClientConnected: () => () => {},
      callRpc: vi.fn(async (method: string, _params?: Record<string, unknown>, timeoutMs?: number) => {
        rpcCalls.push({ method, timeoutMs });
        if (method === "select_model") {
          throw new Error("Gemini did not confirm the selection");
        }
        if (method === "list_models") {
          return {
            currentModel: "4 Carbon",
            models: [{ label: "4 Carbon", selected: true, disabled: false }],
          };
        }
        return {};
      }),
    } as unknown as ExtensionBridgeServer;

    const driver = new ExtensionDriver(
      { appUrl: "https://gemini.google.com/app", quiescenceMs: 50 } as AppConfig,
      createLogger(false),
      fakeBridge,
    );

    let inSlot = 0;
    let peakInSlot = 0;
    const order: string[] = [];
    let unblockA!: () => void;
    const gateA = new Promise<void>((r) => {
      unblockA = r;
    });
    let enteredA!: () => void;
    const aStarted = new Promise<void>((r) => {
      enteredA = r;
    });

    const taskA = driver.runInTabSlot("slot_race_1", () =>
      driver.withDomLock(async () => {
        inSlot += 1;
        peakInSlot = Math.max(peakInSlot, inSlot);
        order.push("A:start");
        enteredA();
        await gateA;
        order.push("A:end");
        inSlot -= 1;
      }),
    );

    await aStarted;
    // Attempt premature release while A still holds slot_race_1
    driver.releaseTabSlotMutex("slot_race_1");

    const taskB = driver.runInTabSlot("slot_race_1", () =>
      driver.withDomLock(async () => {
        inSlot += 1;
        peakInSlot = Math.max(peakInSlot, inSlot);
        order.push("B:start");
        await new Promise((r) => setTimeout(r, 10));
        order.push("B:end");
        inSlot -= 1;
      }),
    );
    const taskC = driver.runInTabSlot("slot_race_1", () =>
      driver.withDomLock(async () => {
        inSlot += 1;
        peakInSlot = Math.max(peakInSlot, inSlot);
        order.push("C:start");
        await new Promise((r) => setTimeout(r, 5));
        order.push("C:end");
        inSlot -= 1;
      }),
    );

    await new Promise((r) => setTimeout(r, 15));
    unblockA();
    await Promise.all([taskA, taskB, taskC]);

    expect(peakInSlot).toBe(1);
    expect(order).toEqual(["A:start", "A:end", "B:start", "B:end", "C:start", "C:end"]);
    expect((driver as unknown as { slotMutexes: Map<string, unknown> }).slotMutexes.size).toBe(0);

    // selectModel + retry list_models combined RPC timeout must be strictly < 20_000ms
    const sel = await driver.selectModel("Carbon");
    expect(sel.selectedModel).toBe("4 Carbon");
    const selectCall = rpcCalls.find((c) => c.method === "select_model");
    const listCall = rpcCalls.find((c) => c.method === "list_models");
    expect((selectCall?.timeoutMs ?? 30_000) + (listCall?.timeoutMs ?? 30_000)).toBeLessThan(20_000);
  });

  it("Fix 4: tolerates removed ViewerRpcs.getUserStatus in multipart usage payloads, preserves USAGE_RETRY_MS negative cache on schema errors, and infers paid inner[49]=40 from otAQ7b", async () => {
    const source = await fs.readFile("extension/background.js", "utf8");
    const noListener = { addListener: () => {} };
    let usageHttpCalls = 0;
    let nowMs = 1_796_750_000_000;
    let usageMode: "multipart_ok" | "pure_schema_error" = "multipart_ok";
    const capturedInners: unknown[][] = [];

    const fetchMock = vi.fn(async (url: string, init?: { body?: string }) => {
      if (url.includes("executeQuery")) {
        usageHttpCalls += 1;
        if (usageMode === "multipart_ok") {
          return {
            ok: true,
            status: 200,
            type: "basic",
            text: async () =>
              `)]}'\n` +
              JSON.stringify([
                {
                  errors: [{ message: "Cannot query field: field does not exist: ViewerRpcs.getUserStatus" }],
                },
                {
                  data: {
                    viewer: {
                      rpcs: {
                        getUsageInfo: {
                          subscriptionTier: "GOOGLE_ONE_AI_PRO",
                          pools: [
                            { poolType: "GXU_FIVE_HOURLY", percentageUsed: 0.15 },
                            { poolType: "GXU_WEEKLY", percentageUsed: 0.05 },
                          ],
                        },
                      },
                    },
                  },
                },
              ]),
          };
        }
        return {
          ok: true,
          status: 200,
          type: "basic",
          text: async () =>
            `)]}'\n` +
            JSON.stringify([
              {
                errors: [{ message: "field does not exist: ViewerRpcs.getUserStatus" }],
              },
            ]),
        };
      }
      if (url.endsWith("/app")) {
        return {
          ok: true,
          status: 200,
          type: "basic",
          text: async () =>
            `{"SNlM0e":"xsrf_fix4_tok","cfb2h":"boq_gemini-web-uiserver_20261208.01_p0"}`,
        };
      }
      if (url.includes("rpcids=otAQ7b")) {
        const body: unknown[] = new Array(16).fill(null);
        body[15] = [
          ["a1b2c3d4e5f60718", "Argon", "Code & complex", null, null, null, null, null, null, null, null, "4 Argon"],
          ["e6fa609c3fa255c0", "Neon", "Deeper analysis", null, null, null, null, null, null, null, null, "4 Neon"],
          ["56fdd199312815e2", "Hydrogen", "Everyday help", null, null, null, null, null, null, null, null, "4 Hydrogen"],
        ];
        return {
          ok: true,
          status: 200,
          type: "basic",
          text: async () =>
            `)]}'\n100\n${JSON.stringify([["wrb.fr", "otAQ7b", JSON.stringify(body), null, null, null, "generic"]])}\n`,
        };
      }
      if (url.includes("StreamGenerate")) {
        const outer = JSON.parse(new URLSearchParams(String(init?.body || "")).get("f.req") || "[]");
        capturedInners.push(JSON.parse(outer[1]));
        const frame = [
          null,
          ["c_fix4_1", "r_fix4_1"],
          null,
          null,
          [["rc_fix4_1", ["PAID_REMY_OK"]]],
          "56fdd199312815e2",
          null,
          null,
          "4 Hydrogen",
        ];
        return {
          ok: true,
          status: 200,
          type: "basic",
          text: async () => `)]}'\n100\n${JSON.stringify([["wrb.fr", null, JSON.stringify(frame)]])}\n`,
        };
      }
      return { ok: false, status: 404, type: "basic", text: async () => "" };
    });

    const context = vm.createContext({
      URL,
      URLSearchParams,
      AbortController,
      Date: class extends Date {
        static now() {
          return nowMs;
        }
      },
      TextDecoder,
      crypto: { randomUUID: () => "44444444-5555-6666-7777-888888888888" },
      setTimeout,
      clearTimeout,
      fetch: fetchMock,
      chrome: {
        runtime: { onInstalled: noListener, onStartup: noListener, onMessage: noListener },
        alarms: { create() {}, onAlarm: noListener },
        storage: {
          local: { get: async () => ({ token: "t".repeat(32), enabled: false }), set: async () => {} },
          session: { get: async () => ({}), set: async () => {} },
        },
        tabs: { onRemoved: noListener, onUpdated: noListener, create: vi.fn() },
        action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
      },
    });
    vm.runInContext(source, context);

    // 1) Multipart payload with ViewerRpcs.getUserStatus error in fragment 0 + getUsageInfo in fragment 1 succeeds!
    const okUsage = (await vm.runInContext(`handleRpcMethod("get_usage", { authUser: "1" });`, context)) as {
      ok: boolean;
      subscriptionTier: string;
      windows: Array<{ percentUsed: number }>;
    };
    expect(okUsage.ok).toBe(true);
    expect(okUsage.subscriptionTier).toBe("GOOGLE_ONE_AI_PRO");
    expect(okUsage.windows.map((w) => w.percentUsed)).toEqual([15, 5]);

    // 2) Pure schema error on slot 2 -> negative cached for full USAGE_RETRY_MS (even if polled again at +45s)
    usageMode = "pure_schema_error";
    usageHttpCalls = 0;
    const errUsage1 = (await vm.runInContext(`handleRpcMethod("get_usage", { authUser: "2" });`, context)) as {
      ok: boolean;
      error?: string;
    };
    expect(errUsage1.ok).toBe(false);
    expect(errUsage1.error).toContain("ViewerRpcs.getUserStatus");
    expect(usageHttpCalls).toBe(1);

    // Advance 45s (> USAGE_FRESH_MS 30s, < USAGE_ASKED_AGAIN_MS 60s): must STILL hit negative cache without re-fetching!
    nowMs += 45_000;
    const errUsage2 = (await vm.runInContext(`handleRpcMethod("get_usage", { authUser: "2" });`, context)) as {
      ok: boolean;
      cached?: boolean;
    };
    expect(errUsage2.ok).toBe(false);
    expect(errUsage2.cached).toBe(true);
    expect(usageHttpCalls).toBe(1);

    // fast_generate on slot 2 does NOT re-fire executeQuery, infers paid tier from otAQ7b, and sets inner[49]=40
    await vm.runInContext(
      `handleRpcMethod("fast_generate", { prompt: "Quick check", model: "Hydrogen-low", authUser: "2", temporary: false });`,
      context,
    );
    expect(usageHttpCalls).toBe(1);
    expect(capturedInners[0]?.[49]).toBe(40);
  });

  it("Fix 5: coalesces concurrent connectBridge(), prevents 4009 unauthSockets 429 leak, blocks sessionAuthUser bleed, propagates stageUploadFiles errors, and triggers orphan cleanup on broken ws.send", async () => {
    // 5a: ExtensionBridgeServer 4009 must call rejectUnauth so 5 duplicate auth attempts never leak unauthSockets into 429
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-fix5-bridge-"));
    cleanups.push(() => fs.rm(tempDir, { recursive: true, force: true }));
    const token = crypto.randomBytes(32).toString("hex");
    const extId = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const origin = `chrome-extension://${extId}`;
    const bridge = new ExtensionBridgeServer(
      {
        port: 0,
        token,
        extensionId: extId,
        bridgeConfigPath: path.join(tempDir, "bridge.json"),
      },
      createLogger(false),
    );
    await bridge.start();
    cleanups.push(() => bridge.stop());

    const primaryWs = await connectAuthWs(bridge.port, token, origin);
    cleanups.push(async () => primaryWs.close());

    for (let i = 0; i < 5; i++) {
      await expect(connectAuthWs(bridge.port, token, origin)).rejects.toThrow(/4009/);
    }
    expect((bridge as unknown as { unauthSockets: Set<unknown> }).unauthSockets.size).toBe(0);

    // Disconnect primary and verify 6th connection succeeds (NOT rejected with HTTP 429!)
    const closedPrimary = once(primaryWs, "close");
    primaryWs.close();
    await closedPrimary;
    await vi.waitFor(() => expect(bridge.isClientConnected()).toBe(false));

    const sixthWs = await connectAuthWs(bridge.port, token, origin);
    cleanups.push(async () => sixthWs.close());
    expect(bridge.isClientConnected()).toBe(true);

    // 5b: Single-flight connectBridge(), zero-tab isolation from sessionAuthUser, stageUploadFiles error propagation, and safeWsSend orphan cleanup
    const source = await fs.readFile("extension/background.js", "utf8");
    const noListener = { addListener: () => {} };
    const createdSockets: MockWs[] = [];
    let throwOnResultSend = false;

    class MockWs {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      readyState = MockWs.OPEN;
      listeners = new Map<string, (ev: Record<string, unknown>) => unknown>();
      sentPayloads: string[] = [];
      send = vi.fn((payload: string) => {
        if (throwOnResultSend && payload.includes('"rpc_result"')) {
          throw new Error("InvalidStateError: half-closed socket");
        }
        this.sentPayloads.push(payload);
      });
      constructor() {
        createdSockets.push(this);
      }
      addEventListener(type: string, fn: (ev: Record<string, unknown>) => unknown) {
        this.listeners.set(type, fn);
      }
      close() {
        this.readyState = MockWs.CLOSED;
      }
    }

    const fetchedUrls: string[] = [];
    const deletedOrphans: string[] = [];
    const fetchMock = vi.fn(async (url: string, init?: { body?: string }) => {
      fetchedUrls.push(url);
      if (url.endsWith("/app")) {
        return {
          ok: true,
          status: 200,
          type: "basic",
          text: async () =>
            `{"SNlM0e":"xsrf_fix5_tok","cfb2h":"boq_gemini-web-uiserver_20261208.01_p0"}`,
        };
      }
      if (url.includes("StreamGenerate")) {
        const frame = [
          null,
          ["c_orphan_ws_throw", "r_1"],
          null,
          null,
          [["rc_1", ["DEFAULT_SLOT_REPLY"]]],
          "e6fa609c3fa255c0",
          null,
          null,
          "4 Neon",
        ];
        return {
          ok: true,
          status: 200,
          type: "basic",
          text: async () => `)]}'\n100\n${JSON.stringify([["wrb.fr", null, JSON.stringify(frame)]])}\n`,
        };
      }
      if (url.includes("rpcids=GzXR5e")) {
        deletedOrphans.push(decodeURIComponent(String(init?.body || "")));
        return {
          ok: true,
          status: 200,
          type: "basic",
          text: async () =>
            `)]}'\n100\n${JSON.stringify([["wrb.fr", "GzXR5e", null, null, null, [], "generic"]])}\n`,
        };
      }
      return { ok: false, status: 404, type: "basic", text: async () => "" };
    });

    let failStageUpload = false;
    const context = vm.createContext({
      URL,
      URLSearchParams,
      AbortController,
      TextDecoder,
      TextEncoder,
      Uint8Array,
      crypto,
      setTimeout,
      clearTimeout,
      WebSocket: MockWs,
      fetch: fetchMock,
      chrome: {
        runtime: {
          onInstalled: noListener,
          onStartup: noListener,
          onMessage: noListener,
          getManifest: () => ({ version: "2.11.0" }),
        },
        alarms: { create() {}, onAlarm: noListener },
        storage: {
          local: {
            get: async () => {
              await new Promise((r) => setTimeout(r, 15));
              return { token: "t".repeat(32), enabled: true, port: 17321, authUser: "" };
            },
            set: async () => {},
          },
          session: { get: async () => ({}), set: async () => {} },
        },
        windows: {
          getAll: async () => [{ id: 1, focused: true, type: "normal" }],
          get: async () => ({ id: 1, type: "normal" }),
        },
        tabs: {
          onRemoved: noListener,
          onUpdated: noListener,
          create: async ({ url }: { url: string }) => ({ id: 77, windowId: 1, url, active: false, status: "complete" }),
          get: async () => ({ id: 77, windowId: 1, url: "https://gemini.google.com/u/2/app", active: false, status: "complete" }),
          query: async () => [],
          sendMessage: async () => ({ temporaryActive: false, status: "ready", url: "https://gemini.google.com/u/2/app" }),
        },
        scripting: {
          executeScript: async (opts: { world?: string }) => {
            if (failStageUpload && opts?.world === "MAIN") {
              throw new Error("Frame was detached during stageUploadFiles");
            }
            return [{ documentId: "doc77" }];
          },
        },
        action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
      },
    });
    // Override top-level auto-connect from script evaluation, then test concurrent connectBridge()
    vm.runInContext(source, context);
    await vm.runInContext(`connectingPromise`, context);
    vm.runInContext(`closeSocket();`, context);
    const beforeCount = createdSockets.length;

    await vm.runInContext(`Promise.all([connectBridge(), connectBridge(), connectBridge()]);`, context);
    expect(createdSockets.length - beforeCount).toBe(1);

    // Post-HMAC socket === ws check: if socket closes/changes during async HMAC, stale ws must not send auth
    const staleCandidate = createdSockets[createdSockets.length - 1];
    const challengePromise = staleCandidate.listeners.get("message")!({
      data: JSON.stringify({ type: "challenge", serverNonce: "0123456789abcdef0123456789abcdef" }),
    });
    vm.runInContext(`closeSocket();`, context);
    await challengePromise;
    expect(staleCandidate.sentPayloads).toHaveLength(0);

    // Re-open fresh socket for subsequent RPC tests
    await vm.runInContext(`connectBridge();`, context);

    // Concurrent start_new_chat(authUser: "2") + unparameterized fast_generate() -> zero-tab stays on default /app!
    fetchedUrls.length = 0;
    await vm.runInContext(
      `Promise.all([
        handleRpcMethod("start_new_chat", { authUser: "2" }),
        handleRpcMethod("fast_generate", { prompt: "Stay on default slot", model: "Neon", temporary: false }),
      ]);`,
      context,
    );
    expect(fetchedUrls.some((u) => u === "https://gemini.google.com/app")).toBe(true);
    expect(fetchedUrls.some((u) => u.includes("/u/2/_/BardChatUi"))).toBe(false);

    // stageUploadFiles failure must reject upload_files instead of being swallowed
    failStageUpload = true;
    await expect(
      vm.runInContext(
        `handleRpcMethod("upload_files", { files: [{ name: "a.png", mimeType: "image/png", base64: "AA==" }] });`,
        context,
      ),
    ).rejects.toThrow(/Frame was detached during stageUploadFiles/);

    // safeWsSend failure on rpc_result (while readyState === OPEN) triggers orphan conversation cleanup
    const activeWs = createdSockets[createdSockets.length - 1];
    vm.runInContext(`socketAuthenticated = true;`, context);
    throwOnResultSend = true;
    await activeWs.listeners.get("message")!({
      data: JSON.stringify({
        type: "rpc",
        id: "rpc_broken_send",
        method: "fast_generate",
        params: { prompt: "Clean me if ws.send throws", model: "Neon", deferTemporaryDelete: true },
      }),
    });
    await vi.waitFor(() =>
      expect(deletedOrphans.some((b) => b.includes("c_orphan_ws_throw"))).toBe(true),
    );
  });

  it("Fix 6: ignores keepalive-only progress for bridge idleTimeoutMs, cancels orphan OpenAI-compat jobs on deadline & guards destroyed SSE streams, and escapes </details> + preserves R1 errors in cross-review", async () => {
    // 6a: Bridge idleTimeoutMs expires despite keepalive heartbeats, while real progress resets idle timer
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-fix6-idle-"));
    cleanups.push(() => fs.rm(tempDir, { recursive: true, force: true }));
    const token = crypto.randomBytes(32).toString("hex");
    const extId = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const bridge = new ExtensionBridgeServer(
      {
        port: 0,
        token,
        extensionId: extId,
        bridgeConfigPath: path.join(tempDir, "bridge.json"),
      },
      createLogger(false),
    );
    await bridge.start();
    cleanups.push(() => bridge.stop());

    const extWs = await connectAuthWs(bridge.port, token, `chrome-extension://${extId}`);
    cleanups.push(async () => extWs.close());

    const cancelledJobIds: string[] = [];
    let activeRpcId = "";
    extWs.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as {
        type: string;
        id?: string;
        method?: string;
        params?: { jobId?: string };
      };
      if (msg.type === "rpc" && msg.method === "fast_generate" && msg.id) {
        activeRpcId = msg.id;
      } else if (msg.type === "rpc" && msg.method === "cancel_fast_generate" && msg.params?.jobId) {
        cancelledJobIds.push(msg.params.jobId);
      }
    });

    const rpcPromise = bridge.callRpc(
      "fast_generate",
      { jobId: "zero_byte_hang_1", prompt: "Hang test" },
      90,
      { hardTimeoutMs: 800 },
    );
    await vi.waitFor(() => expect(activeRpcId).not.toBe(""));

    // Send pure keepalive heartbeats every 25ms — must NOT reset the 90ms idle timeout!
    const hbInterval = setInterval(() => {
      if (extWs.readyState === WebSocket.OPEN) {
        extWs.send(
          JSON.stringify({
            type: "rpc_progress",
            id: activeRpcId,
            progress: { stage: "waiting", elapsedMs: 25, keepalive: true },
          }),
        );
      }
    }, 25);

    const t0 = Date.now();
    try {
      await expect(rpcPromise).rejects.toThrow(/timed out after 90ms/);
    } finally {
      clearInterval(hbInterval);
    }
    expect(Date.now() - t0).toBeLessThan(450);
    await vi.waitFor(() => expect(cancelledJobIds).toEqual(["zero_byte_hang_1"]));

    // 6b: OpenAI-compat cancels non-terminal chat & image jobs on deadline and never calls res.write on destroyed stream
    const cancelledOpenAiJobs: string[] = [];
    const runningSnap = (jobId: string, feature: "default" | "create_image") => ({
      jobId,
      status: "running" as const,
      feature,
      isolation: "temporary" as const,
      temporaryActive: true,
      conversationId: null,
      turnIndex: 0,
      startedAt: Date.now(),
      updatedAt: Date.now(),
      durationMs: 50,
      session: {
        status: "generating" as const,
        url: "",
        conversationId: null,
        title: null,
        currentModel: "Neon",
        connectionMode: "extension" as const,
      },
    });

    let nowClock = 1_700_000_000_000;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => nowClock);
    cleanups.push(async () => {
      dateSpy.mockRestore();
    });

    const fakeDriver = {
      getDiagnostics: () => ({ extensionConnected: true }),
    } as unknown as ExtensionDriver;

    const fakeJobManager = {
      submitAsk: vi.fn(async (opts: { feature?: string }) => ({
        ok: true,
        job: runningSnap(
          opts.feature === "create_image" ? "orphan_img_job" : "orphan_chat_job",
          opts.feature === "create_image" ? "create_image" : "default",
        ),
      })),
      pollJobs: vi.fn(async ([id]: string[]) => {
        // Advance past deadline so the while-loop exits via Date.now() >= deadline with non-terminal job
        nowClock += 400_000;
        return [runningSnap(id, id === "orphan_img_job" ? "create_image" : "default")];
      }),
      pollJob: vi.fn(async (id: string, opts?: { action?: string }) => {
        if (opts?.action === "cancel") cancelledOpenAiJobs.push(id);
        return { ...runningSnap(id, "default"), status: "stopped" as const };
      }),
    } as unknown as JobManager;

    const handler = createOpenAiCompatHandler(fakeDriver, fakeJobManager);
    const server = createHttpServer((req, res) => {
      void handler(req, res);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
    const base = `http://127.0.0.1:${addr.port}`;

    const chatTimeoutRes = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gemini-fast",
        timeout_ms: 5_000,
        messages: [{ role: "user", content: "Deadline test" }],
      }),
    });
    expect(chatTimeoutRes.status).toBe(504);
    expect(cancelledOpenAiJobs).toEqual(["orphan_chat_job"]);

    const imgTimeoutRes = await fetch(`${base}/v1/images/generations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "Deadline image test",
        timeout_ms: 10_000,
      }),
    });
    expect(imgTimeoutRes.status).toBe(504);
    expect(cancelledOpenAiJobs).toEqual(["orphan_chat_job", "orphan_img_job"]);

    // Guard res.write when SSE response becomes destroyed before completion
    let writesAfterDestroy = 0;
    const streamReq = (async function* () {
      yield Buffer.from(
        JSON.stringify({
          model: "gemini-fast",
          stream: true,
          messages: [{ role: "user", content: "Destroyed SSE check" }],
        }),
      );
    })() as unknown as IncomingMessage;
    streamReq.method = "POST";
    streamReq.url = "/v1/chat/completions";
    streamReq.headers = { "content-type": "application/json" };
    streamReq.destroy = (() => streamReq) as IncomingMessage["destroy"];

    const streamRes = {
      writableEnded: false,
      destroyed: false,
      once: () => streamRes,
      writeHead: () => streamRes,
      write: () => {
        if (streamRes.destroyed || streamRes.writableEnded) {
          writesAfterDestroy += 1;
          throw new Error("ERR_STREAM_DESTROYED");
        }
        return true;
      },
      end: () => {
        streamRes.writableEnded = true;
      },
    } as unknown as ServerResponse;

    (fakeJobManager.submitAsk as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      // Simulate stream socket destroyed mid-flight without firing close yet
      (streamRes as { destroyed: boolean }).destroyed = true;
      return {
        ok: true,
        job: {
          ...runningSnap("done_after_destroy", "default"),
          status: "completed" as const,
          response: {
            markdown: "Hello",
            plainText: "Hello",
            truncated: false,
            totalChars: 5,
            codeBlocks: [],
          },
        },
      };
    });

    await handler(streamReq, streamRes);
    expect(writesAfterDestroy).toBe(0);

    // 6c: cross-review.ts relaxes #{2,4}, preserves input.errors when both R2 succeed, and escapes </details>
    const merged = mergeCrossReviewFinalMarkdown({
      r1Carbon: "R1C",
      r1Neon: "R1N",
      r2Carbon: "Final Carbon body",
      r2Neon: "Neon body mentioning raw </details> tag\n\n## 交叉互审修订要点\n- Caught premature details close",
      errors: ["r1-carbon: recovered after transient retry"],
    });
    expect(merged.degraded).toBe(false);
    expect(merged.markdown).toContain("r1-carbon: recovered after transient retry");
    expect(merged.markdown).toContain("Caught premature details close");
    expect(merged.markdown).toContain("&lt;/details&gt;");
    // Only the single outer closing </details> tag should remain unescaped
    expect(merged.markdown.match(/<\/details>/gi)).toHaveLength(1);
  });
});
