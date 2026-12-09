import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { JobManager } from "../src/core/job-manager.js";
import { SessionStore } from "../src/core/session-store.js";
import type { GeminiDriver } from "../src/drivers/types.js";
import type { SessionSnapshot, StreamProbe } from "../src/types.js";

function createPollFixture() {
  const ready: SessionSnapshot = {
    status: "ready",
    url: "https://gemini.google.com/app",
    conversationId: null,
    title: null,
    currentModel: null,
    connectionMode: "extension",
  };
  const response: StreamProbe = {
    userCount: 1,
    responseCount: 1,
    stopVisible: false,
    busyVisible: false,
    actionBarVisible: true,
    researchPlanVisible: false,
    lastHtmlLength: 20,
    lastHtmlHash: "answer",
    lastHtmlNonEmpty: true,
    bannerText: null,
    quotaLimited: false,
  };
  const pollTurnState = vi.fn<GeminiDriver["pollTurnState"]>(async () => ({ session: ready, probe: response }));
  const driver = {
    connectionMode: "extension",
    config: { appUrl: ready.url, quiescenceMs: 0 },
    supportsTabSlots: () => true,
    ensureReady: async () => {},
    inspectSession: async () => ready,
    startNewChat: async () => ({ temporaryActive: true }),
    submitPrompt: async () => ({ prevUserCount: 0, prevResponseCount: 0, prevLastResponseHtmlLength: 0 }),
    pollTurnState,
    extractRawTurn: async () => ({
      cleanedHtml: "<p>DOM answer</p>",
      plainText: "DOM answer",
      codeBlocks: [],
      sources: [],
      images: [],
    }),
  } as unknown as GeminiDriver;
  const manager = new JobManager(driver, new SessionStore("unused-poll-sessions.json"));
  async function submitDomJob() {
    const { job } = await manager.submitAsk({ prompt: "Poll this turn", wait: false, keepInHistory: true });
    expect(job).toMatchObject({ status: "running", transport: "dom" });
    return job!.jobId;
  }
  return { manager, submitDomJob, pollTurnState, ready, response };
}

it("refreshes a DOM job when batch polling with waitMs=0", async ({ onTestFinished }) => {
  const { manager, submitDomJob, pollTurnState } = createPollFixture();
  onTestFinished(() => manager.dispose());
  const jobId = await submitDomJob();

  const [snapshot] = await manager.pollJobs([jobId], { waitMs: 0 });

  expect(pollTurnState).toHaveBeenCalledOnce();
  expect(snapshot).toMatchObject({ jobId, status: "completed", response: { markdown: "DOM answer" } });
});

it("returns promptly for a completed job and refreshes its running DOM sibling", async ({ onTestFinished }) => {
  const { manager, submitDomJob, pollTurnState, ready, response } = createPollFixture();
  onTestFinished(() => manager.dispose());
  const completedId = await submitDomJob();
  expect((await manager.pollJob(completedId)).status).toBe("completed");
  const runningId = await submitDomJob();
  pollTurnState.mockReset().mockResolvedValue({
    session: { ...ready, status: "generating", title: "Updated DOM title" },
    probe: { ...response, stopVisible: true, busyVisible: true },
  });

  const started = performance.now();
  const snapshots = await manager.pollJobs([completedId, runningId], { waitMs: 500 });

  expect(performance.now() - started).toBeLessThan(500);
  expect(pollTurnState).toHaveBeenCalledOnce();
  expect(snapshots).toMatchObject([
    { jobId: completedId, status: "completed" },
    { jobId: runningId, status: "running", session: { title: "Updated DOM title" } },
  ]);
});

it("ticks a gated DOM job during batch polling so it can recover after login", async ({ onTestFinished }) => {
  const { manager, submitDomJob, pollTurnState, ready } = createPollFixture();
  onTestFinished(() => manager.dispose());
  const jobId = await submitDomJob();
  const gate = { session: { ...ready, status: "needs_login" as const } };
  pollTurnState.mockResolvedValueOnce(gate);
  expect((await manager.pollJob(jobId)).status).toBe("gated");
  pollTurnState.mockClear().mockResolvedValueOnce(gate);

  const [snapshot] = await manager.pollJobs([jobId], { waitMs: 500 });

  expect(pollTurnState).toHaveBeenCalledTimes(2);
  expect(snapshot).toMatchObject({ jobId, status: "completed", session: { status: "ready" } });
});

it("handles a sibling poll rejection that arrives after the batch returns", async ({ onTestFinished }) => {
  const { manager, submitDomJob } = createPollFixture();
  onTestFinished(() => manager.dispose());
  const winnerId = await submitDomJob();
  const siblingId = await submitDomJob();
  let rejectSibling!: (error: Error) => void;
  const sibling = new Promise<never>((_, reject) => { rejectSibling = reject; });
  const pollJob = manager.pollJob.bind(manager);
  const pollSpy = vi.spyOn(manager, "pollJob").mockImplementation((jobId, opts) =>
    jobId === siblingId && opts?.waitMs === 500 ? sibling : pollJob(jobId, opts),
  );
  const onUnhandledRejection = vi.fn();
  process.on("unhandledRejection", onUnhandledRejection);
  try {
    const [winner] = await manager.pollJobs([winnerId, siblingId], { waitMs: 500 });
    expect(winner).toMatchObject({ jobId: winnerId, status: "completed" });
    expect(pollSpy).toHaveBeenCalledWith(siblingId, expect.objectContaining({ waitMs: 500 }));

    rejectSibling(new Error("Late sibling poll failure"));
    await setImmediate();

    expect(onUnhandledRejection).not.toHaveBeenCalled();
  } finally {
    process.off("unhandledRejection", onUnhandledRejection);
  }
});
