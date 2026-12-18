import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { GeminiDriver } from "../drivers/types.js";
import { errorToolResult, okToolResult } from "./helpers.js";

export function registerNotebookAndTaskTools(
  server: McpServer,
  driver: GeminiDriver,
): void {
  server.registerTool(
    "gemini_list_notebooks",
    {
      title: "List Notebooks",
      description: "List linked NotebookLM notebooks zero-tab for gemini_ask(notebookIds).",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
      },
      inputSchema: {
        authUser: z
          .string()
          .regex(/^\d+$/)
          .optional()
          .describe("Account slot index (optional)."),
      },
    },
    async ({ authUser }) => {
      try {
        if (typeof driver.listNotebooks !== "function") {
          return errorToolResult(
            "Zero-tab NotebookLM listing requires the Chrome extension driver (>= 2.7.0).",
          );
        }
        const res = await driver.listNotebooks({ authUser });
        return okToolResult({
          ok: true,
          transport: "fast_rpc",
          notebooks: res.notebooks,
        });
      } catch (err) {
        return errorToolResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "gemini_tasks",
    {
      title: "Scheduled Tasks",
      description: "Manage Gemini Scheduled Tasks zero-tab (list/get/create/update/pause/resume/confirm/delete).",
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        action: z
          .enum(["list", "get", "create", "update", "pause", "resume", "confirm", "delete"])
          .default("list"),
        taskId: z.string().min(1).optional(),
        prompt: z.string().min(1).optional(),
        title: z.string().min(1).max(120).optional(),
        hour: z.number().int().min(0).max(23).optional(),
        minute: z.number().int().min(0).max(59).optional(),
        every: z.number().int().min(1).max(365).optional(),
        unit: z
          .enum(["day", "week", "month", "year"])
          .optional()
          .describe("Repeat unit (default 'day')."),
        daysOfWeek: z
          .array(z.number().int().min(1).max(7))
          .max(7)
          .optional()
          .describe("Weekdays 1=Mon..7=Sun (for unit='week')."),
        repeatCount: z
          .number()
          .int()
          .min(1)
          .max(1000)
          .optional()
          .describe("Max runs before auto-completing."),
        timeZone: z
          .string()
          .min(1)
          .optional()
          .describe("IANA timezone (defaults to local)."),
        model: z
          .string()
          .min(1)
          .optional()
          .describe("Model alias ('Neon'/'Carbon') or hex ID for create."),
        languageCode: z
          .string()
          .min(2)
          .max(16)
          .optional()
          .describe("BCP-47 language code (default 'en')."),
        autoConfirm: z
          .boolean()
          .optional()
          .describe("Auto-confirm new task on create (default true)."),
        conversationId: z
          .string()
          .min(1)
          .optional()
          .describe("Attach task to an existing conversation ID."),
        authUser: z
          .string()
          .regex(/^\d+$/)
          .optional()
          .describe("Account slot index (optional)."),
      },
    },
    async (args) => {
      try {
        if (typeof driver.manageTask !== "function") {
          return errorToolResult(
            "Zero-tab Gemini Tasks management requires the Chrome extension driver (>= 2.7.0).",
          );
        }
        if (args.action === "create" && !args.prompt?.trim()) {
          return errorToolResult("gemini_tasks(action='create') requires a non-empty prompt.");
        }
        if (
          (args.action === "get" ||
            args.action === "update" ||
            args.action === "pause" ||
            args.action === "resume" ||
            args.action === "confirm" ||
            args.action === "delete") &&
          !args.taskId?.trim()
        ) {
          return errorToolResult(`gemini_tasks(action='${args.action}') requires taskId.`);
        }
        const res = await driver.manageTask(args);
        return okToolResult({
          ok: true,
          transport: "fast_rpc",
          ...res,
        });
      } catch (err) {
        return errorToolResult(err instanceof Error ? err.message : String(err));
      }
    },
  );
}
