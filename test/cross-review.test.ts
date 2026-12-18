import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import {
  buildCrossCritiquePrompt,
  mergeCrossReviewFinalMarkdown,
  resolveCrossReviewEnabled,
} from "../src/core/cross-review.js";
import { JobManager } from "../src/core/job-manager.js";
import { SessionStore } from "../src/core/session-store.js";
import type { GeminiDriver } from "../src/drivers/types.js";
import type { FastGenerateParams } from "../src/types.js";

function createFastDriverFixture(
  impl: (params: FastGenerateParams) => Promise<{
    text: string;
    reportedModel: string;
    conversationId?: string;
  }>,
) {
  let seq = 0;
  const calls: FastGenerateParams[] = [];
  const deletedIds: string[] = [];
  const driver = {
    connectionMode: "extension",
    config: {
      appUrl: "https://gemini.google.com/app",
      quiescenceMs: 0,
      authUser: "1",
      cleanupQueuePath: path.join(os.tmpdir(), `unused-cross-cleanup-${crypto.randomUUID()}.json`),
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
    fastGenerate: vi.fn(async (params: FastGenerateParams) => {
      calls.push(params);
      const id = `c_test_${++seq}`;
      const out = await impl(params);
      return {
        text: out.text,
        thoughts: "",
        sources: [],
        images: [],
        conversationId: out.conversationId ?? id,
        responseId: `r_${seq}`,
        choiceId: `rc_${seq}`,
        url: `https://gemini.google.com/u/1/app/${out.conversationId ?? id}`,
        reportedModel: out.reportedModel,
        temporaryActive: true,
        modelDowngraded: false,
      };
    }),
    cancelFastGenerate: vi.fn(async () => true),
    deleteConversations: vi.fn(async (ids: string[]) => {
      deletedIds.push(...ids);
      return { deleted: ids, failed: [] };
    }),
  } as unknown as GeminiDriver;

  const manager = new JobManager(
    driver,
    new SessionStore(path.join(os.tmpdir(), `unused-cross-sessions-${crypto.randomUUID()}.json`)),
  );
  return { driver, manager, calls, deletedIds };
}

it("resolves default crossReview policy accurately", () => {
  expect(resolveCrossReviewEnabled({})).toBe(true);
  expect(resolveCrossReviewEnabled({ feature: "default" })).toBe(true);
  expect(resolveCrossReviewEnabled({ model: "Auto" })).toBe(true);
  expect(resolveCrossReviewEnabled({ model: "dual" })).toBe(true);
  expect(resolveCrossReviewEnabled({ model: "Neon" })).toBe(false);
  expect(resolveCrossReviewEnabled({ model: "Carbon" })).toBe(false);
  expect(resolveCrossReviewEnabled({ model: "Neon", crossReview: true })).toBe(true);
  expect(resolveCrossReviewEnabled({ crossReview: false })).toBe(false);
  expect(resolveCrossReviewEnabled({ feature: "create_image" })).toBe(false);
  expect(resolveCrossReviewEnabled({ feature: "deep_research" })).toBe(false);
  expect(resolveCrossReviewEnabled({ feature: "canvas" })).toBe(false);
  expect(resolveCrossReviewEnabled({ sessionKey: "proj:arch" })).toBe(false);
  expect(resolveCrossReviewEnabled({ conversationId: "abc123" })).toBe(false);
});

it("runs R1 Carbon+Neon blind parallel followed by R2 mutual cross-critique and saves converged output", async ({
  onTestFinished,
}) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-cross-"));
  const savePath = path.join(tmpDir, "final.md");
  const sampleFile = path.join(tmpDir, "spec.txt");
  await fs.writeFile(sampleFile, "hello spec", "utf8");
  onTestFinished(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  const { manager, calls, deletedIds } = createFastDriverFixture(async (params) => {
    const isR2 = params.prompt.includes("Round 2 交叉互审与完善");
    const isCarbon = /carbon/i.test(params.model ?? "");
    if (!isR2) {
      return {
        text: isCarbon ? "R1 Carbon independent draft" : "R1 Neon independent draft",
        reportedModel: isCarbon ? "4 Carbon" : "4 Neon",
      };
    }
    return {
      text: isCarbon ? "R2 Carbon converged final" : "R2 Neon cross-refined draft",
      reportedModel: isCarbon ? "4 Carbon" : "4 Neon",
    };
  });
  onTestFinished(() => manager.dispose());

  const res = await manager.submitAsk({
    prompt: "Analyze architecture trade-offs",
    files: [sampleFile],
    crossReview: true,
    saveToFile: savePath,
    overwriteSaveFile: true,
    wait: true,
    syncWaitCapMs: 0,
  });

  expect(res.ok).toBe(true);
  expect(res.job?.status).toBe("completed");
  expect(res.job?.jobId.startsWith("cross_")).toBe(true);
  expect(res.job?.crossReview).toMatchObject({
    enabled: true,
    stage: "completed",
    r1: { carbon: "completed", neon: "completed" },
    r2: { carbon: "completed", neon: "completed" },
  });
  expect(calls).toHaveLength(4);

  // R1 receives the attached file (inlined into prompt); R2 cross-critique receives both R1 drafts
  const r2Calls = calls.filter((c) => c.prompt.includes("Round 2 交叉互审与完善"));
  expect(r2Calls).toHaveLength(2);
  for (const c of r2Calls) {
    expect(c.prompt).toContain("R1 Carbon independent draft");
    expect(c.prompt).toContain("R1 Neon independent draft");
    expect(c.files ?? []).toHaveLength(0);
  }

  // Final saved file contains Carbon R2 primary + Neon R2 collapsible appendix
  const saved = await fs.readFile(savePath, "utf8");
  expect(saved).toContain("R2 Carbon converged final");
  expect(saved).toContain("R2 Neon cross-refined draft");
  expect(deletedIds).toHaveLength(4);
});

it("degrades gracefully when one R1 model fails", async ({ onTestFinished }) => {
  const { manager, calls } = createFastDriverFixture(async (params) => {
    if (/neon/i.test(params.model ?? "")) {
      throw new Error("FAST_TIMEOUT: Neon stalled");
    }
    return {
      text: "Carbon solo survival answer",
      reportedModel: "4 Carbon",
    };
  });
  onTestFinished(() => manager.dispose());

  const res = await manager.submitAsk({
    prompt: "Compare two caching strategies",
    crossReview: true,
    wait: true,
    syncWaitCapMs: 0,
  });

  expect(res.ok).toBe(true);
  expect(res.job?.status).toBe("completed");
  expect(res.job?.crossReview).toMatchObject({
    stage: "degraded",
    r1: { carbon: "completed", neon: "failed" },
    r2: { carbon: "skipped", neon: "skipped" },
  });
  expect(calls).toHaveLength(2);
  expect(res.job?.response?.markdown).toContain("Carbon solo survival answer");
});

it("falls back to Neon R2 when Carbon R2 fails", () => {
  const merged = mergeCrossReviewFinalMarkdown({
    r1Carbon: "R1C",
    r1Neon: "R1N",
    r2Carbon: "",
    r2Neon: "R2N refined output",
    errors: ["r2-carbon: timed out"],
  });
  expect(merged.degraded).toBe(true);
  expect(merged.markdown).toContain("R2N refined output");
  expect(merged.markdown).toContain("r2-carbon: timed out");

  const prompt = buildCrossCritiquePrompt({
    originalPrompt: "Design API",
    selfModel: "Carbon",
    peerModel: "Neon",
    ownDraft: "Draft A",
    peerDraft: "Draft B",
  });
  expect(prompt).toContain("Design API");
  expect(prompt).toContain("Draft A");
  expect(prompt).toContain("Draft B");
});

it("surfaces Neon R2 cross-review highlights before collapsible details so inline truncation preserves them", () => {
  const merged = mergeCrossReviewFinalMarkdown({
    r1Carbon: "R1C",
    r1Neon: "R1N",
    r2Carbon: "Carbon final body",
    r2Neon: "Neon full body\n\n### 交叉互审修订要点\n- Fixed race condition\n- Removed redundant cache",
  });
  expect(merged.degraded).toBe(false);
  const idxHighlights = merged.markdown.indexOf("### Neon R2 核心修订摘要");
  const idxDetails = merged.markdown.indexOf("<details>");
  expect(idxHighlights).toBeGreaterThan(-1);
  expect(idxDetails).toBeGreaterThan(idxHighlights);
  expect(merged.markdown).toContain("Fixed race condition");
});

it("supports bilingual Cross-Review Delta headings, compactOnly mode, and file-anchor preservation on large diffs", () => {
  const longDiff = [
    "diff --git a/src/first.ts b/src/first.ts",
    "a".repeat(13_000),
    "diff --git a/src/middle-bug.ts b/src/middle-bug.ts",
    "b".repeat(13_000),
    "diff --git a/src/last.ts b/src/last.ts",
    "c".repeat(2_000),
  ].join("\n");
  const prompt = buildCrossCritiquePrompt({
    originalPrompt: "Audit this English diff strictly in English.",
    selfModel: "Carbon",
    peerModel: "Neon",
    ownDraft: longDiff,
    peerDraft: "Peer notes on src/middle-bug.ts",
  });
  expect(prompt).toContain("Cross-Review Delta");
  expect(prompt).toContain("diff --git a/src/middle-bug.ts b/src/middle-bug.ts");

  const r2NeonFull = `${"Detailed Neon prose ".repeat(250)}\n\n### Cross-Review Delta\n- Caught middle-file LFI bug\n- Kept strict English output`;
  const compact = mergeCrossReviewFinalMarkdown({
    r1Carbon: "R1C",
    r1Neon: "R1N",
    r2Carbon: "Carbon executive verdict body.",
    r2Neon: r2NeonFull,
    compactOnly: true,
  });
  expect(compact.degraded).toBe(false);
  expect(compact.markdown).toContain("Caught middle-file LFI bug");
  expect(compact.markdown).not.toContain("<details>");
  expect(compact.markdown.length).toBeLessThan(r2NeonFull.length);
});
