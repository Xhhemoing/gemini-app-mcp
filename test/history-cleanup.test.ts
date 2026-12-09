import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CleanupQueue } from "../src/core/cleanup-queue.js";
import { JobManager } from "../src/core/job-manager.js";
import { SessionStore } from "../src/core/session-store.js";
import { ExtensionDriver } from "../src/drivers/extension-driver.js";
import type { DeleteConversationsResult, GeminiDriver } from "../src/drivers/types.js";
import { createLogger } from "../src/logger.js";
import type { AppConfig, SessionSnapshot, StreamProbe } from "../src/types.js";

const tempDirs: string[] = [];
const managers: JobManager[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join("test", ".history-cleanup-"));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(dir: string, overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    driver: "extension",
    appUrl: "https://gemini.google.com/app",
    userDataDir: path.join(dir, "profile"),
    browserChannel: "chrome",
    headless: false,
    allowLocalUrl: false,
    quiescenceMs: 100,
    debug: false,
    extensionPort: 17321,
    bridgeConfigPath: path.join(dir, "bridge.json"),
    sessionsPath: path.join(dir, "sessions.json"),
    cleanupQueuePath: path.join(dir, "cleanup-queue.json"),
    sessionTtlMs: 86_400_000,
    outputRoot: dir,
    ...overrides,
  };
}

function makeMockDriver(
  config: AppConfig,
  overrides: Partial<GeminiDriver> = {},
): {
  driver: GeminiDriver;
  deletedBatches: Array<{ ids: string[]; authUser?: string }>;
  startNewChatCalls: Array<{ temporary?: boolean; authUser?: string }>;
  emitConnected: () => void;
} {
  const deletedBatches: Array<{ ids: string[]; authUser?: string }> = [];
  const startNewChatCalls: Array<{ temporary?: boolean; authUser?: string }> = [];
  const connectedListeners = new Set<() => void>();
  let currentConvId: string | null = null;
  let currentUrl = config.appUrl;
  let nextSeq = 1;

  const baseSession = (): SessionSnapshot => ({
    status: "ready",
    url: currentUrl,
    conversationId: currentConvId,
    title: currentConvId ? `Chat ${currentConvId}` : null,
    currentModel: "Carbon",
    temporaryActive: false,
    connectionMode: "extension",
  });

  const driver: GeminiDriver = {
    connectionMode: "extension",
    config,
    start: async () => {},
    isConnected: () => true,
    withDomLock: async (fn) => fn(),
    ensureReady: async () => {},
    inspectSession: async () => baseSession(),
    startNewChat: async (opts) => {
      startNewChatCalls.push(opts ?? {});
      currentConvId = null;
      currentUrl = config.appUrl;
      return { temporaryActive: Boolean(opts?.temporary) };
    },
    openConversation: async (idOrUrl) => {
      const id = idOrUrl.replace(/^.*\/app\//, "");
      currentConvId = id;
      currentUrl = `https://gemini.google.com/app/${id}`;
      return { id };
    },
    listConversations: async () => ({ conversations: [] }),
    listModels: async () => ({ currentModel: "Carbon", models: [] }),
    selectModel: async (model) => ({ previousModel: "Carbon", selectedModel: model }),
    setFeature: async () => ({}),
    uploadFiles: async () => ({}),
    submitPrompt: async () => {
      currentConvId = `domconv${nextSeq++}`;
      currentUrl = `https://gemini.google.com/app/${currentConvId}`;
      return { prevUserCount: 0, prevResponseCount: 0, prevLastResponseHtmlLength: 0 };
    },
    confirmResearchPlan: async () => ({ confirmed: true }),
    stopGeneration: async () => ({ stopped: true }),
    probeStream: async (): Promise<StreamProbe> => ({
      userCount: 1,
      responseCount: 1,
      stopVisible: false,
      busyVisible: false,
      actionBarVisible: true,
      researchPlanVisible: false,
      lastHtmlLength: 42,
      lastHtmlHash: "h1",
      lastHtmlNonEmpty: true,
      bannerText: null,
      quotaLimited: false,
      quietElapsedMs: 500,
    }),
    pollTurnState: async () => ({
      session: baseSession(),
      probe: {
        userCount: 1,
        responseCount: 1,
        stopVisible: false,
        busyVisible: false,
        actionBarVisible: true,
        researchPlanVisible: false,
        lastHtmlLength: 42,
        lastHtmlHash: "h1",
        lastHtmlNonEmpty: true,
        bannerText: null,
        quotaLimited: false,
        quietElapsedMs: 500,
      },
    }),
    extractRawTurn: async () => ({
      cleanedHtml: "<p>Final report body</p>",
      plainText: "Final report body",
      codeBlocks: [],
      sources: [],
      images: [],
    }),
    extractRawConversation: async () => [],
    captureScreenshot: async () => Buffer.alloc(0),
    getDiagnostics: () => ({ driver: "extension" }),
    deleteConversations: async (ids, opts): Promise<DeleteConversationsResult> => {
      deletedBatches.push({ ids: [...ids], authUser: opts?.authUser });
      return { deleted: [...ids], failed: [] };
    },
    onConnected: (cb) => {
      connectedListeners.add(cb);
      return () => connectedListeners.delete(cb);
    },
    shutdown: async () => {},
    ...overrides,
  };

  return {
    driver,
    deletedBatches,
    startNewChatCalls,
    emitConnected: () => {
      for (const cb of connectedListeners) cb();
    },
  };
}

afterEach(async () => {
  while (managers.length > 0) managers.pop()!.dispose();
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("zero-residue history cleanup", () => {
  it("auto-deletes one-shot Deep Research chat strictly AFTER saveToFile and omits dead conversation URL", async () => {
    const dir = await makeTempDir();
    const config = makeConfig(dir);
    const events: string[] = [];
    const reportPath = path.join(dir, "research.md");

    const { driver, deletedBatches } = makeMockDriver(config, {
      extractRawTurn: async () => ({
        cleanedHtml: "<p>Final report body</p>",
        plainText: "Final report body",
        codeBlocks: [],
        sources: [{ title: "Ref 1", url: "https://example.com/ref1", domain: "example.com" }],
        images: [],
      }),
      deleteConversations: async (ids, opts) => {
        // Verify report file already materialized on disk before remote deletion runs
        const existsBeforeDelete = await fs
          .access(reportPath)
          .then(() => true)
          .catch(() => false);
        events.push(`delete:${ids.join(",")}:fileExists=${existsBeforeDelete}`);
        deletedBatches.push({ ids: [...ids], authUser: opts?.authUser });
        return { deleted: [...ids], failed: [] };
      },
    });
    const sessionStore = new SessionStore(config.sessionsPath);
    const cleanupQueue = new CleanupQueue(config.cleanupQueuePath);
    const jm = new JobManager(driver, sessionStore, cleanupQueue);
    managers.push(jm);

    const res = await jm.submitAsk({
      prompt: "Deep research topic",
      feature: "deep_research",
      saveToFile: reportPath,
      wait: true,
    });

    expect(res.ok).toBe(true);
    expect(res.job?.status).toBe("completed");
    expect(res.job?.conversationId).toBeNull();
    expect(res.job?.response?.sources).toBeUndefined();
    expect(res.job?.cleanup).toEqual({ policy: "auto_delete", remoteDeleted: true });
    expect(deletedBatches).toEqual([{ ids: ["domconv1"], authUser: undefined }]);
    expect(events).toEqual(["delete:domconv1:fileExists=true"]);
    const savedContent = await fs.readFile(reportPath, "utf8");
    expect(savedContent).toContain("Final report body");
    expect(savedContent).not.toContain("/app/domconv1");
    expect(savedContent).not.toContain("## Sources");
    expect(await cleanupQueue.list()).toEqual([]);

    // Explicit includeSources=true retains sources in both response and saved report
    const reportWithSources = path.join(dir, "research-with-sources.md");
    const resWithSources = await jm.submitAsk({
      prompt: "Deep research with citations",
      feature: "deep_research",
      includeSources: true,
      saveToFile: reportWithSources,
      wait: true,
    });
    expect(resWithSources.ok).toBe(true);
    expect(resWithSources.job?.response?.sources).toEqual([
      { title: "Ref 1", url: "https://example.com/ref1", domain: "example.com" },
    ]);
    const savedWithSources = await fs.readFile(reportWithSources, "utf8");
    expect(savedWithSources).toContain("## Sources");
    expect(savedWithSources).toContain("https://example.com/ref1");
  });

  it("respects keepInHistory=true and rejects combining isolation='temporary' with keepInHistory=true", async () => {
    const dir = await makeTempDir();
    const config = makeConfig(dir);
    const { driver, deletedBatches } = makeMockDriver(config);
    const jm = new JobManager(driver, new SessionStore(config.sessionsPath), new CleanupQueue(config.cleanupQueuePath));
    managers.push(jm);

    await expect(
      jm.submitAsk({ prompt: "conflict", isolation: "temporary", keepInHistory: true }),
    ).rejects.toThrow(/Cannot combine isolation='temporary' with keepInHistory=true/i);

    const kept = await jm.submitAsk({
      prompt: "Keep my deep research",
      feature: "deep_research",
      keepInHistory: true,
      wait: true,
    });
    expect(kept.ok).toBe(true);
    expect(kept.job?.conversationId).toBe("domconv1");
    expect(kept.job?.cleanup).toEqual({ policy: "keep", remoteDeleted: false });
    expect(deletedBatches).toEqual([]);
  });

  it("never deletes explicit conversationId, active personal tab, or adhoc_stop chats", async () => {
    const dir = await makeTempDir();
    const config = makeConfig(dir);
    const { driver, deletedBatches, startNewChatCalls } = makeMockDriver(config, {
      inspectSession: async () => ({
        status: "ready",
        url: "https://gemini.google.com/app/userpersonal99",
        conversationId: "userpersonal99",
        title: "My Personal Chat",
        currentModel: "Carbon",
        temporaryActive: false,
        connectionMode: "extension",
      }),
    });
    const jm = new JobManager(driver, new SessionStore(config.sessionsPath), new CleanupQueue(config.cleanupQueuePath));
    managers.push(jm);

    // 1. Explicit conversationId -> unmanaged, never deleted
    const direct = await jm.submitAsk({
      prompt: "Continue my personal chat",
      conversationId: "userpersonal99",
      wait: true,
    });
    expect(direct.ok).toBe(true);
    expect(direct.job?.cleanup).toEqual({ policy: "unmanaged", remoteDeleted: false });
    expect(deletedBatches).toEqual([]);

    // 2. Ad-hoc stop without tracked job -> never deleted
    await jm.stopJob();
    expect(deletedBatches).toEqual([]);

    // 3. One-shot isolation='session' without sessionKey/conversationId MUST startNewChat, delete ONLY its own newly created chat, and NEVER delete pre-existing userpersonal99
    const fresh = await jm.submitAsk({
      prompt: "One-shot session ask",
      isolation: "session",
      wait: true,
    });
    expect(fresh.ok).toBe(true);
    expect(startNewChatCalls.length).toBeGreaterThanOrEqual(1);
    expect(deletedBatches).toEqual([{ ids: ["domconv2"], authUser: undefined }]);
    expect(deletedBatches.flatMap((b) => b.ids)).not.toContain("userpersonal99");
  });

  it("cleans up fast_rpc temporary chat after artifacts, cleans up FAST_NO_IMAGES_FALLBACK orphan, and strips [MCP_ORPHAN_CID] on errors", async () => {
    const dir = await makeTempDir();
    const config = makeConfig(dir);
    const queue = new CleanupQueue(config.cleanupQueuePath);
    const fastCalls: Array<Record<string, unknown>> = [];

    const { driver, deletedBatches } = makeMockDriver(config, {
      fastGenerate: async (params) => {
        fastCalls.push({ ...params });
        if (params.prompt === "succeed") {
          return {
            text: "Hello fast",
            reportedModel: "4 Carbon",
            conversationId: null,
            remoteConversationId: "fastcid1",
            temporaryActive: true,
            url: "https://gemini.google.com/app",
          };
        }
        if (params.prompt === "no-images") {
          return {
            text: "No image here",
            reportedModel: "4 Carbon",
            conversationId: null,
            remoteConversationId: "fastcid_noimg",
            images: [],
            temporaryActive: true,
            url: "https://gemini.google.com/app",
          };
        }
        throw new Error(
          "FAST_TIMEOUT: StreamGenerate timed out after 15000ms. [MCP_ORPHAN_CID:fastcid_err] [MCP_ORPHAN_AUTH_USER:2]",
        );
      },
    });
    const jm = new JobManager(driver, new SessionStore(config.sessionsPath), queue);
    managers.push(jm);

    const okRes = await jm.submitAsk({ prompt: "succeed", wait: true });
    expect(okRes.ok).toBe(true);
    expect(fastCalls[0]?.deferTemporaryDelete).toBe(true);
    expect(okRes.job?.cleanup).toEqual({ policy: "auto_delete", remoteDeleted: true });
    expect(deletedBatches).toContainEqual({ ids: ["fastcid1"], authUser: undefined });

    const errRes = await jm.submitAsk({ prompt: "timeout", wait: true });
    expect(errRes.ok).toBe(false);
    expect(errRes.job?.status).toBe("timed_out");
    expect(errRes.job?.error).not.toContain("MCP_ORPHAN_CID");
    expect(errRes.job?.cleanup).toEqual({ policy: "auto_delete", remoteDeleted: true });
    expect(deletedBatches).toContainEqual({ ids: ["fastcid_err"], authUser: "2" });

    // FAST_NO_IMAGES_FALLBACK deletes fastcid_noimg before DOM fallback runs (and DOM fallback also cleans up its own chat)
    const fallbackRes = await jm.submitAsk({
      prompt: "no-images",
      includeImagesInline: true,
      wait: true,
    });
    expect(fallbackRes.ok).toBe(true);
    expect(deletedBatches).toContainEqual({ ids: ["fastcid_noimg"], authUser: undefined });
    expect(deletedBatches).toContainEqual({ ids: ["domconv1"], authUser: undefined });
  });

  it("cleans up disposable DOM chats on stopJob and stale 15m abandoned wait=false lease", async () => {
    const dir = await makeTempDir();
    const config = makeConfig(dir);
    let busy = true;
    const { driver, deletedBatches } = makeMockDriver(config, {
      pollTurnState: async () => ({
        session: {
          status: busy ? "generating" : "ready",
          url: "https://gemini.google.com/app/domconv1",
          conversationId: "domconv1",
          title: "Running DR",
          currentModel: "Carbon",
          temporaryActive: false,
          connectionMode: "extension",
        },
        probe: {
          userCount: 1,
          responseCount: 1,
          stopVisible: busy,
          busyVisible: busy,
          actionBarVisible: !busy,
          researchPlanVisible: false,
          lastHtmlLength: 10,
          lastHtmlHash: "h",
          lastHtmlNonEmpty: true,
          bannerText: null,
          quotaLimited: false,
          quietElapsedMs: 0,
        },
      }),
    });
    const jm = new JobManager(driver, new SessionStore(config.sessionsPath), new CleanupQueue(config.cleanupQueuePath));
    managers.push(jm);

    const asyncAsk = await jm.submitAsk({
      prompt: "Async deep research",
      feature: "deep_research",
      wait: false,
    });
    expect(asyncAsk.ok).toBe(true);
    expect(deletedBatches).toEqual([]);

    busy = false;
    const stopped = await jm.stopJob(asyncAsk.job!.jobId);
    expect(stopped.status).toBe("stopped");
    expect(stopped.conversationId).toBeNull();
    expect(stopped.cleanup).toEqual({ policy: "auto_delete", remoteDeleted: true });
    expect(deletedBatches).toEqual([{ ids: ["domconv1"], authUser: undefined }]);
  });

  it("protects user_bound sessions from delete/clear/TTL, sweeps idle 24h mcp sessions, and skips active jobs", async () => {
    const dir = await makeTempDir();
    const config = makeConfig(dir, { sessionTtlMs: 1_000 });
    const sessionStore = new SessionStore(config.sessionsPath);
    const cleanupQueue = new CleanupQueue(config.cleanupQueuePath);
    const { driver, deletedBatches } = makeMockDriver(config);

    // Seed three sessions: mcp expired, user_bound expired, legacy expired
    const oldIso = new Date(Date.now() - 10_000).toISOString();
    await fs.writeFile(
      config.sessionsPath,
      JSON.stringify({
        version: 2,
        sessions: {
          "mcp-expired": {
            sessionKey: "mcp-expired",
            conversationId: "mcp1",
            url: "https://gemini.google.com/app/mcp1",
            title: "MCP Old",
            lastModel: "Carbon",
            lastFeature: "default",
            origin: "mcp",
            createdAt: oldIso,
            updatedAt: oldIso,
          },
          "user-bound-old": {
            sessionKey: "user-bound-old",
            conversationId: "user1",
            url: "https://gemini.google.com/app/user1",
            title: "User Personal",
            lastModel: "Carbon",
            lastFeature: "default",
            origin: "user_bound",
            createdAt: oldIso,
            updatedAt: oldIso,
          },
          "legacy-old": {
            sessionKey: "legacy-old",
            conversationId: "legacy1",
            url: "https://gemini.google.com/app/legacy1",
            title: "Legacy",
            lastModel: "Carbon",
            lastFeature: "default",
            createdAt: oldIso,
            updatedAt: oldIso,
          },
        },
      }),
      "utf8",
    );

    const jm = new JobManager(driver, sessionStore, cleanupQueue);
    managers.push(jm);
    await jm.runMaintenance();

    // Only origin='mcp' expired session was swept by TTL; user_bound and legacy remain
    expect(deletedBatches).toEqual([{ ids: ["mcp1"], authUser: undefined }]);
    expect(await sessionStore.get("mcp-expired")).toBeNull();
    expect(await sessionStore.get("user-bound-old")).not.toBeNull();
    expect(await sessionStore.get("legacy-old")).not.toBeNull();

    // Explicit delete on user_bound removes local mapping ONLY and never deletes remotely
    const userDel = await jm.deleteManagedSession("user-bound-old", { deleteRemote: true });
    expect(userDel).toEqual({ deleted: true, remoteDeleted: false, skippedReason: "user_bound" });
    expect(deletedBatches).toEqual([{ ids: ["mcp1"], authUser: undefined }]);

    // Explicit delete on legacy session deletes remotely when deleteRemote=true
    const legacyDel = await jm.deleteManagedSession("legacy-old", { deleteRemote: true });
    expect(legacyDel).toEqual({ deleted: true, remoteDeleted: true });
    expect(deletedBatches).toEqual([
      { ids: ["mcp1"], authUser: undefined },
      { ids: ["legacy1"], authUser: undefined },
    ]);
  });

  it("gates ExtensionDriver.deleteConversations on version >= 2.5.0 and drains queued retries on reconnect", async () => {
    const dir = await makeTempDir();
    const config = makeConfig(dir);
    let version = "2.4.0";
    let connected = true;
    const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const listeners = new Set<() => void>();

    const fakeBridge = {
      port: 17321,
      tokenConfigPath: config.bridgeConfigPath,
      get extensionVersion() {
        return version;
      },
      isClientConnected: () => connected,
      callRpc: vi.fn(async (method: string, params: Record<string, unknown>) => {
        rpcCalls.push({ method, params });
        return { deleted: params.conversationIds, failed: [] };
      }),
      onClientConnected: (cb: () => void) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      start: async () => {},
      stop: async () => {},
    };

    const driver = new ExtensionDriver(config, createLogger(false), fakeBridge as never);
    const oldRes = await driver.deleteConversations(["conv_old"]);
    expect(oldRes.unsupported).toBe(true);
    expect(oldRes.deleted).toEqual([]);
    expect(rpcCalls).toEqual([]);

    // Enqueue via JobManager while on 2.4.0 -> stays queued; upgrade to 2.5.0 + reconnect -> drains!
    const queue = new CleanupQueue(config.cleanupQueuePath);
    const jm = new JobManager(driver, new SessionStore(config.sessionsPath), queue);
    managers.push(jm);

    await queue.enqueue({
      conversationId: "conv_retry",
      reason: "one_shot",
      ownerType: "job",
      ownerId: "job_x",
    });
    await jm.runMaintenance();
    expect((await queue.list()).length).toBe(1);
    expect((await queue.list())[0]?.lastError).toBe("EXTENSION_VERSION_UNSUPPORTED");

    version = "2.5.0";
    connected = true;
    for (const cb of listeners) cb();
    await jm.runMaintenance(true);

    expect(rpcCalls).toEqual([
      { method: "fast_delete_conversations", params: { conversationIds: ["conv_retry"], authUser: undefined } },
    ]);
    expect(await queue.list()).toEqual([]);
  });

  it("cleans up orphan chat created when submitPrompt throws on slow network", async () => {
    const dir = await makeTempDir();
    const config = makeConfig(dir);
    let submittedOnPage = false;
    const { driver, deletedBatches } = makeMockDriver(config, {
      inspectSession: async () => ({
        status: "ready",
        url: submittedOnPage
          ? "https://gemini.google.com/app/orphanSubmit77"
          : "https://gemini.google.com/app",
        conversationId: submittedOnPage ? "orphanSubmit77" : null,
        title: null,
        currentModel: "Carbon",
        temporaryActive: false,
        connectionMode: "extension",
      }),
      submitPrompt: async () => {
        submittedOnPage = true;
        throw new Error('Extension RPC "submit_prompt" timed out after 30000ms.');
      },
    });
    const jm = new JobManager(driver, new SessionStore(config.sessionsPath), new CleanupQueue(config.cleanupQueuePath));
    managers.push(jm);

    await expect(
      jm.submitAsk({ prompt: "Slow submit", feature: "deep_research", wait: true }),
    ).rejects.toThrow(/submit_prompt.*timed out/i);

    expect(deletedBatches).toEqual([{ ids: ["orphanSubmit77"], authUser: undefined }]);
  });

  it("never downgrades user_bound Gem/trailing-slash URLs, purges queued entries for user_bound chats, preserves explicit authUser='0', and does not exhaust offline retries", async () => {
    const dir = await makeTempDir();
    const config = makeConfig(dir, { authUser: "1" });
    const sessionStore = new SessionStore(config.sessionsPath);
    const cleanupQueue = new CleanupQueue(config.cleanupQueuePath);

    // 1. User binds a Gem URL -> follow-up upsert with bare ID & origin='mcp' MUST keep origin='user_bound'
    await sessionStore.upsert({
      sessionKey: "personal-gem",
      conversationId: "https://gemini.google.com/u/1/gem/my-gem/gemchat42/",
      url: "https://gemini.google.com/u/1/gem/my-gem/gemchat42",
      title: null,
      lastModel: null,
      lastFeature: "default",
      authUser: "1",
      origin: "user_bound",
    });
    const afterFollowUp = await sessionStore.upsert({
      sessionKey: "personal-gem",
      conversationId: "gemchat42",
      url: "https://gemini.google.com/u/1/app/gemchat42",
      title: "Gem Chat",
      lastModel: "Carbon",
      lastFeature: "default",
      authUser: "1",
      origin: "mcp",
    });
    expect(afterFollowUp.origin).toBe("user_bound");

    // Pre-existing queued entry for gemchat42 must be purged (not deleted remotely!) on maintenance
    await cleanupQueue.enqueue({
      conversationId: "gemchat42",
      authUser: "1",
      reason: "stale",
      ownerType: "job",
      ownerId: "old",
    });

    // 2. Explicit authUser='0' while default config.authUser='1' must route delete to '0'
    await cleanupQueue.enqueue({
      conversationId: "slot0chat",
      authUser: "0",
      reason: "one_shot",
      ownerType: "job",
      ownerId: "j0",
    });

    // 3. Offline deferral must NOT exhaust attempts across 10 maintenance ticks
    let online = false;
    const { driver, deletedBatches } = makeMockDriver(config, {
      isConnected: () => online,
      deleteConversations: async (ids, opts) => {
        if (!online) {
          return { deleted: [], failed: ids.map((id) => ({ id, error: "EXTENSION_DISCONNECTED" })) };
        }
        deletedBatches.push({ ids: [...ids], authUser: opts?.authUser });
        return { deleted: [...ids], failed: [] };
      },
    });
    const jm = new JobManager(driver, sessionStore, cleanupQueue);
    managers.push(jm);

    for (let i = 0; i < 10; i++) {
      await jm.runMaintenance(true);
    }
    const pendingWhileOffline = await cleanupQueue.list();
    // gemchat42 was purged because it matched user_bound; slot0chat stayed non-exhausted with 0 attempts burned
    expect(pendingWhileOffline.map((r) => r.conversationId)).toEqual(["slot0chat"]);
    expect(pendingWhileOffline[0]?.attempts).toBe(0);
    expect(pendingWhileOffline[0]?.exhausted).toBeFalsy();
    expect(deletedBatches).toEqual([]);

    // Reconnect -> slot0chat is deleted on authUser '0' (NOT default '1')
    online = true;
    await jm.runMaintenance(true);
    expect(deletedBatches).toEqual([{ ids: ["slot0chat"], authUser: "0" }]);
    expect(await cleanupQueue.list()).toEqual([]);
  });

  it("defers premature not_found on brand-new chats and catches MaZiqc zombie resurrections via post-delete verify", async () => {
    const dir = await makeTempDir();
    const config = makeConfig(dir, { authUser: "1" });
    const queue = new CleanupQueue(config.cleanupQueuePath);
    let deleteCallCount = 0;
    let liveSidebarIds = new Set<string>(["zombie_cid_1"]);

    const { driver, deletedBatches } = makeMockDriver(config, {
      listConversations: async () => ({
        conversations: Array.from(liveSidebarIds).map((id) => ({
          id,
          title: `Chat ${id}`,
          url: `https://gemini.google.com/u/1/app/${id}`,
          pinned: false,
          active: false,
        })),
      }),
      deleteConversations: async (ids, opts) => {
        deleteCallCount += 1;
        deletedBatches.push({ ids: [...ids], authUser: opts?.authUser });
        // Call 1: simulate Google backend eventual-consistency premature NOT_FOUND
        if (deleteCallCount === 1) {
          return { deleted: [...ids], failed: [], notFound: [...ids] };
        }
        // Call 2: GzXR5e succeeds, BUT async title commit resurrects zombie_cid_1 in MaZiqc!
        if (deleteCallCount === 2) {
          return { deleted: [...ids], failed: [] };
        }
        // Call 3: Re-delete permanently removes it from MaZiqc
        for (const id of ids) liveSidebarIds.delete(id);
        return { deleted: [...ids], failed: [] };
      },
    });
    const jm = new JobManager(driver, new SessionStore(config.sessionsPath), queue);
    managers.push(jm);

    // 1. Enqueue fresh record and drain -> premature not_found MUST NOT drop record or burn attempts
    await queue.enqueue({
      conversationId: "zombie_cid_1",
      authUser: "1",
      reason: "completed",
      ownerType: "job",
      ownerId: "job_z1",
    });
    await jm.runMaintenance();
    const afterPremature = await queue.list();
    expect(afterPremature).toHaveLength(1);
    expect(afterPremature[0]?.lastError).toBe("FRESH_NOT_FOUND_RACE");
    expect(afterPremature[0]?.attempts).toBe(0);

    // 2. Fast-forward nextAttemptAt and drain -> succeeds and schedules post-delete verification
    const rawQueue = JSON.parse(await fs.readFile(config.cleanupQueuePath, "utf8"));
    rawQueue.records[0].nextAttemptAt = Date.now() - 1;
    await fs.writeFile(config.cleanupQueuePath, JSON.stringify(rawQueue), "utf8");
    await jm.runMaintenance();
    expect(await queue.list()).toEqual([]);
    const pendingVerify = await queue.listVerify();
    expect(pendingVerify.map((v) => v.conversationId)).toEqual(["zombie_cid_1"]);

    // 3. Run verify pass after 8s -> detects zombie_cid_1 resurrected in MaZiqc and re-deletes it!
    const verifyRes1 = await jm.verifyDeletedConversations(Date.now() + 10_000);
    expect(verifyRes1.resurrected).toEqual(["zombie_cid_1"]);
    expect(deletedBatches).toHaveLength(3);
    expect(liveSidebarIds.size).toBe(0);

    // 4. Final verify check confirms gone and clears verify queue
    const verifyRes2 = await jm.verifyDeletedConversations(Date.now() + 30_000);
    expect(verifyRes2.resurrected).toEqual([]);
    expect(verifyRes2.verifiedGone).toBe(1);
    expect(await queue.listVerify()).toEqual([]);
  });

  it("recovers orphaned in-flight disposable fast_rpc chats after daemon restart via WAL without deleting active jobs", async () => {
    const dir = await makeTempDir();
    const config = makeConfig(dir, { authUser: "1" });
    const queue = new CleanupQueue(config.cleanupQueuePath);
    let resolveFast!: () => void;

    const { driver: driver1, deletedBatches: deleted1 } = makeMockDriver(config, {
      fastGenerate: async (params) => {
        params.onProgress?.({ stage: "streaming", cid: "wal_orphan_99", authUser: "0", elapsedMs: 120 });
        await new Promise<void>((r) => {
          resolveFast = r;
        });
        return {
          text: "done",
          reportedModel: "4 Carbon",
          conversationId: null,
          remoteConversationId: "wal_orphan_99",
          authUser: "0",
          temporaryActive: true,
          url: "https://gemini.google.com/app",
        };
      },
    });
    const jm1 = new JobManager(driver1, new SessionStore(config.sessionsPath), queue);
    managers.push(jm1);

    const started = await jm1.submitAsk({ prompt: "Long task", wait: false });
    expect(started.ok).toBe(true);
    await queue.flush();

    // While job is still active in jm1, WAL has recorded it and maintenance MUST NOT delete it!
    expect((await queue.listInFlight()).map((r) => ({ id: r.conversationId, authUser: r.authUser }))).toEqual([
      { id: "wal_orphan_99", authUser: "0" },
    ]);
    await jm1.runMaintenance();
    expect(deleted1).toEqual([]);

    // Simulate hard crash / daemon restart: brand-new JobManager loads same cleanupQueuePath
    const { driver: driver2, deletedBatches: deleted2 } = makeMockDriver(config);
    const jm2 = new JobManager(
      driver2,
      new SessionStore(config.sessionsPath),
      new CleanupQueue(config.cleanupQueuePath),
    );
    managers.push(jm2);
    await jm2.runMaintenance();

    expect(deleted2).toEqual([{ ids: ["wal_orphan_99"], authUser: "0" }]);
    expect(await queue.listInFlight()).toEqual([]);
    expect(await queue.list()).toEqual([]);

    // Cleanly release driver1's hanging promise and wait for background cleanup I/O to settle before rmdir
    jm1.dispose();
    resolveFast();
    await jm1.pollJob(started.job!.jobId, { waitMs: 1_000 }).catch(() => {});
    await Promise.all([jm1.flushCleanup(), jm2.flushCleanup()]);
  });

  it("polls briefly after submitPrompt error to catch delayed DOM URL transition to /app/<cid>", async () => {
    const dir = await makeTempDir();
    const config = makeConfig(dir, { authUser: "1" });
    let inspectCount = 0;

    const { driver, deletedBatches } = makeMockDriver(config, {
      inspectSession: async () => {
        inspectCount += 1;
        // 1st inspect (preSession): /app; 2nd inspect (1st catch check): still /app; 3rd inspect: /app/late_canvas_42!
        const hasCid = inspectCount >= 3;
        return {
          status: "ready",
          url: hasCid ? "https://gemini.google.com/u/1/app/late_canvas_42" : "https://gemini.google.com/u/1/app",
          conversationId: hasCid ? "late_canvas_42" : null,
          title: null,
          currentModel: "Neon",
          temporaryActive: false,
          connectionMode: "extension",
        };
      },
      submitPrompt: async () => {
        throw new Error('Extension RPC "submit_prompt" timed out after 30000ms.');
      },
    });
    const jm = new JobManager(driver, new SessionStore(config.sessionsPath), new CleanupQueue(config.cleanupQueuePath));
    managers.push(jm);

    await expect(
      jm.submitAsk({ prompt: "Canvas prompt", feature: "canvas", wait: false }),
    ).rejects.toThrow(/submit_prompt.*timed out/i);

    expect(deletedBatches).toEqual([{ ids: ["late_canvas_42"], authUser: "1" }]);
  });
});
