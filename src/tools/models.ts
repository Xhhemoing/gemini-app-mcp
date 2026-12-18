import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { JobManager } from "../core/job-manager.js";
import type { GeminiDriver } from "../drivers/types.js";
import { errorToolResult, okToolResult } from "./helpers.js";

const LIST_MODELS_INPUT = {
  authUser: z.string().regex(/^\d+$/).optional().describe("Optional Google account slot."),
};

const SELECT_MODEL_INPUT = {
  model: z.string().min(1).describe("Model label/substring ('Carbon', 'Neon', 'Hydrogen', 'Auto')."),
};

const LIST_GEMS_INPUT = {
  includeHidden: z.boolean().default(false).describe("Include hidden system Gems."),
  authUser: z.string().regex(/^\d+$/).optional().describe("Optional Google account slot."),
};

function registerLegacyModelTools(
  server: McpServer,
  driver: GeminiDriver,
  jobManager: JobManager,
): void {
  server.registerTool(
    "gemini_list_models",
    {
      title: "List Gemini Models",
      description: "Read available model options from Gemini App.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: LIST_MODELS_INPUT,
    },
    async ({ authUser }) => {
      try {
        const lease = await jobManager.withExclusiveLease("list_models", async () => {
          const res = await driver.listModels(authUser ? { authUser } : undefined);
          if (res.gateSnapshot) {
            return okToolResult({
              ok: false,
              currentModel: null,
              models: [],
              session: res.gateSnapshot,
            });
          }
          return okToolResult({
            ok: true,
            currentModel: res.currentModel,
            models: res.models,
            ...(authUser ? {} : { session: await driver.inspectSession({ ensureOpen: false }) }),
          });
        });
        if (lease.acquired) return lease.value;
        return okToolResult({
          ok: false, busy: true, activeJobId: lease.activeJobId, currentModel: null, models: [],
        });
      } catch (err) {
        return errorToolResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "gemini_select_model",
    {
      title: "Select Gemini Model",
      description:
        "Switch the active model in Gemini App by case-insensitive exact match or unambiguous substring match.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: SELECT_MODEL_INPUT,
    },
    async ({ model }) => {
      try {
        const lease = await jobManager.withExclusiveLease("select_model", async () => {
          const res = await driver.selectModel(model);
          if (res.gateSnapshot) {
            return okToolResult({
              ok: false,
              previousModel: null,
              selectedModel: null,
              session: res.gateSnapshot,
            });
          }
          const session = await driver.inspectSession({ ensureOpen: false });
          return okToolResult({
            ok: session.status === "ready",
            previousModel: res.previousModel,
            selectedModel: res.selectedModel,
            session,
          });
        });

        if (!lease.acquired) {
          const session = await driver.inspectSession({ ensureOpen: false });
          return okToolResult({
            ok: false,
            busy: true,
            activeJobId: lease.activeJobId,
            previousModel: null,
            selectedModel: null,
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
}

export function registerModelTools(
  server: McpServer,
  driver: GeminiDriver,
  jobManager: JobManager,
  includeLegacyDom: boolean,
): void {
  if (includeLegacyDom) registerLegacyModelTools(server, driver, jobManager);
  server.registerTool(
    "gemini_list_gems",
    {
      title: "List Gemini Gems",
      description:
        "List available system and custom Gemini Gems (IDs, names, descriptions) zero-tab so you can mount a persona via gemini_ask(gemId=...).",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: LIST_GEMS_INPUT,
    },
    async ({ includeHidden, authUser }) => {
      try {
        if (!driver.listGems) {
          return okToolResult({
            ok: false,
            gems: [],
            error: "gemini_list_gems requires the Chrome extension driver.",
          });
        }
        const res = await driver.listGems({ includeHidden, authUser });
        return okToolResult({ ok: true, count: res.gems.length, gems: res.gems });
      } catch (err) {
        return errorToolResult(err instanceof Error ? err.message : String(err));
      }
    },
  );
}
