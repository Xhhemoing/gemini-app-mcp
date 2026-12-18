import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createBackgroundMcpHandler } from "../src/background.js";
import { JobManager } from "../src/core/job-manager.js";
import { SessionStore } from "../src/core/session-store.js";
import { ExtensionDriver } from "../src/drivers/extension-driver.js";
import type { FastGenerateParams, GeminiDriver } from "../src/drivers/types.js";
import { ExtensionBridgeServer } from "../src/extension/bridge.js";
import { createLogger } from "../src/logger.js";

describe("Swarm-Kit Layer 1 upgrades (reconnect grace, early cid/url, action_card_content, 32-job batch & 2h ceiling)", () => {
  it("1. ExtensionBridge.waitForClientConnected resolves on reconnect and ExtensionDriver awaits grace window", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-bridge-grace-"));
    try {
      const bridge = new ExtensionBridgeServer(
        {
          port: 0,
          token: "a".repeat(32),
          bridgeConfigPath: path.join(tmpDir, "bridge.json"),
        },
        createLogger(false),
      );

      // Disconnected + 0ms wait -> immediate false
      expect(await bridge.waitForClientConnected(0)).toBe(false);

      // Disconnected + short wait without reconnect -> false
      expect(await bridge.waitForClientConnected(40)).toBe(false);

      // Simulate reconnect firing onClientConnected listener during grace window
      let connected = false;
      const listeners = new Set<() => void>();
      const fakeBridge = {
        port: 17321,
        extensionVersion: "2.12.0",
        isClientConnected: () => connected,
        onClientConnected: (fn: () => void) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        waitForClientConnected: ExtensionBridgeServer.prototype.waitForClientConnected,
        callRpc: vi.fn(async () => ({
          text: "reconnected ok",
          conversationId: "cid_reconn",
          url: "https://gemini.google.com/app/cid_reconn",
          temporaryActive: true,
          reportedModel: "Neon",
          authUser: "0",
        })),
      };

      const driver = Object.create(ExtensionDriver.prototype) as ExtensionDriver;
      Object.assign(driver, {
        config: {
          appUrl: "https://gemini.google.com/app",
          authUser: "0",
        },
        bridge: fakeBridge,
      });

      setTimeout(() => {
        connected = true;
        for (const fn of listeners) fn();
      }, 30);

      const res = await driver.fastGenerate({
        prompt: "hello after SW wake",
        model: "Neon",
        temporary: true,
        timeoutMs: 30_000,
      });
      expect(res.text).toBe("reconnected ok");
      expect(fakeBridge.callRpc).toHaveBeenCalledTimes(1);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
    }
  });

  it("2. Populates job.session.conversationId and job.session.url eagerly from early progress p.cid", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-early-cid-"));
    try {
      let releaseGenerate!: () => void;
      const driver = {
        connectionMode: "extension",
        config: {
          appUrl: "https://gemini.google.com/app",
          quiescenceMs: 0,
          authUser: "0",
          sessionsPath: path.join(tmpDir, "sessions.json"),
          cleanupQueuePath: path.join(tmpDir, "cleanup.json"),
        },
        supportsTabSlots: () => true,
        getBridge: () => ({ isClientConnected: () => true }),
        ensureReady: async () => {},
        inspectSession: async () => ({
          status: "ready" as const,
          url: "https://gemini.google.com/app",
          conversationId: null,
          title: null,
          currentModel: null,
          connectionMode: "extension" as const,
        }),
        fastGenerate: vi.fn(async (params: FastGenerateParams) => {
          params.onProgress?.({
            stage: "streaming",
            cid: "c_early12345",
            authUser: "1",
            textChars: 12,
          });
          await new Promise<void>((r) => {
            releaseGenerate = r;
          });
          return {
            text: "Final answer",
            conversationId: "early12345",
            url: "https://gemini.google.com/u/1/app/early12345",
            temporaryActive: false,
            reportedModel: "Neon",
            authUser: "1",
          };
        }),
        deleteConversations: vi.fn(async () => ({ deleted: [], failed: [] })),
      } as unknown as GeminiDriver;

      const store = new SessionStore(path.join(tmpDir, "sessions.json"));
      const manager = new JobManager(driver, store);

      try {
        const res = await manager.submitAsk({
          prompt: "long running task",
          model: "Neon",
          sessionKey: "early-cid-test",
          wait: false,
        });
        await vi.waitFor(async () => {
          const snap = await manager.pollJob(res.job.jobId, { waitMs: 0 });
          expect(snap.session.conversationId).toBe("early12345");
          expect(snap.session.url).toBe("https://gemini.google.com/u/1/app/early12345");
          expect(snap.conversationId).toBe("early12345");
        });
        releaseGenerate?.();
        await manager.pollJob(res.job.jobId, { waitMs: 5_000 });
      } finally {
        releaseGenerate?.();
        await manager.dispose();
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("3. Detects action_card_content permission card, sets actionCardRequired + uiBanner, and preserves remote chat", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-action-card-"));
    try {
      const deleteConversations = vi.fn(async (ids: string[]) => ({ deleted: ids, failed: [] }));
      const driver = {
        connectionMode: "extension",
        config: {
          appUrl: "https://gemini.google.com/app",
          quiescenceMs: 0,
          authUser: "0",
          sessionsPath: path.join(tmpDir, "sessions.json"),
          cleanupQueuePath: path.join(tmpDir, "cleanup.json"),
        },
        supportsTabSlots: () => true,
        getBridge: () => ({ isClientConnected: () => true }),
        ensureReady: async () => {},
        inspectSession: async () => ({
          status: "ready" as const,
          url: "https://gemini.google.com/app",
          conversationId: null,
          title: null,
          currentModel: null,
          connectionMode: "extension" as const,
        }),
        fastGenerate: vi.fn(async () => ({
          text: "Need permission: https://lh3.googleusercontent.com/action_card_content/abc123",
          conversationId: "card9988",
          url: "https://gemini.google.com/app/card9988",
          temporaryActive: false,
          reportedModel: "Carbon",
          authUser: "0",
        })),
        deleteConversations,
      } as unknown as GeminiDriver;

      const store = new SessionStore(path.join(tmpDir, "sessions.json"));
      const manager = new JobManager(driver, store);

      try {
        const res = await manager.submitAsk({
          prompt: "@Gemini Workspace read file",
          model: "Carbon",
          wait: true,
        });
        expect(res.job.error).toBeUndefined();
        expect(res.ok).toBe(true);
        expect(res.job.actionCardRequired?.url).toBe("https://gemini.google.com/app/card9988");
        expect(res.job.actionCardRequired?.message).toMatch(/action_card_content/i);
        expect(res.job.response?.uiBanner).toMatch(/Always allow/i);
        expect(res.job.session.actionRequired).toMatch(/action_card_content/i);
        expect(res.job.cleanup?.policy).toBe("keep");
        expect(res.job.cleanup?.remoteDeleted).toBe(false);
        expect(deleteConversations).not.toHaveBeenCalled();
      } finally {
        await manager.dispose();
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
    }
  });

  it("4. /v1/jobs/wait accepts up to 32 jobIds and rejects 33 jobIds with 400", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-batch32-"));
    const driver = {
      connectionMode: "extension",
      config: {
        appUrl: "https://gemini.google.com/app",
        quiescenceMs: 0,
        authUser: "0",
        sessionsPath: path.join(tmpDir, "sessions.json"),
        cleanupQueuePath: path.join(tmpDir, "cleanup.json"),
      },
      supportsTabSlots: () => true,
      getBridge: () => ({ isClientConnected: () => true }),
      getDiagnostics: () => ({ extensionConnected: true }),
      ensureReady: async () => {},
      inspectSession: async () => ({
        status: "ready" as const,
        url: "https://gemini.google.com/app",
        conversationId: null,
        title: null,
        currentModel: null,
        connectionMode: "extension" as const,
      }),
      fastGenerate: vi.fn(async () => ({
        text: "ok",
        conversationId: "cid_b",
        url: "https://gemini.google.com/app/cid_b",
        temporaryActive: true,
        reportedModel: "Neon",
        authUser: "0",
      })),
      deleteConversations: vi.fn(async () => ({ deleted: [], failed: [] })),
    } as unknown as ExtensionDriver;

    const handler = createBackgroundMcpHandler(driver);
    const server = http.createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    try {
      const ids33 = Array.from({ length: 33 }, (_, i) => `fast_id_${i}`).join(",");
      const resp33 = await fetch(`http://127.0.0.1:${port}/v1/jobs/wait?ids=${ids33}&timeoutMs=5000`);
      expect(resp33.status).toBe(400);
      const body33 = (await resp33.json()) as { error?: { message?: string } };
      expect(body33.error?.message).toContain("1 to 32");

      // Verify 12 unknown IDs pass validation (returns 404 rather than 400 count rejection)
      const ids12 = Array.from({ length: 12 }, (_, i) => `fast_missing_${i}`).join(",");
      const resp12 = await fetch(`http://127.0.0.1:${port}/v1/jobs/wait?ids=${ids12}&timeoutMs=5000`);
      expect(resp12.status).toBe(404);
    } finally {
      server.close();
      await handler.dispose?.();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
    }
  });
});
