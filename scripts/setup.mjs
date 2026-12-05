import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadOrCreateBridgeToken } from "../dist/extension/bridge.js";
import { getAppDataDir } from "../dist/config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const rawPort = (process.env.GEMINI_EXTENSION_PORT || "17321").trim();
const port = Number.parseInt(rawPort, 10);
if (!Number.isInteger(port) || port < 1024 || port > 65535) {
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
  const bridgePath = path.join(appDataDir, "bridge.json");
  const { token, configPath, created } = await loadOrCreateBridgeToken(bridgePath, undefined, port);

  // Sync non-default port / authUser / authUserPool back to bridge.json without rotating token
  if (!created && (port !== 17321 || authUser || authUserPool.length > 0)) {
    try {
      const existing = JSON.parse(await fs.readFile(bridgePath, "utf8"));
      existing.port = port;
      if (authUser) existing.authUser = authUser;
      if (authUserPool.length > 0) existing.authUserPool = authUserPool;
      await fs.writeFile(bridgePath, JSON.stringify(existing, null, 2) + "\n", {
        encoding: "utf8",
        mode: 0o600,
      });
    } catch {
      // ignore non-fatal bridge.json sync errors
    }
  }

  const localConfigPath = path.join(rootDir, "extension", "local-config.json");
  const localConfig = {
    enabled: true,
    port,
    token,
    authUser,
  };
  await fs.writeFile(localConfigPath, JSON.stringify(localConfig, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });

  const entryPath = path.join(rootDir, "dist", "index.js").replace(/\\/g, "/");
  const extensionDir = path.join(rootDir, "extension");
  const mcpEnv = {
    GEMINI_DRIVER: "extension",
    ...(port !== 17321 ? { GEMINI_EXTENSION_PORT: String(port) } : {}),
    ...(authUser ? { GEMINI_AUTH_USER: authUser } : {}),
    ...(authUserPool.length > 0 ? { GEMINI_AUTH_USER_POOL: authUserPool.join(",") } : {}),
  };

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
            env: mcpEnv,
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
