import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadOrCreateBridgeToken } from "../dist/extension/bridge.js";
import { getAppDataDir } from "../dist/config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const port = Number.parseInt(process.env.GEMINI_EXTENSION_PORT || "17321", 10);
const authUser = (process.env.GEMINI_AUTH_USER || "").trim();

async function main() {
  const appDataDir = getAppDataDir(process.env, process.platform);
  const bridgePath = path.join(appDataDir, "bridge.json");
  const { token, configPath, created } = await loadOrCreateBridgeToken(bridgePath, undefined, port);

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
            env: {
              GEMINI_DRIVER: "extension",
            },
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
