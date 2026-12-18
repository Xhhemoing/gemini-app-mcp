import fs from "node:fs/promises";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { isConfiguredOrigin } from "../core/primitives.js";
import { validateSafeOutputPath } from "../core/artifacts.js";
import type { JobManager } from "../core/job-manager.js";
import type { GeminiDriver } from "../drivers/types.js";
import type { UsageSnapshot } from "../types.js";
import { errorToolResult, isGatedStatus, okToolResult } from "./helpers.js";

const STATUS_INPUT = {
  ensureOpen: z.boolean().default(false).describe("Open Gemini tab if disconnected."),
  bringToFront: z.boolean().default(false).describe("Activate tab (keep false)."),
  includeUsage: z.boolean().default(false).describe("Include 5h/7d and per-slot usage."),
};

const USAGE_INPUT = {
  authUser: z.string().regex(/^\d+$/).optional().describe("Account slot."),
  forceRefresh: z.boolean().default(false).describe("Bypass cache."),
};

const WAIT_FOR_READY_INPUT = {
  timeoutMs: z
    .number()
    .int()
    .min(1_000)
    .max(300_000)
    .default(120_000)
    .describe("Max wait ms for ready."),
};

const SCREENSHOT_INPUT = {
  outputPath: z
    .string()
    .min(1)
    .optional()
    .describe("Optional new local .png path."),
  fullPage: z
    .boolean()
    .default(false)
    .describe("Full scrollable page (Playwright)."),
  includeImage: z
    .boolean()
    .default(true)
    .describe("Return PNG inline."),
  bringToFront: z
    .boolean()
    .default(false)
    .describe("Activate tab first if needed."),
};

const USAGE_SCHEMA_REMOVED_RE =
  /(?:field does not exist.*ViewerRpcs\.getUserStatus|ViewerRpcs\.getUserStatus.*(?:does not exist|unimplemented))/i;

function normalizeUsageSnapshot(
  usage: UsageSnapshot,
  extensionConnected: boolean,
): UsageSnapshot & { mode?: string; usageFallback?: boolean; note?: string } {
  const isSchemaRemoved =
    !usage.ok &&
    typeof usage.error === "string" &&
    USAGE_SCHEMA_REMOVED_RE.test(usage.error);
  if (isSchemaRemoved && extensionConnected) {
    return {
      ...usage,
      ok: true,
      mode: "passive_cooldown",
      usageFallback: true,
      note: "Upstream ViewerRpcs.getUserStatus is no longer exposed by Google; falling back to request-level passive cooldown and slot failover.",
    };
  }
  return usage;
}

export function registerStatusTools(
  server: McpServer,
  driver: GeminiDriver,
  jobManager: JobManager,
  includeLegacyDom = true,
): void {
  server.registerTool(
    "gemini_status",
    {
      title: "Gemini Status",
      description: "Inspect extension/tab connection, active jobs, and optional quota.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: STATUS_INPUT,
    },
    async ({ ensureOpen, bringToFront, includeUsage }) => {
      try {
        const session = await driver.inspectSession({ ensureOpen, bringToFront });
        const activeJobId = jobManager.getActiveJobId();
        const activeDomJobIds = jobManager.getActiveDomJobIds();
        const activeFastJobIds = jobManager.getActiveFastJobIds();
        const { activeJobs, recentJobs } = jobManager.getJobSummaries();
        const accounts =
          includeUsage && driver.getUsage
            ? await jobManager.getAccountCapabilities({ includeDiscovery: true }).catch(() => [])
            : undefined;
        const bestUsageSlot =
          accounts?.find((a) => a.signedIn && a.supportsAdvancedModels)?.authUser ??
          accounts?.find((a) => a.signedIn)?.authUser;
        const diagnostics = driver.getDiagnostics();
        const extensionConnected = Boolean(diagnostics.extensionConnected);
        let usage: ReturnType<typeof normalizeUsageSnapshot> | undefined;
        let usageByAuthUser: Record<string, ReturnType<typeof normalizeUsageSnapshot>> | undefined;
        if (includeUsage && driver.getUsage) {
          const getUsage = driver.getUsage.bind(driver);
          const readUsage = async (authUser?: string) => {
            const raw = await getUsage(authUser === undefined ? undefined : { authUser }).catch((err) => ({
              ok: false,
              windows: [],
              fetchedAt: Date.now(),
              error: err instanceof Error ? err.message : String(err),
            }));
            return normalizeUsageSnapshot(raw, extensionConnected);
          };
          const pool = driver.config.authUserPool ?? [];
          if (pool.length > 0) {
            const entries = await Promise.all(pool.map(async (slot) => [slot, await readUsage(slot)] as const));
            usageByAuthUser = Object.fromEntries(entries);
          }
          const usageSlot = bestUsageSlot ?? driver.config.authUser ?? pool[0];
          usage = (usageSlot === undefined ? undefined : usageByAuthUser?.[usageSlot]) ?? await readUsage(usageSlot);
        }
        const cleanup = await jobManager.getCleanupDiagnostics();
        return okToolResult({
          ok:
            session.status === "ready" ||
            session.status === "generating" ||
            session.status === "awaiting_research_plan" ||
            (!ensureOpen &&
              session.status === "disconnected" &&
              extensionConnected),
          ...(activeJobId ? { activeJobId } : {}),
          ...(activeDomJobIds.length > 0 ? { activeDomJobIds } : {}),
          ...(activeFastJobIds.length > 0 ? { activeFastJobIds } : {}),
          ...(activeJobs.length > 0 ? { activeJobs } : {}),
          ...(recentJobs.length > 0 ? { recentJobs } : {}),
          diagnostics,
          cleanup,
          session,
          ...(usage ? { usage } : {}),
          ...(usageByAuthUser ? { usageByAuthUser } : {}),
          ...(accounts && accounts.length > 0 ? { accounts } : {}),
        });
      } catch (err) {
        return errorToolResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "gemini_usage",
    {
      title: "Gemini Usage",
      description: "Inspect Gemini Web tier and 5h/7d usage quota zero-tab (30s cache).",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: USAGE_INPUT,
    },
    async ({ authUser, forceRefresh }) => {
      try {
        if (!driver.getUsage) {
          return okToolResult({
            ok: false,
            windows: [],
            fetchedAt: Date.now(),
            error: `Live usage query is only supported in Chrome extension mode (current driver: ${driver.connectionMode}).`,
          });
        }
        const targetAuthUser = authUser ?? (await jobManager.selectBestUsageSlot().catch(() => undefined));
        const usage = await driver.getUsage({ authUser: targetAuthUser, forceRefresh });
        const normalized = normalizeUsageSnapshot(usage, Boolean(driver.getDiagnostics().extensionConnected));
        return okToolResult({ ...(targetAuthUser ? { authUser: targetAuthUser } : {}), ...normalized });
      } catch (err) {
        return errorToolResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  if (!includeLegacyDom) return;
  server.registerTool(
    "gemini_wait_for_ready",
    {
      title: "Wait For Gemini Ready",
      description:
        "Passively polls the Gemini App page (zero clicks or keystrokes) until it reaches 'ready' state—for example after the user manually completes Google Sign-in, 2FA, or CAPTCHA, or after an active generation completes.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: WAIT_FOR_READY_INPUT,
    },
    async ({ timeoutMs }) => {
      try {
        const deadline = Date.now() + timeoutMs;
        let session = await driver.inspectSession({ ensureOpen: true, bringToFront: false });

        while (session.status !== "ready" && Date.now() < deadline) {
          if (session.status === "disconnected" && driver.connectionMode !== "extension") {
            return okToolResult({ ok: false, timedOut: false, session });
          }
          const remaining = deadline - Date.now();
          await new Promise((r) => setTimeout(r, Math.min(500, Math.max(50, remaining))));
          session = await driver.inspectSession({
            ensureOpen: session.status === "disconnected",
            bringToFront: false,
          });
        }

        return okToolResult({
          ok: session.status === "ready",
          timedOut: session.status !== "ready",
          session,
        });
      } catch (err) {
        return errorToolResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  if (driver.connectionMode === "extension") return;
  server.registerTool(
    "gemini_screenshot",
    {
      title: "Capture Gemini App Screenshot",
      description:
        "Playwright/CDP mode only: capture a PNG screenshot of the Gemini App page (intentionally disabled in Chrome extension mode to guarantee personal tab privacy; do not call in extension mode).",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      inputSchema: SCREENSHOT_INPUT,
    },
    async ({ outputPath, fullPage, includeImage, bringToFront }) => {
      try {
        let savedPath: string | undefined;
        if (outputPath) {
          savedPath = validateSafeOutputPath(outputPath, {
            outputRoot: driver.config.outputRoot,
            allowedExtensions: [".png"],
          });
        }

        const session = await driver.inspectSession({
          ensureOpen: true,
          bringToFront,
        });
        if (isGatedStatus(session) || !isConfiguredOrigin(session.url, driver.config.appUrl)) {
          return okToolResult({
            ok: false,
            session: {
              ...session,
              actionRequired:
                session.actionRequired ??
                "Refusing to capture screenshot of gated, authentication, or off-origin page.",
            },
          });
        }
        const buffer = await driver.captureScreenshot({
          fullPage,
          activateIfNeeded: bringToFront,
        });

        if (outputPath) {
          // Re-validate immediately before filesystem write to shrink TOCTOU window
          savedPath = validateSafeOutputPath(outputPath, {
            outputRoot: driver.config.outputRoot,
            allowedExtensions: [".png"],
          });
          await fs.mkdir(path.dirname(savedPath), { recursive: true });
          const finalPath = validateSafeOutputPath(outputPath, {
            outputRoot: driver.config.outputRoot,
            allowedExtensions: [".png"],
          });
          try {
            await fs.writeFile(finalPath, buffer, { flag: "wx" });
            savedPath = finalPath;
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "EEXIST") {
              return errorToolResult(
                `Refusing to overwrite existing file at "${finalPath}". Choose a new .png path.`,
              );
            }
            throw err;
          }
        }

        const extraBlocks = includeImage
          ? [
              {
                type: "image" as const,
                mimeType: "image/png",
                data: buffer.toString("base64"),
              },
            ]
          : [];

        return okToolResult(
          {
            ok: true,
            bytes: buffer.byteLength,
            ...(savedPath ? { savedPath } : {}),
            session,
          },
          extraBlocks,
        );
      } catch (err) {
        return errorToolResult(err instanceof Error ? err.message : String(err));
      }
    },
  );
}
