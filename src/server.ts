import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CleanupQueue } from "./core/cleanup-queue.js";
import { JobManager } from "./core/job-manager.js";
import { SessionStore } from "./core/session-store.js";
import type { GeminiDriver } from "./drivers/types.js";
import { registerAskTools } from "./tools/ask.js";
import { registerChatTools } from "./tools/chat.js";
import { registerHistoryTools } from "./tools/history.js";
import { registerModelTools } from "./tools/models.js";
import { registerNotebookAndTaskTools } from "./tools/notebooks-tasks.js";
import { registerStatusTools } from "./tools/status.js";

export const SERVER_NAME = "gemini-app-mcp";
export const SERVER_VERSION = "2.11.0";

export const SERVER_INSTRUCTIONS = [
  "Gemini Web App MCP bridge using your existing Chrome Gemini Web subscription quota (no separate API key required; 1M+ context, Google Search, cloud Python/data sandbox, Deep Research cloud-detach, Canvas, Imagen, Gems, NotebookLM grounding, Scheduled Tasks). Runs silently in the background with zero popups and zero focus steal.",
  "1. DEFAULT DUAL-MODEL CROSS-REVIEW & HIGH THINKING: Standard one-shot `gemini_ask` calls (when `model` is omitted or 'Auto', `feature='default'`, no `sessionKey`/`conversationId`) AUTOMATICALLY run Dual-Model Cross-Review in one call: Round 1 runs 'Carbon' (high thinking) and 'Neon' (high thinking) blind in parallel on the full task, then Round 2 feeds both drafts to both models for anonymous mutual critique & refinement, converging into one clean final report (all 4 temporary chats auto-deleted). Do NOT manually split tasks across models or omit cross-review for analysis/research/design/audit; simply omit `model` (and prefer `wait=false` + `saveToFile` for heavy asks; sync `wait=true` auto-hands off to async at 135s). Only pass `crossReview: false` or an explicit single `model` (e.g. 'Neon'; avoid 'Hydrogen') for trivial lookups, classifiers, `create_image`, or multi-turn `sessionKey`. Pass source directories (auto-packed to plain text) rather than `.zip` for code audits.",
  "2. ZERO-RESIDUE CLEANUP & OPT-IN SOURCES: One-shot `gemini_ask` calls auto-delete their remote Gemini Web history after completion (`keepInHistory=true` only when persistence is wanted; suspicious short async kickoff replies are preserved automatically instead of deleted). `includeSources` defaults to `false`.",
  "3. ZERO-TOKEN ASYNC WAIT & RECOVERY: `default`, `create_image`, `preset='vision_audit'`, `gemini_get_conversation`, `gemini_list_conversations`, `gemini_list_notebooks` (`notebookIds`), `gemini_list_gems` (`gemId`), `gemini_tasks`, and `gemini_status` (`ensureOpen` defaults to `false`) all run zero-tab. For `wait=false` or 135s-handed-off long jobs (`cross_*` / `deep_research`), DO NOT burn paid turns looping `gemini_poll` or short timers—run a single zero-token background wait (`node ~/.agents/scripts/gemini-cli.mjs wait <jobId...>`) via your shell tool so the OS wakes you ONCE on completion. Responses >2000 chars auto-save to disk and return a compact outline+preview. Omit `authUser` so account-pool failover works. Never pass `bringToFront=true` or upload secrets.",
].join("\n");

export function createGeminiMcpState(driver: GeminiDriver) {
  const sessionStore = new SessionStore(driver.config.sessionsPath);
  const cleanupQueue = new CleanupQueue(driver.config.cleanupQueuePath);
  const jobManager = new JobManager(driver, sessionStore, cleanupQueue);
  return { jobManager, sessionStore, cleanupQueue };
}

export function createGeminiMcpServer(
  driver: GeminiDriver,
  { jobManager, sessionStore } = createGeminiMcpState(driver),
): {
  server: McpServer;
  jobManager: JobManager;
  sessionStore: SessionStore;
} {
  const server = new McpServer(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
    },
    {
      instructions: SERVER_INSTRUCTIONS,
    },
  );

  const includeLegacyDom = driver.config.driver === "playwright" || driver.config.legacyDomTools === true;
  registerAskTools(server, driver, jobManager, sessionStore);
  registerStatusTools(server, driver, jobManager, includeLegacyDom);
  if (includeLegacyDom) registerChatTools(server, driver, jobManager);
  registerHistoryTools(server, driver, jobManager, sessionStore, includeLegacyDom);
  registerModelTools(server, driver, jobManager, includeLegacyDom);
  registerNotebookAndTaskTools(server, driver);

  return { server, jobManager, sessionStore };
}
