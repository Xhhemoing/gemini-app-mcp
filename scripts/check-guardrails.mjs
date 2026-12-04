import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const errors = [];

function check(condition, message) {
  if (!condition) errors.push(message);
}

// 1. Extension manifest & minimal-permission guardrails
const manifestPath = path.join(rootDir, "extension", "manifest.json");
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
check(manifest.manifest_version === 3, "extension/manifest.json must use manifest_version 3");
check(/^\d+\.\d+\.\d+$/.test(String(manifest.version || "")), `Invalid manifest version: ${manifest.version}`);

const forbiddenPerms = new Set(["<all_urls>", "cookies", "debugger", "activeTab", "webRequest"]);
for (const perm of [...(manifest.permissions || []), ...(manifest.host_permissions || [])]) {
  check(!forbiddenPerms.has(perm), `Forbidden over-broad permission in manifest.json: ${perm}`);
}

const referencedExtFiles = [
  manifest.background?.service_worker,
  manifest.action?.default_popup,
  ...(manifest.content_scripts || []).flatMap((cs) => cs.js || []),
].filter(Boolean);
for (const rel of referencedExtFiles) {
  const full = path.join(rootDir, "extension", rel);
  check(fs.existsSync(full), `Missing file referenced by manifest.json: extension/${rel}`);
}

// 2. Zero-popup / zero-focus-stealing guardrails in extension & scripts
const extJsFiles = ["extension/background.js", "extension/content.js", "extension/page-awake.js", "scripts/dev-reload.mjs"];
for (const rel of extJsFiles) {
  const src = fs.readFileSync(path.join(rootDir, rel), "utf8");
  const lines = src.split(/\r?\n/);
  lines.forEach((line, idx) => {
    const trimmed = line.trim();
    if (trimmed.startsWith("//") || trimmed.startsWith("*")) return;
    check(
      !/chrome\.windows\.create\b/.test(line),
      `${rel}:${idx + 1} forbids chrome.windows.create (zero-popup rule)`,
    );
    check(
      !/focused\s*:\s*true/.test(line),
      `${rel}:${idx + 1} forbids focused: true (zero-focus-stealing rule)`,
    );
    if (/active\s*:\s*true/.test(line)) {
      const allowed = rel === "extension/background.js" && (/if\s*\(\s*bringToFront\s*\)/.test(lines[idx - 1] || "") || /popup_jump_tab/.test(lines.slice(Math.max(0, idx - 3), idx + 1).join("\n")));
      check(allowed, `${rel}:${idx + 1} forbids unconditional active: true (must be gated behind user bringToFront)`);
    }
  });
}

// 3. Package script targets exist & three-way version consistency (package.json, manifest.json, src/server.ts)
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
check(
  pkg.version === manifest.version,
  `Version mismatch: package.json (${pkg.version}) !== extension/manifest.json (${manifest.version})`,
);
const serverSrc = fs.readFileSync(path.join(rootDir, "src", "server.ts"), "utf8");
const serverVerMatch = serverSrc.match(/export const SERVER_VERSION = "([^"]+)"/);
check(
  Boolean(serverVerMatch && serverVerMatch[1] === manifest.version),
  `Version mismatch: src/server.ts (${serverVerMatch?.[1] ?? "missing"}) !== extension/manifest.json (${manifest.version})`,
);
for (const [name, cmd] of Object.entries(pkg.scripts || {})) {
  const matches = String(cmd).matchAll(/node\s+(scripts\/[^\s]+)/g);
  for (const m of matches) {
    check(fs.existsSync(path.join(rootDir, m[1])), `package.json script "${name}" references missing file ${m[1]}`);
  }
}

// 4. Open-source hygiene: forbid hardcoded local user home paths in docs/scripts/src
const personalPathRe = /C:\\Users\\[A-Za-z0-9._-]+|C:\/Users\/[A-Za-z0-9._-]+/i;
for (const rel of ["README.md", "README.zh-CN.md", "scripts/start-daemon-silent.vbs", "scripts/setup.mjs"]) {
  const full = path.join(rootDir, rel);
  if (!fs.existsSync(full)) continue;
  const content = fs.readFileSync(full, "utf8");
  const clean = content.replace(/C:[\\/]Users[\\/]<(?:you|user)>/gi, "");
  check(!personalPathRe.test(clean), `${rel} contains a hardcoded local user home path`);
}

if (errors.length > 0) {
  console.error("Guardrail check FAILED:");
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}

console.log(
  JSON.stringify({
    ok: true,
    manifestVersion: manifest.version,
    checkedFiles: extJsFiles.length + referencedExtFiles.length,
    errors: 0,
  }),
);
