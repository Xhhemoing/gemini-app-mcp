import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  extractMarkdownH2Outline,
  packDirectoryToTextBundle,
  stripInlineDataImageBase64,
} from "../src/core/artifacts.js";
import { JobManager } from "../src/core/job-manager.js";
import { SessionStore } from "../src/core/session-store.js";
import { createOpenAiCompatHandler } from "../src/openai-compat.js";
import type { ExtensionDriver } from "../src/drivers/extension-driver.js";

const VALID_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function makeMockDriver(root: string, fastImpl: ExtensionDriver["fastGenerate"]): ExtensionDriver {
  return {
    config: {
      driver: "extension",
      appUrl: "https://gemini.google.com/app",
      sessionsPath: path.join(root, "sessions.json"),
      cleanupQueuePath: path.join(root, "cleanup-queue.json"),
      outputRoot: root,
      authUser: "1",
      authUserPool: ["1"],
      debug: false,
      extensionPort: 17321,
      bridgeConfigPath: path.join(root, "bridge.json"),
      legacyDomTools: false,
    },
    connectionMode: "extension",
    isConnected: () => true,
    getDiagnostics: () => ({ extensionConnected: true }),
    inspectSession: async () => ({
      status: "ready",
      url: "https://gemini.google.com/u/1/app",
      conversationId: null,
      title: null,
      currentModel: "4 Carbon",
      connectionMode: "extension",
    }),
    fastGenerate: fastImpl,
    deleteConversation: async () => ({ deleted: true, status: "deleted" as const }),
    listConversations: async () => ({ conversations: [] }),
    cancelFastGenerate: async () => true,
  } as unknown as ExtensionDriver;
}

describe("T3 audit efficiency upgrades (P0-1, P0-2, P1-1)", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    while (dirs.length > 0) {
      await fs.rm(dirs.pop()!, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("packDirectoryToTextBundle excludes .gitignore rules, lockfiles, and minified files", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-pack-"));
    dirs.push(root);
    await fs.writeFile(path.join(root, ".gitignore"), "ignored-dir/\n*.generated.ts\n");
    await fs.mkdir(path.join(root, "ignored-dir"), { recursive: true });
    await fs.writeFile(path.join(root, "ignored-dir", "secret-noise.ts"), "export const x = 1;\n");
    await fs.writeFile(path.join(root, "foo.generated.ts"), "export const gen = 1;\n");
    await fs.writeFile(path.join(root, "package-lock.json"), '{"lockfileVersion":3}\n');
    await fs.writeFile(path.join(root, "bundle.min.js"), "console.log(1);\n");
    await fs.writeFile(path.join(root, "main.ts"), "export const main = true;\n");

    const packed = await packDirectoryToTextBundle(root);
    const text = packed.buffer.toString("utf8");
    expect(text).toContain("main.ts");
    expect(text).not.toContain("secret-noise.ts");
    expect(text).not.toContain("foo.generated.ts");
    expect(text).not.toContain("package-lock.json");
    expect(text).not.toContain("bundle.min.js");
  });

  it("strips inline data:image base64 from Markdown and extracts H2 outline cleanly", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-b64-"));
    dirs.push(root);
    const md = [
      "# Title",
      "```md",
      "## Not a heading inside code fence",
      "```",
      "## Findings",
      `![chart](data:image/png;base64,${VALID_PNG_BASE64})`,
      "## Next Steps",
      "Done.",
    ].join("\n");

    expect(extractMarkdownH2Outline(md)).toEqual(["# Title", "## Findings", "## Next Steps"]);

    const stripped = await stripInlineDataImageBase64(md, root, "job_b64_test", { outputRoot: root });
    expect(stripped.savedImages).toHaveLength(1);
    expect(stripped.markdown).not.toContain("data:image/png;base64");
    expect(stripped.markdown).toContain(stripped.savedImages[0].path);
    const disk = await fs.readFile(stripped.savedImages[0].path);
    expect(disk.equals(Buffer.from(VALID_PNG_BASE64, "base64"))).toBe(true);
  });

  it("auto-caches responses > 2000 chars and returns savedFile + outline + compact preview", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-cache-"));
    dirs.push(root);
    const longBody = `# Deep Audit\n\n## Root Cause\n${"A".repeat(1500)}\n\n## Fix Plan\n${"B".repeat(1500)}`;
    const driver = makeMockDriver(root, async () => ({
      text: longBody,
      conversationId: "c_cache1",
      remoteConversationId: "c_cache1",
      url: "https://gemini.google.com/u/1/app/c_cache1",
      reportedModel: "4 Neon",
      requestedModel: "Neon",
      modelDowngraded: false,
      authUser: "1",
    }));
    const store = new SessionStore(path.join(root, "sessions.json"));
    const jm = new JobManager(driver, store);
    try {
      const res = await jm.submitAsk({
        prompt: "Audit this",
        model: "Neon",
        crossReview: false,
        wait: true,
      });
      expect(res.ok).toBe(true);
      expect(res.job?.response?.truncated).toBe(true);
      expect(res.job?.response?.savedFile?.path).toBeTruthy();
      expect(res.job?.response?.outline).toEqual(["# Deep Audit", "## Root Cause", "## Fix Plan"]);
      expect(res.job!.response!.markdown.length).toBeLessThan(2300);
      const savedContent = await fs.readFile(res.job!.response!.savedFile!.path, "utf8");
      expect(savedContent).toContain("B".repeat(500));
    } finally {
      jm.dispose();
    }
  });

  it.each([
    ["4 Neon High", false, "MODEL_MISMATCH"],
    ["4 Neon High", true, "MODEL_MISMATCH"],
    [null, false, "MODEL_UNVERIFIED"],
    ["unrecognized", false, "MODEL_UNVERIFIED"],
  ] as const)("rejects %s (downgrade flag %s) before writing a Carbon answer", async (reportedModel, modelDowngraded, code) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-strict-"));
    dirs.push(root);
    const saveToFile = path.join(root, "answer.md");
    const chunks: string[] = [];
    const driver = makeMockDriver(root, async (req) => {
      req.onProgress?.({ stage: "streaming", textDelta: "wrong", text: "wrong answer" });
      return {
        text: "wrong answer", reportedModel, modelDowngraded, requestedModel: "Neon",
        conversationId: null, temporaryActive: true, url: "https://gemini.google.com/app",
      };
    });
    const jm = new JobManager(driver, new SessionStore(path.join(root, "sessions.json")));
    try {
      const result = await jm.submitAsk({
        prompt: "audit", model: "gemini-4-carbon-high", authUser: "1", saveToFile, wait: true,
        onProgress: (p) => chunks.push(p.textDelta || p.text || ""),
      });
      expect(result.ok).toBe(false);
      expect(result.job?.status).toBe("failed");
      expect(result.job?.requestedModel).toBe("gemini-4-carbon-high");
      expect(result.job?.error).toContain(code);
      expect(chunks).toEqual([""]);
      expect(result.job?.session.currentModel).toBe(reportedModel);
      expect(result.job?.response).toBeUndefined();
      await expect(fs.stat(saveToFile)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      jm.dispose();
    }
  });

  it("rejects both downgraded slots asynchronously, including after restart", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-dual-"));
    dirs.push(root);
    const calls: string[] = [];
    const driver = makeMockDriver(root, async (req) => {
      calls.push(req.authUser + "/" + req.model);
      return {
        text: "not Carbon", requestedModel: "Carbon", reportedModel: "4 Neon High",
        authUser: req.authUser, conversationId: null, temporaryActive: true,
        url: "https://gemini.google.com/app",
      };
    });
    driver.config.authUserPool = ["1", "2"];
    const store = new SessionStore(path.join(root, "sessions.json"));
    const jm = new JobManager(driver, store);
    let id: string;
    try {
      const submitted = await jm.submitAsk({
        prompt: "independent review", model: "Carbon", wait: false, isolation: "temporary",
      });
      id = submitted.job!.jobId;
      const final = await jm.pollJob(id, { waitMs: 5000 });
      expect(final.status).toBe("failed");
      expect(final.error).toContain("MODEL_MISMATCH");
      expect(final.modelDowngraded).toBe(true);
      expect(final.response).toBeUndefined();
      expect(calls.sort()).toEqual(["1/Carbon", "2/Carbon"]);
      await jm.flushCleanup();
    } finally {
      jm.dispose();
    }
    const restarted = new JobManager(driver, store);
    try {
      const recovered = await restarted.pollJob(id, { waitMs: 0 });
      expect(recovered.status).toBe("failed");
      expect(recovered.error).toContain("MODEL_MISMATCH");
      expect(recovered.requestedModel).toBe("Carbon");
      expect(recovered.session.currentModel).toBe("4 Neon High");
      expect(calls).toHaveLength(2);
    } finally {
      restarted.dispose();
    }
  });

  it("runs concurrent Carbon asks in parallel and never substitutes Neon on error", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-carbon-"));
    dirs.push(root);
    let activeCarbon = 0;
    let peakCarbon = 0;
    let carbonAttempts = 0;
    const models: Array<string | undefined> = [];

    const driver = makeMockDriver(root, async (req) => {
      models.push(req.model);
      if (req.model === "Carbon") {
        activeCarbon += 1;
        peakCarbon = Math.max(peakCarbon, activeCarbon);
        carbonAttempts += 1;
        await new Promise((r) => setTimeout(r, 40));
        activeCarbon -= 1;
        if (req.prompt.includes("FORCE_FAIL_CARBON")) {
          throw new Error("FAST_MODEL_SELECTOR: Carbon selector unavailable");
        }
        return {
          text: `Carbon ok: ${req.prompt}`,
          conversationId: `c_carb_${carbonAttempts}`,
          remoteConversationId: `c_carb_${carbonAttempts}`,
          url: `https://gemini.google.com/u/1/app/c_carb_${carbonAttempts}`,
          reportedModel: "4 Carbon",
          requestedModel: "Carbon",
          modelDowngraded: false,
          authUser: "1",
        };
      }
      return {
        text: `Neon fallback ok: ${req.prompt}`,
        conversationId: "c_neon_fb",
        remoteConversationId: "c_neon_fb",
        url: "https://gemini.google.com/u/1/app/c_neon_fb",
        reportedModel: "4 Neon",
        requestedModel: "Neon",
        modelDowngraded: false,
        authUser: "1",
      };
    });

    const store = new SessionStore(path.join(root, "sessions.json"));
    const jm = new JobManager(driver, store);
    try {
      // 1. Two concurrent Carbon calls execute in parallel with no local concurrency ceiling (peakCarbon >= 2)
      const [a, b] = await Promise.all([
        jm.submitAsk({ prompt: "job-1", model: "Carbon", crossReview: false, wait: true }),
        jm.submitAsk({ prompt: "job-2", model: "Carbon", crossReview: false, wait: true }),
      ]);
      expect(a.ok).toBe(true);
      expect(b.ok).toBe(true);
      expect(peakCarbon).toBeGreaterThanOrEqual(2);

      // 2. Explicit model requests must keep the original error and never submit a Neon job.
      const fb = await jm.submitAsk({
        prompt: "FORCE_FAIL_CARBON",
        model: "Carbon",
        crossReview: false,
        wait: true,
      });
      expect(models).toEqual(["Carbon", "Carbon", "Carbon"]);
      expect(fb.ok).toBe(false);
      expect(fb.job?.error).toContain("FAST_MODEL_SELECTOR");
      expect(fb.job?.response).toBeUndefined();
    } finally {
      jm.dispose();
    }
  });

  it("waitForJobs and GET /v1/jobs/wait resolve immediately once all async jobs finish", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-wait-"));
    dirs.push(root);
    const driver = makeMockDriver(root, async (req) => {
      await new Promise((r) => setTimeout(r, 50));
      return {
        text: `Done: ${req.prompt}`,
        conversationId: `c_${req.prompt}`,
        remoteConversationId: `c_${req.prompt}`,
        url: `https://gemini.google.com/u/1/app/c_${req.prompt}`,
        reportedModel: "4 Neon",
        requestedModel: "Neon",
        modelDowngraded: false,
        authUser: "1",
      };
    });
    const store = new SessionStore(path.join(root, "sessions.json"));
    const jm = new JobManager(driver, store);
    try {
      const s1 = await jm.submitAsk({ prompt: "w1", model: "Neon", crossReview: false, wait: false });
      const s2 = await jm.submitAsk({ prompt: "w2", model: "Neon", crossReview: false, wait: false });
      const id1 = s1.job!.jobId;
      const id2 = s2.job!.jobId;

      const handler = createOpenAiCompatHandler(driver, jm);
      let statusCode = 0;
      let bodyText = "";
      const fakeReq = {
        method: "GET",
        url: `/v1/jobs/wait?ids=${encodeURIComponent(`${id1},${id2}`)}&timeoutMs=5000`,
        headers: {},
      } as any;
      const fakeRes = {
        writableEnded: false,
        destroyed: false,
        once: () => {},
        writeHead: (code: number) => {
          statusCode = code;
        },
        end: (chunk?: string) => {
          bodyText = chunk || "";
          fakeRes.writableEnded = true;
        },
      } as any;

      await handler(fakeReq, fakeRes);
      expect(statusCode).toBe(200);
      const parsed = JSON.parse(bodyText);
      expect(parsed.ok).toBe(true);
      expect(parsed.allSettled).toBe(true);
      expect(parsed.jobs).toHaveLength(2);
      expect(parsed.jobs[0].status).toBe("completed");
      expect(parsed.jobs[1].status).toBe("completed");
    } finally {
      jm.dispose();
    }
  });
});
