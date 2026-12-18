import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CleanupQueue } from "./core/cleanup-queue.js";
import { JobManager } from "./core/job-manager.js";
import { SessionStore } from "./core/session-store.js";
import type { GeminiDriver } from "./drivers/types.js";
import { registerAccountTools } from "./tools/accounts.js";
import { registerAskTools } from "./tools/ask.js";
import { registerChatTools } from "./tools/chat.js";
import { registerHistoryTools } from "./tools/history.js";
import { registerModelTools } from "./tools/models.js";
import { registerNotebookAndTaskTools } from "./tools/notebooks-tasks.js";
import { registerStatusTools } from "./tools/status.js";

export const SERVER_NAME = "gemini-app-mcp";
export const SERVER_VERSION = "2.12.0";

export const SERVER_INSTRUCTIONS = [
  "Gemini Web App MCP bridge (Chrome subscription; 1M+ context, Search, Python sandbox, Deep Research, Canvas, Imagen, Gems, NotebookLM, Tasks). Silent zero-tab background execution.",
  "- Models: Omit `model` on one-shot `gemini_ask` (`feature='default'`, no `sessionKey`/`conversationId`) for automatic Carbon+Neon dual-model cross-review. Pass `model='Neon'` (or `crossReview=false`) for parallel fan-out, trivial lookups, `create_image`, or multi-turn `sessionKey`. Avoid `Hydrogen`.",
  "- Async & Receipts: Heavy asks (`wait=false`, `deep_research`, or 135s sync handoff) return `jobId` + stateless `hdl_*` recoveryHandle. Do not loop short `gemini_poll` calls—use long `waitMs` or an external blocking wait. Outputs >2000 chars auto-save to disk with a `<=3KB` Prism receipt.",
  "- Hygiene & Isolation: One-shot chats auto-delete remotely (`keepInHistory=true` to persist; `includeSources=false` by default). Note: long async/Carbon/file/Deep Research/Canvas runs use non-temporary session transport (cleaned up after completion) and therefore inherit the account's Gemini Web Saved Info / Past Chats memory; pass `isolation='temporary'` on short stateless text asks to bypass personal memory. Prefer directories over `.zip`; omit `authUser` for pool failover; never pass `bringToFront=true` or upload secrets.",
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
  registerAccountTools(server, driver, jobManager);
  if (includeLegacyDom) registerChatTools(server, driver, jobManager);
  registerHistoryTools(server, driver, jobManager, sessionStore, includeLegacyDom);
  registerModelTools(server, driver, jobManager, includeLegacyDom);
  registerNotebookAndTaskTools(server, driver);

  return { server, jobManager, sessionStore };
}
