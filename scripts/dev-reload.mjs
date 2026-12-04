import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ExtensionBridgeServer } from "../dist/extension/bridge.js";
import { createLogger } from "../dist/logger.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const port = Number.parseInt(process.env.GEMINI_EXTENSION_PORT || "17321", 10);
const bridgeConfigPath = path.join(
  process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || "", "AppData", "Local"),
  "gemini-app-mcp",
  "bridge.json",
);

function runPwsh(script) {
  return execFileSync(
    "pwsh",
    [
      "-NoProfile",
      "-Command",
      `$ErrorActionPreference = 'Stop'; [Console]::InputEncoding = [Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new($false); ${script}`,
    ],
    { cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}

async function main() {
  const t0 = Date.now();
  const manifest = JSON.parse(
    await fs.readFile(path.join(rootDir, "extension", "manifest.json"), "utf8"),
  );
  const targetVersion = String(manifest.version || "");

  runPwsh(`
    $conns = Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue
    foreach ($c in $conns) {
      $proc = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue
      if ($proc -and $proc.ProcessName -eq 'node') {
        Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue
      }
    }
    Start-Sleep -Milliseconds 250
  `);

  const bridge = new ExtensionBridgeServer({ port, bridgeConfigPath }, createLogger("error"));
  let reloaded = false;
  try {
    await bridge.start();
    try {
      for (let i = 0; i < 40 && !bridge.isClientConnected(); i++) {
        await new Promise((r) => setTimeout(r, 150));
      }
      const beforeVersion = bridge.extensionVersion;
      const beforeGen = bridge.connectionGeneration;
      if (bridge.isClientConnected()) {
        await bridge.callRpc("reload_extension", {}, 5_000).catch(() => {});
        for (let i = 0; i < 60; i++) {
          await new Promise((r) => setTimeout(r, 150));
          const genChanged = bridge.connectionGeneration > beforeGen;
          if (
            bridge.isClientConnected() &&
            genChanged &&
            (!targetVersion || bridge.extensionVersion === targetVersion)
          ) {
            reloaded = true;
            break;
          }
        }
        await bridge.callRpc("close_managed_tab", {}, 4_000).catch(() => {});
      }
      console.log(
        JSON.stringify({
          reloaded,
          beforeVersion,
          afterVersion: bridge.extensionVersion,
          targetVersion,
          beforeGen,
          afterGen: bridge.connectionGeneration,
          elapsedMs: Date.now() - t0,
        }),
      );
    } finally {
      await bridge.stop();
    }
  } finally {
    try {
      const pidOut = runPwsh(`
        Start-ScheduledTask -TaskName "GeminiAppMcp"
        for ($i = 0; $i -lt 30; $i++) {
          $listen = Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue
          if ($listen) {
            Write-Output $listen[0].OwningProcess
            break
          }
          Start-Sleep -Milliseconds 150
        }
      `);
      console.log(JSON.stringify({ daemonPid: Number(pidOut) || null, totalMs: Date.now() - t0 }));
    } catch (restartErr) {
      console.error("Failed to restart GeminiAppMcp scheduled task:", restartErr);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
