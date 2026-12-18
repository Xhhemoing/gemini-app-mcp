import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadOrCreateBridgeConfig } from "../dist/extension/bridge.js";
import { getAppDataDir } from "../dist/config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const rawPort = (process.env.GEMINI_EXTENSION_PORT || "").trim();
const port = rawPort ? Number.parseInt(rawPort, 10) : undefined;
if (port !== undefined && (!Number.isInteger(port) || port < 1024 || port > 65535)) {
  throw new Error(`Invalid GEMINI_EXTENSION_PORT "${rawPort}". Expected integer 1024..65535.`);
}
const authUser = (process.env.GEMINI_AUTH_USER || "").trim();
if (authUser && !/^\d+$/.test(authUser)) {
  throw new Error(`Invalid GEMINI_AUTH_USER "${authUser}". Expected a non-negative integer like "0" or "1".`);
}
const rawPool = (process.env.GEMINI_AUTH_USER_POOL || "").trim();
const authUserPool = rawPool
  ? Array.from(
      new Set(
        rawPool
          .split(/[,\s]+/)
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    )
  : [];
for (const slot of authUserPool) {
  if (!/^\d+$/.test(slot)) {
    throw new Error(`Invalid GEMINI_AUTH_USER_POOL "${rawPool}". Expected comma-separated integers like "0,1".`);
  }
}

async function main() {
  const appDataDir = getAppDataDir(process.env, process.platform);
  const bridgePath = process.env.GEMINI_BRIDGE_CONFIG_PATH?.trim()
    ? path.resolve(process.env.GEMINI_BRIDGE_CONFIG_PATH.trim())
    : path.join(appDataDir, "bridge.json");
  const { config, configPath, created } = await loadOrCreateBridgeConfig(bridgePath, {
    port,
    authUser: authUser || undefined,
    authUserPool: authUserPool.length > 0 ? authUserPool : undefined,
  });

  const normalizedPool = Array.isArray(config.authUserPool)
    ? config.authUserPool.map((s) => String(s).trim()).filter((s) => /^\d+$/.test(s))
    : typeof config.authUserPool === "string"
      ? config.authUserPool
          .split(/[,\s]+/)
          .map((s) => s.trim())
          .filter((s) => /^\d+$/.test(s))
      : [];
  const localConfigPath = path.join(rootDir, "extension", "local-config.json");
  const localConfig = {
    enabled: true,
    port: config.port,
    token: config.token,
    authUser: config.authUser,
    authUserPool: normalizedPool,
    primarySlot: typeof config.primarySlot === "string" ? config.primarySlot : "",
  };
  const tmpLocalPath = `${localConfigPath}.${process.pid}.tmp`;
  try {
    await fs.writeFile(tmpLocalPath, JSON.stringify(localConfig, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    await fs.rename(tmpLocalPath, localConfigPath);
  } finally {
    await fs.unlink(tmpLocalPath).catch(() => {});
  }

  const entryPath = path.join(rootDir, "dist", "index.js").replace(/\\/g, "/");
  const extensionDir = path.join(rootDir, "extension");

  console.log("=== gemini-app-mcp Setup Complete ===");
  console.log(`Bridge token (${created ? "newly generated" : "reused"}): ${configPath}`);
  console.log(`Extension auto-pair file written (gitignored): ${localConfigPath}`);
  console.log("");
  console.log("Next steps:");
  console.log(`1. Open chrome://extensions -> enable Developer Mode -> Load unpacked -> select:`);
  console.log(`   ${extensionDir}`);
  console.log("2. Add this MCP server entry to your client (Claude Code / Cursor / Codex / T3 Code):");
  console.log("");
  console.log(
    JSON.stringify(
      {
        mcpServers: {
          "gemini-app": {
            command: "node",
            args: [entryPath, "--connect"],
          },
        },
      },
      null,
      2,
    ),
  );
  if (os.platform() === "win32") {
    console.log("");
    console.log("Note: --connect automatically starts the background daemon on demand.");
  }
}

main().catch((err) => {
  console.error("Setup failed:", err instanceof Error ? err.message : String(err));
  console.error("Make sure you ran `npm run build` first.");
  process.exit(1);
});
