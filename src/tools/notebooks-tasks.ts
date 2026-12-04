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
      title: "List NotebookLM Notebooks",
      description:
        "Zero-tab list of NotebookLM notebooks linked to your Google account (via Gemini Web NXpLKc). Pass returned IDs to gemini_ask(notebookIds=[...]) to ground answers directly on your personal/project knowledge library.",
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
          .describe("Google multi-account slot index (e.g. '1')."),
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
      title: "Manage Gemini Scheduled Tasks",
      description:
        "Zero-tab management of Gemini App Scheduled Actions / Tasks (list, get, create, update, pause, resume, confirm, delete). Cloud-side recurring or scheduled prompts that run automatically on Google's servers with zero local CPU.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        action: z
          .enum(["list", "get", "create", "update", "pause", "resume", "confirm", "delete"])
          .default("list")
          .describe("Task action to execute."),
        taskId: z
          .string()
          .min(1)
          .optional()
          .describe("Task ID (required for get, update, pause, resume, confirm, delete)."),
        prompt: z
          .string()
          .min(1)
          .optional()
          .describe("Prompt text executed on schedule (required for action='create'; optional for action='update')."),
        title: z
          .string()
          .min(1)
          .max(120)
          .optional()
          .describe("Optional short title (for action='create' or 'update')."),
        hour: z
          .number()
          .int()
          .min(0)
          .max(23)
          .optional()
          .describe("Run hour 0-23 in local/specified timeZone (default 9 on create)."),
        minute: z
          .number()
          .int()
          .min(0)
          .max(59)
          .optional()
          .describe("Run minute 0-59 (default 0 on create)."),
        every: z
          .number()
          .int()
          .min(1)
          .max(365)
          .optional()
          .describe("Repeat interval count (default 1 on create)."),
        unit: z
          .enum(["day", "week", "month", "year"])
          .optional()
          .describe("Repeat interval unit (default 'day' on create)."),
        daysOfWeek: z
          .array(z.number().int().min(1).max(7))
          .max(7)
          .optional()
          .describe("Days of week (1=Monday .. 7=Sunday) for weekly schedules (defaults to today when unit='week')."),
        repeatCount: z
          .number()
          .int()
          .min(1)
          .max(1000)
          .optional()
          .describe("Optional maximum number of runs before auto-completing."),
        timeZone: z
          .string()
          .min(1)
          .optional()
          .describe("IANA time zone (e.g. 'Asia/Shanghai', 'America/Los_Angeles'; defaults to local system timezone)."),
        model: z
          .string()
          .min(1)
          .optional()
          .describe("Optional model alias ('Neon', 'Carbon') or hex model ID to bind on action='create'."),
        languageCode: z
          .string()
          .min(2)
          .max(16)
          .optional()
          .describe("Optional BCP-47 language code (default 'en')."),
        autoConfirm: z
          .boolean()
          .optional()
          .describe("For action='create': automatically confirm the draft task so it becomes active immediately (default true)."),
        conversationId: z
          .string()
          .min(1)
          .optional()
          .describe("Optional existing conversation ID to attach the scheduled task to."),
        authUser: z
          .string()
          .regex(/^\d+$/)
          .optional()
          .describe("Google multi-account slot index (e.g. '1')."),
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
