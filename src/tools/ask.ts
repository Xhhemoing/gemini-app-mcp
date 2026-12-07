import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { extractCanonicalConversationId } from "../core/cleanup-queue.js";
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
    .describe("Optional legacy override. By default, sessionKey, conversationId, keepInHistory, Deep Research, and Canvas use session mode. Other asks use temporary mode when supported."),
  sessionKey: z
    .string()
    .min(1)
    .max(80)
    .optional()
    .describe("Reuse an isolated multi-turn session by name. Automatically selects session mode."),
  conversationId: z
    .string()
    .min(1)
    .optional()
    .describe("Continue an existing conversation by ID or URL. Automatically selects session mode."),
  newChat: z
    .boolean()
    .default(false)
    .describe("Force a fresh session chat when sessionKey is omitted."),
  keepInHistory: z
    .boolean()
    .default(false)
    .describe(
      "Keep this one-shot conversation in Gemini Web history after completion. Automatically selects session mode.",
    ),
  model: z
    .string()
    .min(1)
    .optional()
    .describe("Model tier: defaults to 'Carbon' with high thinking (420s default timeout; avoid 'Hydrogen'). Use 'Neon' for fast/multimodal tasks (also high thinking by default), or fire parallel 'Carbon' + 'Neon' asks for dual-perspective research. Append '-medium' or '-low' only to lower thinking effort."),
  gemId: z
    .string()
    .min(1)
    .optional()
    .describe("Optional Gem ID from gemini_list_gems to mount a persistent custom/system Gem persona (zero-tab)."),
  notebookIds: z
    .array(z.string().min(1))
    .max(5)
    .optional()
    .describe("Optional NotebookLM notebook IDs from gemini_list_notebooks to mount as zero-tab grounded knowledge sources."),
  files: z
    .array(z.string().min(1))
    .max(10)
    .optional()
    .describe(
      "Local file or directory paths (PDF/media/CSV/Excel/JSON/code/.zip). Directories auto-pack to plain text safely (preferred over .zip for code audits to avoid async subagent truncation). Small text/code files (<=64KB) auto-inline cleanly on fast_rpc.",
    ),
  authUser: z
    .string()
    .regex(/^\d+$/)
    .optional()
    .describe("Google multi-account slot index (e.g. '1')."),
  wait: z
    .boolean()
    .default(true)
    .describe("Wait synchronously (auto-hands off to async jobId at 135s to avoid 180s MCP host timeouts); false returns jobId immediately for gemini_poll."),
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
    .describe("Include grounding/Deep Research source links in response and saved report (default false)."),
  saveToFile: z
    .string()
    .min(1)
    .optional()
    .describe("Save full untruncated Markdown report to local .md/.txt path."),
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
    .describe("Max inline Markdown chars (default 12000, or 2500 preview when saveToFile is set; full untruncated report is always written to saveToFile)."),
  timeoutMs: z
    .number()
    .int()
    .min(5_000)
    .max(900_000)
    .optional()
    .describe("Exact timeout in ms (default 420s Carbon; 180s Neon; 600s deep_research)."),
};

const POLL_INPUT = {
  jobId: z
    .string()
    .min(1)
    .optional()
    .describe("Job ID from gemini_ask."),
  jobIds: z
    .array(z.string().min(1))
    .min(1)
    .max(10)
    .optional()
    .describe("Optional batch of jobIds to poll concurrently in one call (waits up to waitMs for the first to finish and returns all snapshots)."),
  action: z
    .enum(["poll", "confirm_research_plan", "cancel"])
    .default("poll")
    .describe("poll, confirm_research_plan, or cancel."),
  cancel: z
    .boolean()
    .optional()
    .describe("Compatibility alias for action='cancel' (prefer action='cancel')."),
  waitMs: z
    .number()
    .int()
    .min(0)
    .max(120_000)
    .default(0)
    .describe("Bounded wait ms (0 = immediate snapshot; prefer 0 when polling multiple jobs concurrently)."),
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
    .describe("Action on local sessionKey mappings."),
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
    .describe("Conversation ID (for action='bind')."),
  deleteRemote: z
    .boolean()
    .default(true)
    .describe(
      "Also delete the remote Gemini Web conversation(s) for MCP-owned sessions on action='delete'|'clear' (user-bound chats are never deleted remotely).",
    ),
};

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
        "Unlimited-quota, zero-API-cost Gemini Web (1M+ context, autonomous multi-step Google Search & Deep Research sub-agent planning, cloud Python/data sandbox). Consolidate related questions & packed files/directories into one comprehensive call (or reuse one sessionKey) instead of spamming fragmented chats. One-shot calls auto-clean remote history; includeSources defaults to false.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: true,
      },
      inputSchema: ASK_INPUT,
    },
    async (args, extra) => {
      try {
        const progressToken = extra?._meta?.progressToken;
        let progressStep = 0;
        const onProgress =
          progressToken !== undefined && typeof extra?.sendNotification === "function"
            ? (p: { stage: string; textChars?: number; thoughtChars?: number; elapsedMs?: number }) => {
                progressStep += 1;
                const detail =
                  p.stage === "streaming"
                    ? `streaming (${p.textChars ?? 0} chars)`
                    : p.stage === "thinking"
                      ? `thinking (${p.thoughtChars ?? 0} chars)`
                      : p.stage;
                void extra
                  .sendNotification({
                    method: "notifications/progress",
                    params: {
                      progressToken,
                      progress: progressStep,
                      message: `Gemini ${detail}`,
                    },
                  })
                  .catch(() => {});
              }
            : undefined;
        const result = await jobManager.submitAsk({ ...args, ...(onProgress ? { onProgress } : {}) });
        const extraBlocks: McpContentBlock[] = [];
        if (result.job?.response?.inlineImages) {
          for (const img of result.job.response.inlineImages) {
            extraBlocks.push({
              type: "image",
              mimeType: img.mimeType,
              data: img.base64,
            });
          }
        }

        // Strip bulky base64 from JSON payload while keeping MCP image blocks
        const sanitizedJob = result.job
          ? {
              ...result.job,
              ...(result.job.response
                ? {
                    response: {
                      ...result.job.response,
                      inlineImages: undefined,
                    },
                  }
                : {}),
            }
          : undefined;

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
        "Inspect progress of an active/async Gemini task (e.g. Deep Research or wait=false ask), optionally confirm a proposed Deep Research plan, wait up to waitMs for completion, or cancel cleanly.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: true,
      },
      inputSchema: POLL_INPUT,
    },
    async ({ jobId, jobIds, action, cancel, waitMs, maxResponseChars }) => {
      try {
        const effectiveAction = cancel === true ? "cancel" : action;
        if (jobIds && jobIds.length > 0) {
          if (effectiveAction !== "poll") {
            return errorToolResult(
              "jobIds is only supported with action='poll'; pass a single jobId for cancel or confirm_research_plan.",
            );
          }
          const snapshots = await jobManager.pollJobs(jobIds, { waitMs, maxResponseChars });
          const sanitizedJobs = snapshots.map((snap) => ({
            ...snap,
            ...(snap.response ? { response: { ...snap.response, inlineImages: undefined } } : {}),
          }));
          return okToolResult({
            ok: sanitizedJobs.every(
              (s) =>
                s.status === "completed" ||
                s.status === "running" ||
                s.status === "awaiting_research_plan",
            ),
            jobs: sanitizedJobs,
          });
        }
        const snapshot = await jobManager.pollJob(jobId, {
          action: effectiveAction,
          waitMs,
          maxResponseChars,
        });

        const extraBlocks: McpContentBlock[] = [];
        if (snapshot.response?.inlineImages) {
          for (const img of snapshot.response.inlineImages) {
            extraBlocks.push({
              type: "image",
              mimeType: img.mimeType,
              data: img.base64,
            });
          }
        }

        const sanitized = {
          ...snapshot,
          ...(snapshot.response
            ? {
                response: {
                  ...snapshot.response,
                  inlineImages: undefined,
                },
              }
            : {}),
        };

        return okToolResult(
          {
            ok:
              snapshot.status === "completed" ||
              snapshot.status === "running" ||
              snapshot.status === "awaiting_research_plan",
            job: sanitized,
          },
          extraBlocks,
        );
      } catch (err) {
        return errorToolResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "gemini_sessions",
    {
      title: "Manage Isolated Agent Sessions",
      description:
        "List, inspect, bind, delete, or clear local MCP-owned sessionKey -> conversationId mappings. Deleting or clearing MCP-owned sessions also deletes their remote Gemini Web conversations by default (user-bound chats are never deleted remotely).",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: true,
      },
      inputSchema: SESSIONS_INPUT,
    },
    async ({ action, sessionKey, conversationId, deleteRemote }) => {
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
          const authMatch = conversationId.trim().match(/(?:^https?:\/\/[^/]+)?\/?u\/(\d+)\//i);
          const boundAuth = authMatch?.[1] ?? driver.config.authUser;
          const origin = new URL(driver.config.appUrl).origin;
          const url =
            boundAuth && boundAuth !== "0"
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
