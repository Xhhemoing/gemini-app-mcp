import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { JobManager } from "../core/job-manager.js";
import type { GeminiDriver } from "../drivers/types.js";
import { errorToolResult, isGatedStatus, okToolResult } from "./helpers.js";

const NEW_CHAT_INPUT = {
  model: z.string().min(1).optional().describe("Model label/substring."),
  temporary: z.boolean().default(false).describe("Use Temporary Chat."),
};

const SEND_MESSAGE_INPUT = {
  prompt: z.string().min(1).describe("Message to send."),
  files: z.array(z.string().min(1)).max(10).optional().describe("Local file/directory paths."),
  conversationId: z.string().min(1).optional().describe("Conversation ID or URL."),
  newChat: z.boolean().default(false).describe("Start a fresh chat first."),
  keepInHistory: z
    .boolean()
    .default(true)
    .describe("Keep conversation in Gemini Web history (default true for legacy stateful send_message)."),
  model: z.string().min(1).optional().describe("Model label/substring."),
  waitForCompletion: z.boolean().default(true).describe("Wait for completion."),
  includeThoughts: z.boolean().default(false).describe("Include thoughts."),
  timeoutMs: z.number().int().min(5_000).max(600_000).default(180_000).describe("Timeout ms."),
};

const STOP_GENERATION_INPUT = {
  jobId: z.string().min(1).optional().describe("Job ID to stop."),
};

export function registerChatTools(
  server: McpServer,
  driver: GeminiDriver,
  jobManager: JobManager,
): void {
  server.registerTool(
    "gemini_new_chat",
    {
      title: "Start New Gemini Chat",
      description: "Start a fresh Gemini chat (prefer gemini_ask).",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: true,
      },
      inputSchema: NEW_CHAT_INPUT,
    },
    async ({ model, temporary }) => {
      try {
        const lease = await jobManager.withExclusiveLease("new_chat", async () => {
          let started = await driver.startNewChat({ temporary: temporary && !model });
          if (started.gateSnapshot) {
            return okToolResult({ ok: false, session: started.gateSnapshot });
          }

          let selectedModel: string | undefined;
          if (model) {
            const switched = await driver.selectModel(model);
            if (switched.gateSnapshot) {
              return okToolResult({ ok: false, session: switched.gateSnapshot });
            }
            selectedModel = switched.selectedModel;
            if (temporary) {
              started = await driver.startNewChat({ temporary: true });
              if (started.gateSnapshot) {
                return okToolResult({ ok: false, session: started.gateSnapshot });
              }
            }
          }
          if (temporary && !started.temporaryActive) {
            return errorToolResult(
              "TEMP_CHAT_UNAVAILABLE: Temporary Chat mode could not be confirmed active.",
            );
          }

          const session = await driver.inspectSession({ ensureOpen: false });
          return okToolResult({
            ok: session.status === "ready",
            temporaryActive: started.temporaryActive,
            ...(selectedModel ? { selectedModel } : {}),
            session,
          });
        });

        if (!lease.acquired) {
          const session = await driver.inspectSession({ ensureOpen: false });
          return okToolResult({
            ok: false,
            busy: true,
            activeJobId: lease.activeJobId,
            session: {
              ...session,
              actionRequired: `Managed tab is reserved by active job "${lease.activeJobId}". Poll or stop it first.`,
            },
          });
        }
        return lease.value;
      } catch (err) {
        return errorToolResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "gemini_send_message",
    {
      title: "Send Message To Gemini App",
      description:
        "Legacy low-level message tool (writes to non-temporary chat unless gemini_new_chat(temporary=true) was called first). Always prefer gemini_ask instead.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: true,
      },
      inputSchema: SEND_MESSAGE_INPUT,
    },
    async ({
      prompt,
      files,
      conversationId,
      newChat,
      keepInHistory,
      model,
      waitForCompletion,
      includeThoughts,
      timeoutMs,
    }) => {
      try {
        const result = await jobManager.submitAsk({
          prompt,
          files,
          conversationId,
          newChat,
          keepInHistory,
          allowActiveTabReuse: true,
          model,
          isolation: "session",
          wait: waitForCompletion,
          includeThoughts,
          timeoutMs,
          maxResponseChars: 500_000,
        });

        if (!result.job) {
          return okToolResult({
            ok: false,
            ...(result.busy ? { busy: true } : {}),
            ...(result.activeJobId ? { activeJobId: result.activeJobId } : {}),
            session: result.session,
            turnIndex: null,
          });
        }

        const job = result.job;
        return okToolResult({
          ok: result.ok,
          jobId: job.jobId,
          status: job.status,
          ...(job.error ? { error: job.error } : {}),
          session: job.session,
          turnIndex: job.turnIndex,
          ...(job.response
            ? {
                response: {
                  markdown: job.response.markdown,
                  plainText: job.response.markdown,
                  ...(job.response.thoughts ? { thoughts: job.response.thoughts } : {}),
                  codeBlocks: job.response.codeBlocks,
                  ...(job.response.sources && job.response.sources.length > 0
                    ? { sources: job.response.sources }
                    : {}),
                  stoppedEarly: job.response.stoppedEarly,
                  timedOut: job.response.timedOut,
                  durationMs: job.durationMs,
                  ...(job.response.uiBanner ? { uiBanner: job.response.uiBanner } : {}),
                },
              }
            : {}),
        });
      } catch (err) {
        return errorToolResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "gemini_stop_generation",
    {
      title: "Stop Gemini Generation",
      description:
        "Immediately abort an in-progress Gemini response (and release any active async job lease) while returning any partial response already rendered.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: STOP_GENERATION_INPUT,
    },
    async ({ jobId }) => {
      try {
        const snapshot = await jobManager.stopJob(jobId);
        const partialMarkdown = snapshot.response?.markdown || null;
        return okToolResult({
          ok: snapshot.status === "stopped" && !isGatedStatus(snapshot.session),
          jobId: snapshot.jobId,
          status: snapshot.status,
          wasGenerating: Boolean(snapshot.response?.stoppedEarly || partialMarkdown),
          partialMarkdown,
          ...(snapshot.error ? { error: snapshot.error } : {}),
          session: snapshot.session,
        });
      } catch (err) {
        return errorToolResult(err instanceof Error ? err.message : String(err));
      }
    },
  );
}
