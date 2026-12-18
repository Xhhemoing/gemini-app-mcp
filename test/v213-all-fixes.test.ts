import { readWorkerSource } from "./worker-source.js";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { createBackgroundMcpHandler } from "../src/background.js";
import {
  resolveCrossReviewEnabled,
  resolveCrossReviewExecutionMode,
} from "../src/core/cross-review.js";
import {
  decodeStatelessTaskHandle,
  DurableJobLedger,
  encodeStatelessTaskHandle,
} from "../src/core/job-ledger.js";
import { JobManager } from "../src/core/job-manager.js";
import { AgingPriorityMutex } from "../src/core/primitives.js";
import { compileTailFirstPrismReceipt } from "../src/core/receipt-compiler.js";
import { SessionStore } from "../src/core/session-store.js";
import type { ExtensionDriver } from "../src/drivers/extension-driver.js";
import type { FastGenerateParams, GeminiDriver } from "../src/drivers/types.js";

describe("v2.13 holistic fixes (AgingPriorityMutex, Gaia sharding, Durable cid/SEP-2663 recovery, Tail-First Prism, Media 403 isolation)", () => {
  it("1. AgingPriorityMutex prioritizes in-flight R2 over new R1 and promotes R1 after 90s aging without starvation", async () => {
    let fakeNow = 1_000_000;
    const mtx = new AgingPriorityMutex();
    const order: string[] = [];

    let releaseHolder!: () => void;
    const holderStarted = new Promise<void>((resolve) => {
      void mtx.runExclusive(
        async () => {
          order.push("holder-r1");
          resolve();
          await new Promise<void>((r) => {
            releaseHolder = r;
          });
        },
        10_000,
        { priority: 0, nowFn: () => fakeNow },
      );
    });
    await holderStarted;

    // Enqueue a fresh R1 (priority 0) at t=1_000_000, then an in-flight R2 (priority 1) at t=1_001_000
    const pNewR1 = mtx.runExclusive(
      async () => {
        order.push("queued-r1-fresh");
      },
      10_000,
      { priority: 0, agingMs: 90_000, nowFn: () => fakeNow },
    );
    fakeNow += 1_000;
    const pInFlightR2 = mtx.runExclusive(
      async () => {
        order.push("queued-r2-priority");
      },
      10_000,
      { priority: 1, agingMs: 90_000, nowFn: () => fakeNow },
    );

    releaseHolder();
    await Promise.all([pNewR1, pInFlightR2]);
    // R2 must jump ahead of fresh R1 to prevent two-phase lock starvation!
    expect(order).toEqual(["holder-r1", "queued-r2-priority", "queued-r1-fresh"]);

    // Now test 90s aging promotion: an R1 aged >=90s beats a newly arriving R2
    order.length = 0;
    let releaseHolder2!: () => void;
    await new Promise<void>((resolve) => {
      void mtx.runExclusive(
        async () => {
          resolve();
          await new Promise<void>((r) => {
            releaseHolder2 = r;
          });
        },
        10_000,
        { priority: 0, nowFn: () => fakeNow },
      );
    });

    const pAgedR1 = mtx.runExclusive(
      async () => {
        order.push("aged-r1");
      },
      10_000,
      { priority: 0, agingMs: 90_000, nowFn: () => fakeNow },
    );
    fakeNow += 95_000; // R1 has now waited 95s >= 90s aging threshold
    const pLateR2 = mtx.runExclusive(
      async () => {
        order.push("late-r2");
      },
      10_000,
      { priority: 1, agingMs: 90_000, nowFn: () => fakeNow },
    );
    releaseHolder2();
    await Promise.all([pAgedR1, pLateR2]);
    expect(order).toEqual(["aged-r1", "late-r2"]);
  });

  it("2. Shards Carbon lock per Gaia accountIdentity, spills over to idle slot, and sheds R2 Carbon under congestion", async () => {
    // Lightweight extraction prompts bypass 4x cross-review automatically unless explicitly forced
    expect(resolveCrossReviewEnabled({ prompt: "Translate this sentence to English: 你好" })).toBe(false);
    expect(resolveCrossReviewEnabled({ prompt: "Extract JSON fields from this payload" })).toBe(false);
    expect(resolveCrossReviewExecutionMode({ carbonSlotCongested: true })).toBe("single_arbiter");
    expect(resolveCrossReviewExecutionMode({ crossReview: true, carbonSlotCongested: true })).toBe("full_4way");

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-v213-gaia-"));
    try {
      let activeConcurrentCarbon = 0;
      let peakConcurrentCarbon = 0;

      const driver = {
        connectionMode: "extension",
        config: {
          appUrl: "https://gemini.google.com/app",
          quiescenceMs: 0,
          authUser: "0",
          authUserPool: ["0", "1"],
          sessionsPath: path.join(tmpDir, "sessions.json"),
          cleanupQueuePath: path.join(tmpDir, "cleanup.json"),
        },
        supportsTabSlots: () => true,
        ensureReady: async () => {},
        inspectSession: async () => ({
          status: "ready" as const,
          url: "https://gemini.google.com/app",
          conversationId: null,
          title: null,
          currentModel: null,
          connectionMode: "extension" as const,
        }),
        getUsage: async (opts?: { authUser?: string }) => ({
          ok: true,
          subscriptionTier: "TIER2",
          accountIdentity: opts?.authUser === "1" ? "gaia_bbbb2222" : "gaia_aaaa1111",
          windows: [],
          fetchedAt: Date.now(),
        }),
        fastGenerate: vi.fn(async (params: FastGenerateParams) => {
          const isCarbon = /carbon/i.test(params.model ?? "");
          if (isCarbon) {
            activeConcurrentCarbon += 1;
            peakConcurrentCarbon = Math.max(peakConcurrentCarbon, activeConcurrentCarbon);
          }
          await new Promise((r) => setTimeout(r, 35));
          if (isCarbon) activeConcurrentCarbon -= 1;
          return {
            text: `Reply from slot ${params.authUser} (${params.model})`,
            reportedModel: isCarbon ? "4 Carbon" : "4 Neon",
            conversationId: null,
            remoteConversationId: `c_${params.authUser}_${Math.random().toString(36).slice(2, 7)}`,
            authUser: params.authUser ?? "0",
            accountIdentity: params.authUser === "1" ? "gaia_bbbb2222" : "gaia_aaaa1111",
            temporaryActive: Boolean(params.temporary),
            url: "https://gemini.google.com/app",
          };
        }),
        deleteConversations: vi.fn(async (ids: string[]) => ({ deleted: ids, failed: [] })),
      } as unknown as GeminiDriver;

      const jm = new JobManager(driver, new SessionStore(path.join(tmpDir, "sessions.json")));
      try {
        await jm.getAccountCapabilities({ forceRefresh: true });
        // Fire two unpinned Carbon asks concurrently -> slot 0 and slot 1 have distinct gaia identities, so they run in parallel!
        const [a, b] = await Promise.all([
          jm.submitAsk({ prompt: "Deep architecture task 1", model: "Carbon", crossReview: false, wait: true }),
          jm.submitAsk({ prompt: "Deep architecture task 2", model: "Carbon", crossReview: false, wait: true }),
        ]);
        expect(a.ok).toBe(true);
        expect(b.ok).toBe(true);
        expect(peakConcurrentCarbon).toBe(2);
      } finally {
        jm.dispose();
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("keeps recent model failures without displacing protected jobs in a saturated ledger", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-busy-ledger-"));
    try {
      const ledgerPath = path.join(tmp, "ledger.json");
      const entries = Array.from({ length: 410 }, (_, i) => ({
        jobId: "busy_" + i, acceptState: "ACCEPTED_REMOTE", conversationId: "cid_" + i,
        startedAt: Date.now(), updatedAt: Date.now(), status: "running",
      }));
      await fs.writeFile(ledgerPath, JSON.stringify({ entries }));
      const ledger = new DurableJobLedger(ledgerPath);
      await ledger.upsert({
        jobId: "carbon_failed", status: "failed", acceptState: "FAILED",
        requestedModel: "Carbon", reportedModel: null, error: "MODEL_UNVERIFIED",
      });
      const after = new DurableJobLedger(ledgerPath);
      expect((await after.get("busy_409"))?.status).toBe("running");
      expect(await after.get("carbon_failed")).toMatchObject({
        requestedModel: "Carbon", reportedModel: null, error: "MODEL_UNVERIFIED",
      });
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("3. Recovers async jobs across daemon kill -9 via DurableJobLedger & stateless SEP-2663 HMAC handle, and blocks ACCEPT_UNKNOWN blind replay", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-v213-recovery-"));
    try {
      const secret = "s".repeat(32);
      const handle = encodeStatelessTaskHandle(
        { j: "fast_abc123", u: "1", a: "gaia_1111", c: "cid_cloud_99", t: 0, f: "default", d: true, s: Date.now() },
        secret,
      );
      expect(decodeStatelessTaskHandle(handle, secret)?.c).toBe("cid_cloud_99");
      expect(decodeStatelessTaskHandle(`${handle}tampered`, secret)).toBeNull();

      let wireTemporarySeen: boolean | undefined;
      const deletedRemoteIds: string[] = [];
      const saveTarget = path.join(tmpDir, "recovered-report.md");

      const makeDriver = () =>
        ({
          connectionMode: "extension",
          config: {
            appUrl: "https://gemini.google.com/app",
            quiescenceMs: 0,
            authUser: "1",
            extensionToken: secret,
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
            wireTemporarySeen = params.temporary;
            params.onProgress?.({ stage: "streaming", cid: "cid_survives_restart", authUser: "1", textChars: 42 });
            // The old daemon cannot finish the request or write the recovered file.
            return new Promise<never>(() => {});
          }),
          fastGetConversation: vi.fn(async ({ conversationId }: { conversationId: string }) => ({
            conversationId,
            url: `https://gemini.google.com/u/1/app/${conversationId}`,
            title: "Recovered Chat",
            inProgress: false,
            turns: [
              {
                index: 0,
                userText: "Long async research",
                rid: "r_verified",
                assistantMarkdown: "### [VERDICT]\nRecovered cloud report after daemon reload!",
                assistantPlainText: "Recovered cloud report after daemon reload!",
              },
            ],
          })),
          deleteConversations: vi.fn(async (ids: string[]) => {
            deletedRemoteIds.push(...ids);
            return { deleted: ids, failed: [] };
          }),
        }) as unknown as GeminiDriver;

      const ledgerPath = path.join(tmpDir, "jobs-ledger.json");
      const jm1 = new JobManager(
        makeDriver(),
        new SessionStore(path.join(tmpDir, "sessions.json")),
        undefined,
        ledgerPath,
      );
      const started = await jm1.submitAsk({
        prompt: "Long async research",
        model: "Carbon",
        crossReview: false,
        wait: false,
        saveToFile: saveTarget,
        overwriteSaveFile: true,
      });
      expect(started.ok).toBe(true);
      const jobId = started.job!.jobId;
      // Crash only after the remote acknowledgement is durable, even on slow disks.
      await vi.waitFor(async () => {
        const ledger = JSON.parse(await fs.readFile(ledgerPath, "utf8"));
        expect(ledger.entries).toContainEqual(expect.objectContaining({
          jobId,
          conversationId: "cid_survives_restart",
          status: "running",
        }));
      }, { timeout: 3000, interval: 10 });
      expect(wireTemporarySeen).toBe(false);
      jm1.dispose();

      // Also plant a QUEUED_LOCAL crash entry without cid -> must become ACCEPT_UNKNOWN on restart!
      const rawLedger = new DurableJobLedger(ledgerPath, secret);
      await rawLedger.upsert({
        jobId: "fast_crashed_before_cid",
        acceptState: "QUEUED_LOCAL",
        status: "running",
        feature: "default",
        disposable: true,
        startedAt: Date.now(),
      });

      const verified = await rawLedger.upsert({
        jobId: "fast_verified_carbon", acceptState: "COMPLETED", status: "completed",
        requestedModel: "Carbon", reportedModel: "4 Carbon High", responseId: "r_verified",
        conversationId: "cid_verified", authUser: "1", saveToFile: saveTarget,
        disposable: true, feature: "default", startedAt: Date.now(),
      });
      await rawLedger.upsert({
        jobId: "fast_wrong_turn", acceptState: "COMPLETED", status: "completed",
        requestedModel: "Carbon", reportedModel: "4 Carbon High", responseId: "r_other",
        conversationId: "cid_other", authUser: "1", feature: "default", disposable: true,
      });
      // Boot fresh JobManager (simulating new daemon process with empty in-memory jobs Map)
      const driver2 = makeDriver();
      const jm2 = new JobManager(
        driver2,
        new SessionStore(path.join(tmpDir, "sessions.json")),
        undefined,
        ledgerPath,
      );
      try {
        // 1) Crashed before cid -> ACCEPT_UNKNOWN (no blind duplicate replay!)
        const unkSnap = await jm2.pollJob("fast_crashed_before_cid", { waitMs: 0 });
        expect(unkSnap.status).toBe("failed");
        expect(unkSnap.error).toContain("ACCEPT_UNKNOWN");

        // 2) Job with cid -> recovers full markdown via fastGetConversation, writes saveToFile, and deletes remote cid!
        const unverified = await jm2.pollJob(jobId, { waitMs: 0 });
        expect(unverified.error).toContain("MODEL_UNVERIFIED");
        expect(unverified.status).toBe("failed");
        expect((await jm2.pollJob("fast_wrong_turn", { waitMs: 0 })).error).toContain("MODEL_UNVERIFIED");
        await expect(fs.stat(saveTarget)).rejects.toMatchObject({ code: "ENOENT" });
        const missingLedger = encodeStatelessTaskHandle(
          { j: "fast_no_ledger", u: "1", c: "cid_missing", m: "Carbon", s: Date.now() }, secret,
        );
        expect((await jm2.pollJob(missingLedger, { waitMs: 0 })).error).toContain("MODEL_UNVERIFIED");
        const recSnap = await jm2.pollJob(verified.recoveryHandle!, { waitMs: 0 });
        expect(recSnap.session.currentModel).toBe("4 Carbon High");
        expect(recSnap.status).toBe("completed");
        expect(recSnap.response?.markdown).toContain("Recovered cloud report after daemon reload!");
        const diskText = await fs.readFile(saveTarget, "utf8");
        expect(diskText).toContain("Recovered cloud report after daemon reload!");
        expect(deletedRemoteIds).toContain("cid_verified");

        // 3) SEP-2663 `tasks/get` HTTP endpoint verification (including stateless HMAC handle)
        const bgHandler = createBackgroundMcpHandler(driver2 as unknown as ExtensionDriver);
        const srv = http.createServer(bgHandler);
        await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
        const port = (srv.address() as { port: number }).port;
        try {
          const statelessHdl = encodeStatelessTaskHandle(
            { j: "fast_stateless_77", u: "1", c: "cid_stateless_77", d: true, s: Date.now() },
            secret,
          );
          const sepRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "MCP-Protocol-Version": "2026-07-28",
              "Mcp-Method": "tasks/get",
              "Mcp-Name": statelessHdl,
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tasks/get", params: { taskId: statelessHdl } }),
          });
          const sepJson = (await sepRes.json()) as { result?: { status: string; snapshot?: { response?: { markdown: string } } } };
          expect(sepJson.result?.status).toBe("completed");
          expect(sepJson.result?.snapshot?.response?.markdown).toContain("Recovered cloud report");

          // 4) `gask wait hdl_*` (`GET /v1/jobs/wait`) and `gemini_poll({ jobIds: [hdl_*] })` parity!
          const statelessHdl2 = encodeStatelessTaskHandle(
            { j: "fast_stateless_88", u: "1", c: "cid_stateless_88", d: true, s: Date.now() },
            secret,
          );
          const waitHttpRes = await fetch(
            `http://127.0.0.1:${port}/v1/jobs/wait?ids=${encodeURIComponent(statelessHdl2)}&timeoutMs=5000`,
          );
          const waitHttpJson = (await waitHttpRes.json()) as {
            ok: boolean;
            allSettled: boolean;
            jobs: Array<{ status: string; response?: { markdown: string; receipt?: { utf8Bytes: number } } }>;
          };
          expect(waitHttpJson.ok).toBe(true);
          expect(waitHttpJson.allSettled).toBe(true);
          expect(waitHttpJson.jobs[0]?.status).toBe("completed");
          expect(waitHttpJson.jobs[0]?.response?.markdown).toContain("Recovered cloud report");

          const statelessHdl3 = encodeStatelessTaskHandle(
            { j: "fast_stateless_99", u: "1", c: "cid_stateless_99", d: true, s: Date.now() },
            secret,
          );
          const batchSnaps = await jm2.pollJobs([statelessHdl3], { waitMs: 0 });
          expect(batchSnaps[0]?.status).toBe("completed");
          expect(batchSnaps[0]?.response?.markdown).toContain("Recovered cloud report");
        } finally {
          srv.close();
          await bgHandler.dispose?.();
        }
      } finally {
        jm2.dispose();
      }
      await jm2.flushCleanup();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("4. Tail-First Prism MCKP receipt locks bottom [VERDICT], [REFUTE], [VERBATIM] signature, P0/P1 findings, and virtual table headers within <=3072 chars", () => {
    const longMiddle = Array.from({ length: 180 }, (_, i) => `Background prose paragraph ${i}: ${"x".repeat(45)}`).join("\n\n");
    const tableRows = [
      "| Module | Baseline | Target | Flip Threshold |",
      "| :--- | :---: | :---: | :--- |",
      ...Array.from({ length: 40 }, (_, i) => `| mod_${i} | 500ms | 20ms | >50ms rollback |`),
    ].join("\n");
    const doc = [
      "# Deep Architecture Report",
      longMiddle,
      "- [P0] src/core/job-manager.ts:518 Global carbonSemaphore causes two-phase R2 starvation",
      "- [REFUTE] Sharding lock without cutting 4x default crossReview still saturates 3-slot quota",
      "IF queue wait P95 > 45s -> THEN shed R2 Carbon to single_arbiter",
      tableRows,
      "### [VERBATIM]",
      "```ts",
      "export function verifySlotIdentity(authUser?: string, expectedIdentity?: string): boolean;",
      "```",
      "### [VERDICT]",
      "Cut default 4-way same-family cross-review first and enforce Gaia-pinned priority aging.",
    ].join("\n\n");

    expect(doc.length).toBeGreaterThan(10_000);
    const receipt = compileTailFirstPrismReceipt(doc, {
      maxChars: 2400,
      savedFilePath: "C:/tmp/report.md",
    });

    expect(receipt.truncated).toBe(true);
    expect(receipt.text.length).toBeLessThanOrEqual(2400);
    expect(Buffer.byteLength(receipt.text, "utf8")).toBeLessThanOrEqual(3072);
    // Zone 1 must preserve bottom Verdict, Refute, and Verbatim signature!
    expect(receipt.text.slice(0, 1250)).toContain("Cut default 4-way same-family cross-review");
    expect(receipt.text).toContain("[REFUTE]");
    expect(receipt.text).toContain("verifySlotIdentity");
    expect(receipt.text).toContain("src/core/job-manager.ts:518");
    expect(receipt.text).toContain("| Module | Baseline | Target | Flip Threshold |");
    expect(receipt.tableSlices).toHaveLength(1);
    expect(receipt.tableSlices[0].rows).toBe(40);

    // Pure multi-byte CJK stress test (3500 Chinese chars = 10,500 UTF-8 bytes) -> must strictly obey <=3072 UTF-8 bytes!
    const cjkReport = [
      "# 全栈中文深度架构评估",
      "这是一段长篇中文调研背景说明。".repeat(260),
      "- [REFUTE] 严禁在多租户环境下共享未分片的全局互斥锁（这是一条极长的反证熔断警告）" + "补充说明".repeat(30),
      "### [VERDICT]",
      "必须按不可变账号身份分片，并死守三千零七十二字节物理上限。",
    ].join("\n\n");
    const cjkReceipt = compileTailFirstPrismReceipt(cjkReport, { maxChars: 3000, savedFilePath: "C:/tmp/cjk.md" });
    expect(Buffer.byteLength(cjkReceipt.text, "utf8")).toBeLessThanOrEqual(3072);
    expect(cjkReceipt.text).toContain("必须按不可变账号身份分片");
    expect(cjkReceipt.text).toContain("[REFUTE]");
  });

  it("5. Blocks wrong-account DOM fallback on identity drift and isolates media 403 circuit-breaker at concurrency=1 with 0ms text interference", async () => {
    // Part A: Extension VM sandbox test for Gaia accountIdentity hash + single-concurrency media queue + 2-strike 30m 403 circuit breaker
    const source = await readWorkerSource();
    const noListener = { addListener: () => {} };
    let inFlightMedia = 0;
    let peakInFlightMedia = 0;
    let mediaHttpHits = 0;

    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("/app")) {
        return {
          ok: true,
          status: 200,
          type: "basic",
          text: async () =>
            `{"SNlM0e":"xsrf_v213_token_ok","cfb2h":"boq_gemini-web-uiserver_20261212.01_p0","oPEP7c":"architect@example.com"}`,
        };
      }
      if (url.includes("lh3.googleusercontent.com")) {
        mediaHttpHits += 1;
        inFlightMedia += 1;
        peakInFlightMedia = Math.max(peakInFlightMedia, inFlightMedia);
        await new Promise((r) => setTimeout(r, 15));
        inFlightMedia -= 1;
        return { ok: false, status: 403, type: "basic", text: async () => "Forbidden" };
      }
      if (url.includes("StreamGenerate")) {
        const inner = [
          null,
          ["c_media_1", "r_m_1"],
          null,
          null,
          [["rc_m_1", ["TEXT_UNAFFECTED_BY_MEDIA_403"]]],
          null,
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
    });

    const context = vm.createContext({
      URL,
      URLSearchParams,
      AbortController,
      FormData,
      Blob,
      atob,
      btoa,
      TextDecoder,
      crypto: { randomUUID: () => "22222222-2222-3333-4444-555555555555" },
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

    const imgs = [
      { url: "https://lh3.googleusercontent.com/gg-dl/img_a" },
      { url: "https://lh3.googleusercontent.com/gg-dl/img_b" },
    ];
    // Strike 1 & Strike 2 run concurrently -> serialized at concurrency=1, then trip 30m 403 circuit breaker!
    const [b1, b2, textOut] = (await vm.runInContext(
      `Promise.all([
        fetchGeneratedImagesZeroTab(${JSON.stringify(imgs)}, null, 1),
        fetchGeneratedImagesZeroTab(${JSON.stringify(imgs)}, null, 1),
        handleRpcMethod("fast_generate", { prompt: "fast text", model: "Neon", temporary: true, authUser: "1" })
      ])`,
      context,
    )) as [Array<{ extractionError?: string }>, Array<{ extractionError?: string }>, { text: string; accountIdentity?: string }];

    expect(peakInFlightMedia).toBe(1);
    expect(b1[0].extractionError).toBe("HTTP 403");
    expect(b2[0].extractionError).toBe("HTTP 403");
    expect(textOut.text).toBe("TEXT_UNAFFECTED_BY_MEDIA_403");
    expect(textOut.accountIdentity).toMatch(/^gaia_[0-9a-f]{16}$/);

    const hitsBeforeCircuit = mediaHttpHits;
    const b3 = (await vm.runInContext(
      `fetchGeneratedImagesZeroTab(${JSON.stringify(imgs)}, null, 1)`,
      context,
    )) as Array<{ extractionError?: string }>;
    expect(b3[0].extractionError).toBe("MEDIA_CIRCUIT_OPEN_403");
    // 0 additional network calls after circuit opens!
    expect(mediaHttpHits).toBe(hitsBeforeCircuit);

    // Part B: Zero-tolerance accountIdentity drift guard blocks cross-account DOM fallback
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-v213-idguard-"));
    try {
      let currentSlotIdentity = "gaia_original_acct";
      let domStartNewChatCalled = false;
      const driftDriver = {
        connectionMode: "extension",
        config: {
          appUrl: "https://gemini.google.com/app",
          quiescenceMs: 0,
          authUser: "1",
          sessionsPath: path.join(tmpDir, "sessions.json"),
          cleanupQueuePath: path.join(tmpDir, "cleanup.json"),
        },
        supportsTabSlots: () => true,
        ensureReady: async () => {},
        inspectSession: async () => ({
          status: "ready" as const,
          url: "https://gemini.google.com/app",
          conversationId: null,
          title: null,
          currentModel: null,
          connectionMode: "extension" as const,
        }),
        getUsage: async () => ({
          ok: true,
          subscriptionTier: "TIER2",
          accountIdentity: currentSlotIdentity,
          windows: [],
          fetchedAt: Date.now(),
        }),
        startNewChat: async () => {
          domStartNewChatCalled = true;
          return { temporaryActive: true };
        },
        fastGenerate: vi.fn(async () => {
          // Simulate browser re-login shifting /u/1 to a DIFFERENT Google account mid-flight before upload fallback!
          currentSlotIdentity = "gaia_different_hijacked_acct";
          await jm.getAccountCapabilities({ forceRefresh: true });
          throw new Error("FAST_UPLOAD_FALLBACK: simulated upload frame rejection");
        }),
        deleteConversations: vi.fn(async (ids: string[]) => ({ deleted: ids, failed: [] })),
      } as unknown as GeminiDriver;

      const jm = new JobManager(driftDriver, new SessionStore(path.join(tmpDir, "sessions.json")));
      try {
        await jm.getAccountCapabilities({ forceRefresh: true });
        const out = await jm.submitAsk({
          prompt: "Confidential enterprise design",
          model: "Neon",
          crossReview: false,
          wait: true,
        });
        expect(out.ok).toBe(false);
        expect(out.job?.error).toContain("ACCOUNT_IDENTITY_MISMATCH");
        expect(domStartNewChatCalled).toBe(false);
      } finally {
        jm.dispose();
        await jm.flushCleanup();
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
