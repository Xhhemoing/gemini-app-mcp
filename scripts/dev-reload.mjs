import { execFileSync, spawn } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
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

function parseReloadArgs(argv) {
  let force = false;
  let waitIdle = false;
  let maxDrainSec = 300;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--force" || a === "-f") force = true;
    else if (a === "--wait-idle" || a === "--drain") {
      waitIdle = true;
      const next = argv[i + 1];
      if (next && /^\d+$/.test(next)) {
        maxDrainSec = Math.max(5, Math.min(900, Number(next)));
        i++;
      }
    }
  }
  return { force, waitIdle, maxDrainSec };
}

function readBridgeAuth() {
  try {
    if (!fsSync.existsSync(bridgeConfigPath)) return null;
    const parsed = JSON.parse(fsSync.readFileSync(bridgeConfigPath, "utf8"));
    return typeof parsed?.token === "string" && parsed.token ? { port: Number(parsed.port) || port, token: parsed.token } : null;
  } catch {
    return null;
  }
}

function isPortListening(targetPort) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: "127.0.0.1", port: targetPort });
    const done = (listening) => {
      try {
        sock.destroy();
      } catch {}
      resolve(listening);
    };
    sock.setTimeout(1_000, () => done(false));
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
  });
}

function queryDaemonActiveJobs() {
  return new Promise((resolve) => {
    const entry = path.join(rootDir, "dist", "index.js");
    if (!fsSync.existsSync(entry)) return resolve(null);
    const proc = spawn(process.execPath, [entry, "--connect"], {
      cwd: rootDir,
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
      env: { ...process.env, GEMINI_DRIVER: "extension" },
    });
    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        proc.stdin.end();
        proc.kill();
      } catch {}
      resolve(val);
    };
    const timer = setTimeout(() => finish(null), 5_000);
    const rl = readline.createInterface({ input: proc.stdout });
    rl.on("line", (line) => {
      const s = line.trim();
      if (!s.startsWith("{")) return;
      try {
        const msg = JSON.parse(s);
        if (msg.id === 1) {
          proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
          proc.stdin.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 2,
              method: "tools/call",
              params: { name: "gemini_status", arguments: { ensureOpen: false, bringToFront: false } },
            }) + "\n",
          );
        } else if (msg.id === 2) {
          const text = (msg.result?.content || []).find((c) => c.type === "text")?.text || "{}";
          finish(JSON.parse(text));
        }
      } catch {}
    });
    proc.on("error", () => finish(null));
    proc.on("exit", () => finish(null));
    proc.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "dev-reload-guard", version: "1.0.0" } },
      }) + "\n",
    );
  });
}

function waitJobsEventDriven(auth, ids, timeoutMs) {
  return new Promise((resolve) => {
    const params = new URLSearchParams({ ids: ids.slice(0, 10).join(","), timeoutMs: String(Math.max(1000, timeoutMs)) });
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: auth.port,
        path: `/v1/jobs/wait?${params.toString()}`,
        method: "GET",
        headers: { Authorization: `Bearer ${auth.token}`, Accept: "application/json" },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(true));
      },
    );
    req.setTimeout(timeoutMs + 5_000, () => {
      req.destroy();
      resolve(false);
    });
    req.on("error", () => resolve(false));
    req.end();
  });
}

async function syncLoadedChromeExtensionDir() {
  const srcDir = path.join(rootDir, "extension");
  const localAppData = process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || "", "AppData", "Local");
  const chromeUserData = path.join(localAppData, "Google", "Chrome", "User Data");
  const synced = [];
  if (!fsSync.existsSync(chromeUserData)) return synced;
  let profiles = [];
  try {
    profiles = fsSync.readdirSync(chromeUserData).filter((d) => d === "Default" || /^Profile\s+\d+$/i.test(d));
  } catch {
    return synced;
  }
  const seenTargets = new Set();
  for (const prof of profiles) {
    const profileDir = path.join(chromeUserData, prof);
    for (const prefName of ["Secure Preferences", "Preferences"]) {
      const prefPath = path.join(profileDir, prefName);
      if (!fsSync.existsSync(prefPath)) continue;
      try {
        const parsed = JSON.parse(fsSync.readFileSync(prefPath, "utf8"));
        const settings = parsed?.extensions?.settings || {};
        for (const info of Object.values(settings)) {
          const extPath = typeof info?.path === "string" ? info.path : "";
          if (!extPath) continue;
          const resolvedTarget = path.isAbsolute(extPath)
            ? path.resolve(extPath)
            : path.resolve(profileDir, extPath);
          const targetManifestPath = path.join(resolvedTarget, "manifest.json");
          if (!fsSync.existsSync(targetManifestPath)) continue;
          let manifestName = String(info?.manifest?.name || "");
          if (!manifestName) {
            try {
              manifestName = String(JSON.parse(fsSync.readFileSync(targetManifestPath, "utf8"))?.name || "");
            } catch {
              manifestName = "";
            }
          }
          const isGeminiMcp = /^Gemini App MCP Bridge$/i.test(manifestName.trim());
          if (!isGeminiMcp) continue;
          if (resolvedTarget.toLowerCase() === path.resolve(srcDir).toLowerCase()) continue;
          if (seenTargets.has(resolvedTarget.toLowerCase())) continue;
          seenTargets.add(resolvedTarget.toLowerCase());
          for (const entry of fsSync.readdirSync(srcDir, { withFileTypes: true })) {
            const srcEntry = path.join(srcDir, entry.name);
            const dstEntry = path.join(resolvedTarget, entry.name);
            if (entry.name === "local-config.json" && fsSync.existsSync(dstEntry)) continue;
            fsSync.cpSync(srcEntry, dstEntry, { recursive: true, force: true });
          }
          synced.push(resolvedTarget);
        }
      } catch {
        // ignore unreadable browser profile preferences
      }
    }
  }
  return synced;
}

async function main() {
  const opts = parseReloadArgs(process.argv.slice(2));
  const t0 = Date.now();
  const syncedChromeExtensionDirs = await syncLoadedChromeExtensionDir();
  if (syncedChromeExtensionDirs.length > 0) {
    console.log(JSON.stringify({ syncedChromeExtensionDirs }));
  }
  const manifest = JSON.parse(
    await fs.readFile(path.join(rootDir, "extension", "manifest.json"), "utf8"),
  );
  const targetVersion = String(manifest.version || "");

  if (!opts.force) {
    const drainDeadline = Date.now() + opts.maxDrainSec * 1000;
    while (true) {
      const listening = await isPortListening(port);
      if (!listening) break;
      const st = await queryDaemonActiveJobs();
      if (!st || st.ok !== true) {
        console.error(
          JSON.stringify(
            {
              ok: false,
              statusProbeFailed: true,
              port,
              hint: "Daemon port is listening but status probe failed/timed out; failing closed to protect in-flight jobs. Pass `--force` to override.",
            },
            null,
            2,
          ),
        );
        process.exit(3);
      }
      const activeJobs = Array.isArray(st.activeJobs) ? st.activeJobs : [];
      if (activeJobs.length === 0) break;
      const activeIds = activeJobs.map((j) => j.jobId).filter(Boolean);
      if (!opts.waitIdle) {
        console.error(
          JSON.stringify(
            {
              ok: false,
              busy: true,
              activeJobCount: activeJobs.length,
              activeJobIds: activeIds,
              hint: "Refusing to kill running Gemini jobs. Re-run with `--wait-idle [sec]` for event-driven drain before reload, or `--force` to interrupt.",
            },
            null,
            2,
          ),
        );
        process.exit(3);
      }
      const remMs = drainDeadline - Date.now();
      if (remMs <= 1000) {
        console.error(
          JSON.stringify(
            {
              ok: false,
              busy: true,
              timedOutDraining: true,
              activeJobIds: activeIds,
              elapsedMs: Date.now() - t0,
            },
            null,
            2,
          ),
        );
        process.exit(3);
      }
      const auth = readBridgeAuth();
      if (auth && activeIds.length > 0) {
        await waitJobsEventDriven(auth, activeIds, Math.min(45_000, remMs));
      } else {
        await new Promise((r) => setTimeout(r, Math.min(3_000, remMs)));
      }
    }
  }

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

  const bridge = new ExtensionBridgeServer({ port, bridgeConfigPath }, createLogger(false));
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
