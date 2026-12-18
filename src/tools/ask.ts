import type { McpServer, ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { extractCanonicalConversationId } from "../core/cleanup-queue.js";
import { resolveCrossReviewEnabled } from "../core/cross-review.js";
import { applyAskPreset, ASK_PRESETS } from "../core/presets.js";
import type { JobManager } from "../core/job-manager.js";
import type { SessionStore } from "../core/session-store.js";
import type { GeminiDriver } from "../drivers/types.js";
import { errorToolResult, okToolResult, type McpContentBlock } from "./helpers.js";

const ASK_INPUT = {
  prompt: z.string().min(1).describe("Prompt to send."),
  feature: z
    .enum(["default", "deep_research", "create_image", "canvas"])
    .default("default")
    .describe("Feature mode."),
  isolation: z
    .enum(["temporary", "session"])
    .optional()
    .describe("Override chat isolation ('session' auto-selected for sessionKey/conversationId/keepInHistory/deep_research/canvas/long async; 'temporary' bypasses account memory on short text asks)."),
  sessionKey: z
    .string()
    .min(1)
    .max(80)
    .optional()
    .describe("Reuse a named multi-turn session (auto-selects session mode)."),
  conversationId: z
    .string()
    .min(1)
    .optional()
    .describe("Continue an existing conversation by ID or URL (auto-selects session mode)."),
  newChat: z
    .boolean()
    .default(false)
    .describe("Force a fresh chat when sessionKey is omitted."),
  keepInHistory: z
    .boolean()
    .default(false)
    .describe("Persist this one-shot chat in Gemini Web history instead of auto-deleting."),
  model: z
    .string()
    .min(1)
    .optional()
    .describe("Optional model override ('Neon', 'Carbon'). Omit for automatic dual-model cross-review on one-shot default asks. Avoid 'Hydrogen'."),
  crossReview: z
    .boolean()
    .optional()
    .describe(
      "Dual-model Carbon+Neon cross-review (auto-on for one-shot default asks when model is omitted/'Auto'; sheds to single-arbiter under Carbon congestion; skips short translate/summarize/extract prompts <1200 chars unless true).",
    ),
  preset: z
    .enum(ASK_PRESETS)
    .optional()
    .describe(
      "High-signal preset: 'vision_audit' (single-pass Neon UI defect table), 'security_audit' (dual-model P0/P1 audit), 'arch_decision' (dual-model verdict/tradeoffs/No-Gos).",
    ),
  gemId: z
    .string()
    .min(1)
    .optional()
    .describe("Gem ID from gemini_list_gems to mount a custom/system Gem persona."),
  notebookIds: z
    .array(z.string().min(1))
    .max(5)
    .optional()
    .describe("NotebookLM IDs from gemini_list_notebooks for grounded knowledge."),
  files: z
    .array(z.string().min(1))
    .max(10)
    .optional()
    .describe(
      "Local file or directory paths (<=10; directories auto-pack to plain text, preferred over .zip; text files <=64KB inline on fast_rpc).",
    ),
  authUser: z
    .string()
    .regex(/^\d+$/)
    .optional()
    .describe("INTERNAL/DEBUG ONLY: omit for automatic multi-account pool failover."),
  wait: z
    .boolean()
    .default(true)
    .describe("Wait synchronously (auto-hands off to async jobId at 135s); false returns jobId immediately."),
  researchPlanAction: z
    .enum(["auto_confirm", "pause"])
    .default("auto_confirm")
    .describe("Deep Research plan handling: auto_confirm or pause."),
  includeThoughts: z
    .boolean()
    .default(false)
    .describe("Include reasoning/thoughts when present."),
  includeSources: z
    .boolean()
    .default(false)
    .describe("Include grounding/Deep Research source links (default false)."),
  saveToFile: z
    .string()
    .min(1)
    .optional()
    .describe("Save full untruncated Markdown to a local .md/.txt path."),
  overwriteSaveFile: z
    .boolean()
    .default(false)
    .describe("Allow overwriting existing saveToFile."),
  downloadImagesDir: z
    .string()
    .min(1)
    .optional()
    .describe("Save generated images to this local directory."),
  includeImagesInline: z
    .boolean()
    .default(false)
    .describe("Return generated images inline as MCP image blocks."),
  maxResponseChars: z
    .number()
    .int()
    .min(200)
    .max(500_000)
    .optional()
    .describe(
      "Max inline Markdown chars. Replies >2000 chars auto-save to disk/saveToFile and return a <=3KB Prism receipt (`response.receipt`).",
    ),
  timeoutMs: z
    .number()
    .int()
    .min(5_000)
    .max(7_200_000)
    .optional()
    .describe("Exact timeout in ms (default 420s Carbon; 180s Neon; 600s deep_research; max 7200s)."),
};

const POLL_INPUT = {
  jobId: z
    .string()
    .min(1)
    .optional()
    .describe("Job ID (`job_*`/`cross_*`) or stateless `hdl_*` recoveryHandle from gemini_ask."),
  jobIds: z
    .array(z.string().min(1))
    .min(1)
    .max(32)
    .optional()
    .describe("Poll multiple `jobId`/`hdl_*` tokens; returns when any finishes or awaits plan confirmation."),
  action: z
    .enum(["poll", "confirm_research_plan", "cancel"])
    .default("poll")
    .describe("Action: poll, confirm_research_plan, or cancel."),
  cancel: z
    .boolean()
    .optional()
    .describe("Legacy alias for action='cancel'."),
  waitMs: z
    .number()
    .int()
    .min(0)
    .max(120_000)
    .default(25_000)
    .describe("Wait duration in ms (default 25000; 0 for immediate snapshot)."),
  maxResponseChars: z
    .number()
    .int()
    .min(200)
    .max(500_000)
    .optional()
    .describe("Override max inline Markdown chars."),
};

const SESSIONS_INPUT = {
  action: z
    .enum(["list", "get", "bind", "delete", "clear"])
    .default("list")
    .describe("Session store action."),
  sessionKey: z
    .string()
    .min(1)
    .max(80)
    .optional()
    .describe("Target sessionKey (for get/bind/delete)."),
  conversationId: z
    .string()
    .min(1)
    .optional()
    .describe("Conversation ID (for bind)."),
  authUser: z
    .string()
    .regex(/^\d+$/)
    .optional()
    .describe("Account slot for bind (optional)."),
  deleteRemote: z
    .boolean()
    .default(true)
    .describe("Also delete remote MCP-owned chats on delete/clear (user-bound chats are preserved)."),
};

function createProgressNotifier(extra: Parameters<ToolCallback>[0]) {
  const progressToken = extra._meta?.progressToken;
  if (progressToken === undefined) return undefined;
  let step = 0;
  return (message: string) => {
    if (extra.signal.aborted) return;
    void extra.sendNotification({
      method: "notifications/progress",
      params: { progressToken, progress: ++step, message },
    }).catch(() => {});
  };
}

function detachJobInlineImages<
  T extends { response?: { inlineImages?: Array<{ mimeType: string; base64: string }> } },
>(job: T, extraBlocks: McpContentBlock[], includeIndices = false): T {
  if (!job.response) return job;
  const imageBlockIndices: number[] = [];
  for (const img of job.response.inlineImages ?? []) {
    imageBlockIndices.push(extraBlocks.length);
    extraBlocks.push({ type: "image", mimeType: img.mimeType, data: img.base64 });
  }
  return {
    ...job,
    response: {
      ...job.response,
      inlineImages: undefined,
      ...(includeIndices && imageBlockIndices.length > 0 ? { inlineImageBlockIndices: imageBlockIndices } : {}),
    },
  };
}

function isNonFailureJobStatus(status: string): boolean {
  return status === "completed" || status === "running" || status === "awaiting_research_plan";
}

export function registerAskTools(
  server: McpServer,
  driver: GeminiDriver,
  jobManager: JobManager,
  sessionStore: SessionStore,
): void {
  server.registerTool(
    "gemini_ask",
    {
      title: "Ask Gemini App",
      description:
        "Ask Gemini Web (1M+ context, Search, Python sandbox, Deep Research, Canvas, Imagen). One-shot default asks without `model` auto-run Carbon+Neon cross-review; specify `model='Neon'` for parallel fan-out, trivial lookups, or multi-turn chats. Auto-cleans remote history.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: true,
      },
      inputSchema: ASK_INPUT,
    },
    async (args, extra) => {
      try {
        const notify = createProgressNotifier(extra);
        const onProgress = notify
          ? (p: { stage: string; textChars?: number; thoughtChars?: number }) => {
              const detail =
                p.stage === "streaming"
                  ? `streaming (${p.textChars ?? 0} chars)`
                  : p.stage === "thinking"
                    ? `thinking (${p.thoughtChars ?? 0} chars)`
                    : p.stage;
              notify(`Gemini ${detail}`);
            }
          : undefined;
        const resolvedPreset = applyAskPreset({
          preset: args.preset,
          prompt: args.prompt,
          model: args.model,
          crossReview: args.crossReview,
        });
        const effectiveCrossReview = resolveCrossReviewEnabled({
          crossReview: resolvedPreset.crossReview,
          feature: args.feature,
          model: resolvedPreset.model,
          sessionKey: args.sessionKey,
          conversationId: args.conversationId,
          prompt: resolvedPreset.prompt,
        });
        const result = await jobManager.submitAsk({
          ...args,
          prompt: resolvedPreset.prompt,
          model: resolvedPreset.model,
          crossReview: effectiveCrossReview,
          explicitCrossReview: resolvedPreset.crossReview === true,
          ...(onProgress ? { onProgress } : {}),
        });
        const extraBlocks: McpContentBlock[] = [];
        // Strip bulky base64 from JSON payload while keeping MCP image blocks
        const sanitizedJob = result.job ? detachJobInlineImages(result.job, extraBlocks) : undefined;

        return okToolResult(
          {
            ok: result.ok,
            ...(result.busy ? { busy: true } : {}),
            ...(result.handedOffToAsync ? { handedOffToAsync: true } : {}),
            ...(result.note ? { note: result.note } : {}),
            ...(result.activeJobId ? { activeJobId: result.activeJobId } : {}),
            ...(sanitizedJob ? { job: sanitizedJob } : {}),
            ...(result.session && !sanitizedJob ? { session: result.session } : {}),
          },
          extraBlocks,
        );
      } catch (err) {
        return errorToolResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "gemini_poll",
    {
      title: "Poll Or Drive Async Gemini Job",
      description:
        "Wait up to 25s (default) for `jobId` or stateless `hdl_*` recoveryHandle to finish or await research plan confirmation. Use `waitMs=0` for an instant snapshot, or `action='confirm_research_plan'|'cancel'`. Avoid tight polling loops.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: true,
      },
      inputSchema: POLL_INPUT,
    },
    async ({ jobId, jobIds, action, cancel, waitMs, maxResponseChars }, extra) => {
      if (cancel === true && action !== "poll" && action !== "cancel") {
        return errorToolResult(
          `Conflicting arguments: cancel=true cannot be combined with action='${action}'.`,
        );
      }
      if (jobId !== undefined && jobIds && jobIds.length > 0) {
        return errorToolResult("Pass either jobId or jobIds, not both.");
      }
      const effectiveAction = cancel === true ? "cancel" : action;
      const notify = waitMs > 0 && effectiveAction !== "cancel" ? createProgressNotifier(extra) : undefined;
      const keepalive = notify ? setInterval(() => notify("Gemini poll still waiting"), 5_000) : undefined;
      const pollOptions = { waitMs, maxResponseChars, signal: extra.signal };
      try {
        if (jobIds && jobIds.length > 0) {
          if (effectiveAction !== "poll") {
            return errorToolResult(
              "jobIds is only supported with action='poll'; pass a single jobId for cancel or confirm_research_plan.",
            );
          }
          const snapshots = await jobManager.pollJobs(jobIds, pollOptions);
          const extraBlocks: McpContentBlock[] = [];
          const sanitizedJobs = snapshots.map((snap) => detachJobInlineImages(snap, extraBlocks, true));
          return okToolResult(
            {
              ok: sanitizedJobs.every((s) => isNonFailureJobStatus(s.status)),
              jobs: sanitizedJobs,
            },
            extraBlocks,
          );
        }
        const snapshot = effectiveAction === "poll"
          ? (await jobManager.pollJobs(jobId === undefined ? undefined : [jobId], pollOptions))[0]
          : await jobManager.pollJob(jobId, { ...pollOptions, action: effectiveAction });
        if (!snapshot) return errorToolResult("A valid jobId is required.");

        const extraBlocks: McpContentBlock[] = [];
        const sanitized = detachJobInlineImages(snapshot, extraBlocks);

        return okToolResult(
          {
            ok: isNonFailureJobStatus(snapshot.status),
            job: sanitized,
          },
          extraBlocks,
        );
      } catch (err) {
        return errorToolResult(err instanceof Error ? err.message : String(err));
      } finally {
        clearInterval(keepalive);
      }
    },
  );

  server.registerTool(
    "gemini_sessions",
    {
      title: "Manage Isolated Agent Sessions",
      description:
        "Manage local sessionKey -> conversationId mappings (list/get/bind/delete/clear). Delete/clear also removes remote MCP-owned chats by default.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: true,
      },
      inputSchema: SESSIONS_INPUT,
    },
    async ({ action, sessionKey, conversationId, authUser, deleteRemote }) => {
      try {
        if (action === "list") {
          const sessions = await sessionStore.list();
          return okToolResult({ ok: true, count: sessions.length, sessions });
        }

        if (action === "get") {
          if (!sessionKey) return errorToolResult("sessionKey is required for action='get'.");
          const session = await sessionStore.get(sessionKey);
          return okToolResult({ ok: session !== null, session });
        }

        if (action === "bind") {
          if (!sessionKey || !conversationId) {
            return errorToolResult(
              "Both sessionKey and conversationId are required for action='bind'.",
            );
          }
          const cleanId = extractCanonicalConversationId(conversationId);
          if (!cleanId) {
            return errorToolResult(
              `Invalid conversationId "${conversationId}". Expected a Gemini conversation ID or /app/<id> URL.`,
            );
          }
          const authMatch = conversationId.trim().match(/^(?:https?:\/\/[^/]+)?\/?u\/(\d+)\//i);
          const stored = authUser === undefined && !authMatch ? await sessionStore.get(sessionKey) : null;
          const boundAuth = authUser ?? authMatch?.[1] ?? stored?.authUser ??
            stored?.url.match(/\/u\/(\d+)\//)?.[1] ?? driver.config.authUser;
          const origin = new URL(driver.config.appUrl).origin;
          const url = boundAuth
            ? `${origin}/u/${boundAuth}/app/${cleanId}`
            : `${origin}/app/${cleanId}`;
          const record = await jobManager.bindUserSession({
            sessionKey,
            conversationId: cleanId,
            url,
            authUser: boundAuth,
          });
          return okToolResult({ ok: true, session: record });
        }

        if (action === "delete") {
          if (!sessionKey) return errorToolResult("sessionKey is required for action='delete'.");
          const outcome = await jobManager.deleteManagedSession(sessionKey, { deleteRemote });
          return okToolResult({ ok: true, sessionKey, ...outcome });
        }

        const outcome = await jobManager.clearManagedSessions({ deleteRemote });
        return okToolResult({ ok: true, ...outcome });
      } catch (err) {
        return errorToolResult(err instanceof Error ? err.message : String(err));
      }
    },
  );
}
