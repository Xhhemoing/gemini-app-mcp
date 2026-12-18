import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { JobManager } from "../core/job-manager.js";
import type { GeminiDriver } from "../drivers/types.js";
import { errorToolResult, okToolResult } from "./helpers.js";

const ACCOUNTS_INPUT = {
  action: z
    .enum(["list", "discover", "set_pool", "set_primary", "set_default", "enable", "disable", "reset_cooldown"])
    .default("list"),
  authUser: z.string().regex(/^\d*$/).optional(),
  authUserPool: z.array(z.string().regex(/^\d+$/)).max(10).optional(),
  forceRefresh: z.boolean().default(false),
  persist: z.boolean().default(true),
};

export function registerAccountTools(
  server: McpServer,
  driver: GeminiDriver,
  jobManager: JobManager,
): void {
  server.registerTool(
    "gemini_accounts",
    {
      title: "Accounts",
      description: "Manage multi-account slots (list/discover/set_pool/set_primary/set_default/enable/disable/reset_cooldown).",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: ACCOUNTS_INPUT,
    },
    async ({ action, authUser, authUserPool, forceRefresh, persist }) => {
      try {
        if (action === "list" || action === "discover") {
          const includeDiscovery = action === "discover";
          const refresh = action === "discover" ? true : forceRefresh;
          const accounts = driver.getUsage
            ? await jobManager.getAccountCapabilities({ forceRefresh: refresh, includeDiscovery })
            : [];
          const recommendedSlot =
            accounts.find((a) => a.signedIn && a.supportsAdvancedModels && !a.disabled && !a.quotaExhausted)
              ?.authUser ??
            accounts.find((a) => a.signedIn && !a.disabled)?.authUser ??
            null;
          return okToolResult({
            ok: true,
            action,
            config: jobManager.getAccountPoolConfig(),
            recommendedSlot,
            accounts,
          });
        }

        if (action === "set_pool") {
          if (!Array.isArray(authUserPool)) {
            return errorToolResult("set_pool requires authUserPool (array of slot strings, e.g. ['0', '1']).");
          }
          const updated = await jobManager.setAccountPool(authUserPool, { persist });
          const accounts = driver.getUsage
            ? await jobManager.getAccountCapabilities({ forceRefresh: false, includeDiscovery: false })
            : [];
          return okToolResult({
            ok: true,
            action,
            config: {
              authUser: updated.authUser,
              authUserPool: updated.authUserPool,
              disabledSlots: updated.disabledSlots,
            },
            persisted: updated.persisted,
            accounts,
          });
        }

        if (action === "set_primary") {
          const target = authUser && authUser.trim().length > 0 ? authUser.trim() : null;
          const updated = await jobManager.setPrimaryAccount(target, { persist });
          return okToolResult({
            ok: true,
            action,
            config: {
              authUser: updated.authUser,
              authUserPool: updated.authUserPool,
              primarySlot: updated.primarySlot,
              routingMode: updated.routingMode,
              disabledSlots: updated.disabledSlots,
            },
            persisted: updated.persisted,
          });
        }

        if (action === "set_default") {
          const target = authUser && authUser.trim().length > 0 ? authUser.trim() : null;
          const updated = await jobManager.setDefaultAccount(target, { persist });
          return okToolResult({
            ok: true,
            action,
            config: {
              authUser: updated.authUser,
              authUserPool: updated.authUserPool,
              primarySlot: updated.primarySlot,
              routingMode: updated.routingMode,
              disabledSlots: updated.disabledSlots,
            },
            persisted: updated.persisted,
          });
        }

        if (action === "enable" || action === "disable") {
          if (!authUser || !/^\d+$/.test(authUser.trim())) {
            return errorToolResult(`${action} requires a numeric authUser slot (e.g. '0' or '1').`);
          }
          const result = jobManager.setAccountEnabled(authUser, action === "enable");
          return okToolResult({
            ok: true,
            action,
            ...result,
            config: jobManager.getAccountPoolConfig(),
          });
        }

        if (action === "reset_cooldown") {
          const target = authUser && authUser.trim().length > 0 ? authUser.trim() : undefined;
          const result = jobManager.resetAccountCooldown(target);
          return okToolResult({
            ok: true,
            action,
            ...result,
            config: jobManager.getAccountPoolConfig(),
          });
        }

        return errorToolResult(`Unsupported action: ${String(action)}`);
      } catch (err) {
        return errorToolResult(err instanceof Error ? err.message : String(err));
      }
    },
  );
}
