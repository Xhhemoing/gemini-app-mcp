import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { extractCanonicalConversationId } from "../core/cleanup-queue.js";
import type { JobManager } from "../core/job-manager.js";
import { finalizeExtraction, stripGeminiCites } from "../core/markdown.js";
import type { SessionStore } from "../core/session-store.js";
import type { GeminiDriver } from "../drivers/types.js";
import type { CodeBlock } from "../types.js";
import { errorToolResult, isGatedStatus, okToolResult } from "./helpers.js";

const FENCED_CODE_RE = /```([a-zA-Z0-9_+#.-]*)\n([\s\S]*?)```/g;
const FAST_CODE_MARKER_RE =
  /```([a-zA-Z0-9_+#.-]+)\?code_(?:reference|stdout)&code_event_index=\d+/g;

function extractCodeBlocksFromMd(md: string): CodeBlock[] {
  const blocks: CodeBlock[] = [];
  FENCED_CODE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FENCED_CODE_RE.exec(md)) !== null) {
    blocks.push({
      language: (m[1] || "").trim().toLowerCase(),
      code: m[2].replace(/\r\n/g, "\n").replace(/\n$/, ""),
    });
  }
  return blocks;
}

const AUTH_USER = z.string().regex(/^\d+$/).optional().describe("Google multi-account slot index.");
const GET_CONVERSATION_INPUT = {
  authUser: AUTH_USER,
  conversationId: z.string().min(1).optional().describe("Conversation ID or URL."),
  lastNTurns: z.number().int().min(1).max(100).default(10).describe("Recent turns limit."),
  includeThoughts: z.boolean().default(false).describe("Include thoughts."),
};

const LIST_CONVERSATIONS_INPUT = {
  authUser: AUTH_USER,
  limit: z.number().int().min(1).max(200).default(20).describe("Max conversations."),
  query: z.string().optional().describe("Case-insensitive title/ID filter."),
};

const OPEN_CONVERSATION_INPUT = {
  conversationId: z.string().min(1).describe("Conversation ID or URL."),
};

export function registerHistoryTools(
  server: McpServer,
  driver: GeminiDriver,
  jobManager: JobManager,
  sessionStore: SessionStore,
  includeLegacyDom: boolean,
): void {
  server.registerTool(
    "gemini_get_conversation",
    {
      title: "Get Gemini Conversation Turns",
      description: "Read recent turns from the active or specified conversation.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: GET_CONVERSATION_INPUT,
    },
    async ({ conversationId, lastNTurns, includeThoughts, authUser }) => {
      try {
        let targetSlot = authUser;
        if (conversationId) {
          const urlSlot = conversationId.trim().match(/^(?:https?:\/\/[^/]+)?\/?u\/(\d+)\//i)?.[1];
          if (urlSlot !== undefined && targetSlot !== undefined && urlSlot !== targetSlot) {
            return errorToolResult(
              `Conflicting account slot: URL targets "/u/${urlSlot}/" but authUser="${targetSlot}" was passed.`,
            );
          }
          if (targetSlot === undefined) {
            targetSlot = urlSlot;
          }
          if (targetSlot === undefined) {
            const id = extractCanonicalConversationId(conversationId);
            const slots = new Set((await sessionStore.list())
              .filter((record) => extractCanonicalConversationId(record.conversationId) === id && id !== null)
              .map((record) => record.authUser ?? record.url.match(/\/u\/(\d+)\//)?.[1])
              .filter((slot) => slot !== undefined));
            if (slots.size > 1) {
              return errorToolResult("Multiple account slots match this conversation ID. Pass authUser explicitly.");
            }
            targetSlot = slots.values().next().value;
          }
        }
        // Zero-tab fast-path via hNvQHb (ListConversationTurns): no Chrome tab, no DOM lease needed!
        if (conversationId && typeof driver.fastGetConversation === "function") {
          try {
            const fastConv = await driver.fastGetConversation({
              conversationId,
              lastNTurns,
              includeThoughts,
              authUser: targetSlot,
            });
            const turns = fastConv.turns.map((t) => {
              const md = stripGeminiCites(
                t.assistantMarkdown.replace(FAST_CODE_MARKER_RE, "```$1"),
              ).trim();
              const thoughts =
                includeThoughts && t.thoughts ? stripGeminiCites(t.thoughts).trim() : undefined;
              return {
                index: t.index,
                userText: t.userText,
                assistantMarkdown: md,
                assistantPlainText: md,
                ...(thoughts ? { thoughts } : {}),
                codeBlocks: extractCodeBlocksFromMd(md),
                ...(t.sources && t.sources.length > 0 ? { sources: t.sources } : {}),
                ...(t.canvas ? { canvas: t.canvas } : {}),
              };
            });
            return okToolResult({
              ok: true,
              transport: "fast_rpc",
              session: {
                status: fastConv.inProgress ? "generating" : "ready",
                url: fastConv.url,
                conversationId: fastConv.conversationId,
                title: fastConv.title,
                currentModel: null,
                connectionMode: driver.connectionMode,
              },
              turns,
            });
          } catch (fastErr) {
            const msg = fastErr instanceof Error ? fastErr.message : String(fastErr);
            if (msg.includes("NEEDS_LOGIN:")) {
              return okToolResult({
                ok: false,
                session: {
                  status: "needs_login",
                  url: driver.config.appUrl,
                  conversationId: null,
                  title: null,
                  currentModel: null,
                  connectionMode: driver.connectionMode,
                  actionRequired: "Google session is not signed in or expired in Chrome.",
                },
                turns: [],
              });
            }
            if (msg.includes("CONVERSATION_NOT_FOUND:")) {
              return errorToolResult(msg);
            }
            // Otherwise fall back to DOM conversation reading below
          }
        }

        const readTurns = async () => {
          if (!conversationId && targetSlot !== undefined) {
            await driver.ensureReady({ navigateIfNeeded: true, authUser: targetSlot });
          }
          if (!conversationId || targetSlot === undefined || driver.connectionMode !== "extension") {
            const preSession = await driver.inspectSession({ ensureOpen: true });
            if (isGatedStatus(preSession)) {
              return okToolResult({ ok: false, session: preSession, turns: [] });
            }
          }

          if (conversationId) {
            const opened = await driver.openConversation(conversationId, { authUser: targetSlot });
            if (opened.gateSnapshot) {
              return okToolResult({ ok: false, session: opened.gateSnapshot, turns: [] });
            }
          }

          const session = await driver.inspectSession({ ensureOpen: false });
          if (isGatedStatus(session)) {
            return okToolResult({ ok: false, session, turns: [] });
          }

          const rawTurns = await driver.extractRawConversation({
            lastNTurns,
            includeThoughts,
          });
          const turns = rawTurns.map((t) => {
            const finalized = finalizeExtraction(t.raw, includeThoughts);
            return {
              index: t.index,
              userText: t.userText,
              assistantMarkdown: finalized.markdown,
              assistantPlainText: finalized.plainText,
              ...(finalized.thoughts ? { thoughts: finalized.thoughts } : {}),
              codeBlocks: finalized.codeBlocks,
              ...(finalized.sources.length > 0 ? { sources: finalized.sources } : {}),
            };
          });

          return okToolResult({
            ok: true,
            session,
            turns,
          });
        };

        const lease = await jobManager.withExclusiveLease("get_conv", readTurns);
        if (!lease.acquired) {
          const session = await driver.inspectSession({ ensureOpen: false });
          return okToolResult({
            ok: false,
            busy: true,
            activeJobId: lease.activeJobId,
            session: {
              ...session,
              actionRequired: `Managed tab is reserved by active job "${lease.activeJobId}". Cannot read or navigate while running.`,
            },
            turns: [],
          });
        }
        return lease.value;
      } catch (err) {
        return errorToolResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  const fastOnly = driver.connectionMode === "extension" && !includeLegacyDom;
  server.registerTool(
    "gemini_list_conversations",
    {
      title: "List Recent Gemini Conversations",
      description:
        "List recent and pinned Gemini conversations. Uses zero-tab history in extension mode. For MCP-isolated sessions, use gemini_sessions.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: LIST_CONVERSATIONS_INPUT,
    },
    async ({ limit, query, authUser }) => {
      try {
        const list = async () => {
          const res = await driver.listConversations({ limit, query, authUser, fastOnly });
          if (res.gateSnapshot) {
            return okToolResult({ ok: false, session: res.gateSnapshot, conversations: [] });
          }
          return okToolResult({
            ok: true,
            session: await driver.inspectSession({ ensureOpen: false }),
            conversations: res.conversations,
          });
        };
        if (fastOnly) return await list();
        const lease = await jobManager.withExclusiveLease("list_conversations", list);
        if (lease.acquired) return lease.value;
        return okToolResult({
          ok: false, busy: true, activeJobId: lease.activeJobId, conversations: [],
        });
      } catch (err) {
        return errorToolResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  if (!includeLegacyDom) return;
  server.registerTool(
    "gemini_open_conversation",
    {
      title: "Open Gemini Conversation",
      description:
        "Navigate to an existing Gemini App conversation by conversationId or full /app/<id> URL.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: OPEN_CONVERSATION_INPUT,
    },
    async ({ conversationId }) => {
      try {
        const lease = await jobManager.withExclusiveLease("open_conv", async () => {
          const opened = await driver.openConversation(conversationId);
          if (opened.gateSnapshot) {
            return okToolResult({ ok: false, session: opened.gateSnapshot, turnCount: 0 });
          }

          const session = await driver.inspectSession({ ensureOpen: false });
          if (isGatedStatus(session)) {
            return okToolResult({ ok: false, session, turnCount: 0 });
          }

          const probe = await driver.probeStream();
          return okToolResult({
            ok:
              session.status === "ready" ||
              session.status === "generating" ||
              session.status === "awaiting_research_plan",
            session,
            turnCount: probe.responseCount,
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
            turnCount: 0,
          });
        }
        return lease.value;
      } catch (err) {
        return errorToolResult(err instanceof Error ? err.message : String(err));
      }
    },
  );
}
