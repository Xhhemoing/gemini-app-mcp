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
  "1. MODEL ROUTING & HIGH THINKING: Default model is 'Carbon' with high thinking enabled (420s default timeout, partial text preserved on timeout; avoid 'Hydrogen'). Use 'Neon' (also high thinking by default) when fast/multimodal exploration is needed, or fire parallel 'Carbon' + 'Neon' `gemini_ask` calls for dual-perspective research/design/review (lock-free zero-tab concurrency). Append '-medium' or '-low' only when intentionally lowering thinking effort. For `Carbon`, large files, or long audits, prefer `wait=false` + `saveToFile` (when `saveToFile` is set, inline output defaults to a 2500-char preview while the full report is saved to disk; sync `wait=true` auto-hands off to async at 135s). Pass source directories (auto-packed to plain text) rather than `.zip` for code audits to avoid cloud async subagent preamble truncation.",
  "2. ZERO-RESIDUE CLEANUP & OPT-IN SOURCES: One-shot `gemini_ask` calls auto-delete their remote Gemini Web history after completion (`keepInHistory=true` only when persistence is wanted; suspicious short async kickoff replies are preserved automatically instead of deleted). `includeSources` defaults to `false`.",
  "3. ZERO-TAB CAPABILITIES & RECOVERY: `default`, `create_image`, `gemini_get_conversation`, `gemini_list_notebooks` (`notebookIds`), `gemini_list_gems` (`gemId`), `gemini_tasks`, and `gemini_status` (`ensureOpen` defaults to `false`) all run zero-tab. On reconnect/timeout, inspect `gemini_status.activeJobs` / `recentJobs` before retrying. During polling, respect `recommendedPollSec` (`thinking`: 15s, `streaming`: 5s, `cloud_researching`: 60s) and use `waitMs=0` when polling multiple jobs concurrently. Never pass `bringToFront=true` or upload secrets.",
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
  registerHistoryTools(server, driver, jobManager, includeLegacyDom);
  registerModelTools(server, driver, jobManager, includeLegacyDom);
  registerNotebookAndTaskTools(server, driver);

  return { server, jobManager, sessionStore };
}
