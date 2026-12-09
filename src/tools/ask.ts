import type { McpServer, ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { extractCanonicalConversationId } from "../core/cleanup-queue.js";
import { resolveCrossReviewEnabled } from "../core/cross-review.js";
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
    .describe("Optional model override. Omit `model` (recommended default) to automatically run Dual-Model Cross-Review (Carbon High + Neon High R1 blind parallel -> R2 mutual cross-critique & synthesis) in a single call. Pass an explicit single model ('Neon' or 'Carbon') or crossReview=false ONLY for trivial 1-line lookups, image generation, or multi-turn sessionKey chats. Avoid 'Hydrogen'."),
  crossReview: z
    .boolean()
    .optional()
    .describe("Dual-Model Cross-Review (Carbon High + Neon High blind parallel R1 -> mutual cross-critique R2 -> converged output). Auto-enabled by default when feature='default', model is omitted (or 'Auto'), and no sessionKey/conversationId is set. Set false to force single-model."),
  preset: z
    .enum(["vision_audit", "security_audit", "arch_decision"])
    .optional()
    .describe(
      "Optional high-signal preset: 'vision_audit' runs fast single-pass Neon visual defect triage (30-45s, zero fluff, ideal for >=2 UI screenshots); 'security_audit' runs dual-model Carbon+Neon P0/P1 exploit/race/auth review; 'arch_decision' runs dual-model verdict + tradeoff + No-Gos synthesis.",
    ),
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
    .describe("INTERNAL/DEBUG ONLY: omit this parameter so the daemon's automatic multi-account pool failover works cleanly."),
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
    .describe("Max inline Markdown chars. When omitted and response exceeds 2000 chars, full untruncated Markdown is auto-saved to local cache (or saveToFile) and a compact outline+preview (<=2000 chars) is returned to protect paid context."),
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
    .describe("Poll several jobs together. Return all snapshots when any job finishes or awaits plan confirmation."),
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
    .default(25_000)
    .describe("Milliseconds to wait for a result or research plan (default 25000). Use 0 for an immediate snapshot."),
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
  authUser: z
    .string()
    .regex(/^\d+$/)
    .optional()
    .describe("Google multi-account slot for bind. Defaults to the URL or stored session slot."),
  deleteRemote: z
    .boolean()
    .default(true)
    .describe(
      "Also delete the remote Gemini Web conversation(s) for MCP-owned sessions on action='delete'|'clear' (user-bound chats are never deleted remotely).",
    ),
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
        "Unlimited-quota, zero-API-cost Gemini Web (1M+ context, Google Search, Deep Research, cloud Python/data sandbox). By default (when `model` is omitted on standard one-shot asks), automatically runs Dual-Model Cross-Review: Carbon (High) + Neon (High) execute the task independently in parallel (R1), then mutually cross-critique & refine each other's drafts (R2) to deliver one converged result. Pass `crossReview: false` or an explicit single `model` only for trivial lookups, image generation, or multi-turn `sessionKey`. Auto-cleans remote history; includeSources defaults to false.",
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
        const presetPromptPrefix =
          args.preset === "vision_audit"
            ? "[PRESET: VISION_AUDIT] Act as a ruthless UI/UX pixel & visual critic. Inspect every attached image and output ONLY a compact Markdown table of real defects across 5 checks (Contrast/Readability, Clipping/Overflow, Hierarchy/Clutter, 390px Mobile Ergonomics, Action Clarity) + top 3 surgical fixes. Zero praise, zero filler, <=800 words.\n\n"
            : args.preset === "security_audit"
              ? "[PRESET: SECURITY_AUDIT] Act as a red-team security & concurrency auditor. Report ONLY concrete, triggerable P0/P1 defects (correctness, race conditions, auth/permission bypass, data corruption, secret leaks, resource leaks) with exact file:line and minimal patch. Zero style nits, zero hypothetical defense bloat.\n\n"
              : args.preset === "arch_decision"
                ? "[PRESET: ARCH_DECISION] Act as a first-principles staff architect. Start with a 3-sentence executive verdict, followed by a concise Tradeoff Matrix and explicit No-Gos (what NOT to build). Zero fluff, zero boilerplate.\n\n"
                : "";
        const presetModel =
          args.preset === "vision_audit" && !args.model ? "Neon" : args.model;
        const presetCrossReview =
          args.preset === "vision_audit"
            ? (args.crossReview ?? false)
            : args.preset === "security_audit" || args.preset === "arch_decision"
              ? (args.crossReview ?? true)
              : args.crossReview;
        const effectiveCrossReview = resolveCrossReviewEnabled({
          crossReview: presetCrossReview,
          feature: args.feature,
          model: presetModel,
          sessionKey: args.sessionKey,
          conversationId: args.conversationId,
        });
        const result = await jobManager.submitAsk({
          ...args,
          prompt: presetPromptPrefix ? `${presetPromptPrefix}${args.prompt}` : args.prompt,
          model: presetModel,
          crossReview: effectiveCrossReview,
          ...(onProgress ? { onProgress } : {}),
        });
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
        "Wait up to 25 seconds by default for any polled job to finish or await research plan confirmation, with progress keepalives when requested. Use waitMs=0 for an immediate snapshot. Also confirms research plans or cancels a job.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: true,
      },
      inputSchema: POLL_INPUT,
    },
    async ({ jobId, jobIds, action, cancel, waitMs, maxResponseChars }, extra) => {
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
        const snapshot = effectiveAction === "poll"
          ? (await jobManager.pollJobs(jobId === undefined ? undefined : [jobId], pollOptions))[0]
          : await jobManager.pollJob(jobId, { ...pollOptions, action: effectiveAction });
        if (!snapshot) return errorToolResult("A valid jobId is required.");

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
        "List, inspect, bind, delete, or clear local MCP-owned sessionKey -> conversationId mappings. Deleting or clearing MCP-owned sessions also deletes their remote Gemini Web conversations by default (user-bound chats are never deleted remotely).",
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
