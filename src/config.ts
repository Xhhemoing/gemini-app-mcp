import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import type { AppConfig, BrowserChannel, DriverKind } from "./types.js";

const DEFAULT_APP_URL = "https://gemini.google.com/app";
const DEFAULT_QUIESCENCE_MS = 1_200;
const DEFAULT_EXTENSION_PORT = 17_321;

export function getAppDataDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    const base = env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(base, "gemini-app-mcp");
  }
  if (platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "gemini-app-mcp");
  }
  const base = env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
  return path.join(base, "gemini-app-mcp");
}

export function getDefaultUserDataDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  return path.join(getAppDataDir(env, platform), "user-data");
}

function parseBool(value: string | boolean | undefined, defaultValue: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (value === undefined || value === "") return defaultValue;
  const normalized = value.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes") return true;
  if (normalized === "false" || normalized === "0" || normalized === "no") return false;
  throw new Error(`Invalid boolean value: "${value}"`);
}

function parseDriver(value: string): DriverKind {
  const raw = value.trim().toLowerCase();
  if (raw === "playwright" || raw === "extension") {
    return raw;
  }
  throw new Error(`Invalid driver "${value}". Expected "playwright" or "extension".`);
}

function parseBrowserChannel(value: string | undefined): BrowserChannel {
  const raw = (value ?? "chrome").trim().toLowerCase();
  if (raw === "chrome" || raw === "msedge" || raw === "chromium") {
    return raw;
  }
  throw new Error(
    `Invalid browser channel "${value}". Expected one of: chrome, msedge, chromium.`,
  );
}

function parsePort(value: string | undefined, defaultPort: number): number {
  if (!value) return defaultPort;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
    throw new Error(`Invalid GEMINI_EXTENSION_PORT "${value}". Expected integer 1024..65535.`);
  }
  return parsed;
}

function parseQuiescenceMs(value: string | undefined): number {
  if (!value) return DEFAULT_QUIESCENCE_MS;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 100 || parsed > 15_000) {
    throw new Error(`Invalid GEMINI_QUIESCENCE_MS "${value}". Expected integer 100..15000.`);
  }
  return parsed;
}

function parseAuthUser(value: string | undefined): string | undefined {
  const clean = value?.trim();
  if (!clean) return undefined;
  if (!/^\d+$/.test(clean)) {
    throw new Error(`Invalid GEMINI_AUTH_USER "${value}". Expected a non-negative integer like "0" or "1".`);
  }
  return clean;
}

function parseAuthUserPool(value: string | string[] | undefined): string[] | undefined {
  if (Array.isArray(value)) {
    const unique: string[] = [];
    for (const item of value) {
      const part = String(item ?? "").trim();
      if (!part) continue;
      if (!/^\d+$/.test(part)) {
        throw new Error(
          `Invalid GEMINI_AUTH_USER_POOL "${value.join(",")}". Expected comma-separated non-negative integers like "0,1".`,
        );
      }
      if (!unique.includes(part)) unique.push(part);
    }
    return unique.length > 0 ? unique : undefined;
  }
  const clean = value?.trim();
  if (!clean) return undefined;
  const parts = clean
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return undefined;
  const unique: string[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) {
      throw new Error(
        `Invalid GEMINI_AUTH_USER_POOL "${value}". Expected comma-separated non-negative integers like "0,1".`,
      );
    }
    if (!unique.includes(part)) unique.push(part);
  }
  return unique.length > 0 ? unique : undefined;
}

function readBridgeDefaults(bridgeConfigPath: string): {
  port?: number;
  authUser?: string;
  authUserPool?: string[];
} {
  let stored;
  try {
    stored = JSON.parse(fs.readFileSync(bridgeConfigPath, "utf8"));
  } catch {
    return {};
  }
  const defaults: ReturnType<typeof readBridgeDefaults> = {};
  if (typeof stored?.port === "number" && Number.isInteger(stored.port) && stored.port >= 1024 && stored.port <= 65535) {
    defaults.port = stored.port;
  }
  try {
    defaults.authUser = parseAuthUser(stored?.authUser);
  } catch {
    // Ignore an invalid stored slot.
  }
  try {
    defaults.authUserPool = parseAuthUserPool(stored?.authUserPool);
  } catch {
    // Ignore an invalid stored pool.
  }
  return defaults;
}

export function validateAppUrl(rawUrl: string, allowLocalUrl: boolean): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid GEMINI_APP_URL: "${rawUrl}" is not a valid URL.`);
  }

  const isGeminiHost =
    parsed.protocol === "https:" && parsed.hostname.toLowerCase() === "gemini.google.com";
  const isLocalHost =
    allowLocalUrl &&
    (parsed.protocol === "http:" || parsed.protocol === "https:") &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost");

  if (!isGeminiHost && !isLocalHost) {
    throw new Error(
      `Unsupported GEMINI_APP_URL "${rawUrl}". Must target https://gemini.google.com/*` +
        (allowLocalUrl ? " (or localhost/127.0.0.1 when GEMINI_ALLOW_LOCAL_URL=true)." : "."),
    );
  }

  return parsed.toString();
}

export function validateCdpUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid GEMINI_CDP_URL: "${rawUrl}" is not a valid URL.`);
  }
  const allowedProtocols = new Set(["http:", "https:", "ws:", "wss:"]);
  if (!allowedProtocols.has(parsed.protocol)) {
    throw new Error(
      `Invalid GEMINI_CDP_URL "${rawUrl}". Protocol must be http:, https:, ws:, or wss:.`,
    );
  }
  return parsed.toString().replace(/\/$/, "");
}

export function sanitizeUrlForLogs(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return "<invalid-url>";
  }
}

export function canonicalizePath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const tailSegments: string[] = [];
  let cursor = resolved;

  while (true) {
    try {
      const real = fs.realpathSync.native
        ? fs.realpathSync.native(cursor)
        : fs.realpathSync(cursor);
      return tailSegments.length > 0 ? path.join(real, ...tailSegments.reverse()) : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return resolved;
      }
      tailSegments.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function normalizeForComparison(p: string, platform: NodeJS.Platform): string {
  const pathLib = platform === "win32" ? path.win32 : path.posix;
  const canonical =
    platform === process.platform
      ? canonicalizePath(p).replace(/[\\/]+$/, "")
      : pathLib.resolve(p).replace(/[\\/]+$/, "");
  return platform === "win32" ? canonical.toLowerCase() : canonical;
}

export function validateUserDataDir(
  rawDir: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const pathLib = platform === "win32" ? path.win32 : path.posix;
  const resolved = pathLib.resolve(rawDir);
  const candidate = normalizeForComparison(resolved, platform);

  const forbiddenRoots: string[] = [];
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || pathLib.join(os.homedir(), "AppData", "Local");
    forbiddenRoots.push(
      pathLib.join(localAppData, "Google", "Chrome", "User Data"),
      pathLib.join(localAppData, "Microsoft", "Edge", "User Data"),
      pathLib.join(localAppData, "Chromium", "User Data"),
    );
  } else if (platform === "darwin") {
    forbiddenRoots.push(
      pathLib.join(os.homedir(), "Library", "Application Support", "Google", "Chrome"),
      pathLib.join(os.homedir(), "Library", "Application Support", "Microsoft Edge"),
    );
  } else {
    forbiddenRoots.push(
      pathLib.join(os.homedir(), ".config", "google-chrome"),
      pathLib.join(os.homedir(), ".config", "chromium"),
      pathLib.join(os.homedir(), ".config", "microsoft-edge"),
    );
  }

  for (const root of forbiddenRoots) {
    const normRoot = normalizeForComparison(root, platform);
    if (candidate === normRoot || candidate.startsWith(normRoot + pathLib.sep)) {
      throw new Error(
        `Refusing to use default browser profile directory "${resolved}" as GEMINI_USER_DATA_DIR. ` +
          `Use a dedicated profile directory, the extension, or GEMINI_CDP_URL.`,
      );
    }
  }

  return resolved;
}

export function loadConfig(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): AppConfig {
  const { values } = parseArgs({
    args: argv,
    strict: false,
    options: {
      driver: { type: "string" },
      "app-url": { type: "string" },
      "auth-user": { type: "string" },
      "auth-user-pool": { type: "string" },
      "user-data-dir": { type: "string" },
      "cdp-url": { type: "string" },
      "browser-channel": { type: "string" },
      headless: { type: "boolean" },
      "allow-local-url": { type: "boolean" },
      "extension-port": { type: "string" },
      "extension-token": { type: "string" },
      "extension-id": { type: "string" },
      "output-root": { type: "string" },
      debug: { type: "boolean" },
    },
  });

  const allowLocalUrl = parseBool(
    typeof values["allow-local-url"] === "boolean"
      ? values["allow-local-url"]
      : env.GEMINI_ALLOW_LOCAL_URL,
    false,
  );

  const authUser = parseAuthUser(
    typeof values["auth-user"] === "string" && values["auth-user"].length > 0
      ? values["auth-user"]
      : env.GEMINI_AUTH_USER,
  );

  const authUserPool = parseAuthUserPool(
    typeof values["auth-user-pool"] === "string" && values["auth-user-pool"].length > 0
      ? values["auth-user-pool"]
      : env.GEMINI_AUTH_USER_POOL,
  );

  const rawAppUrlExplicit =
    typeof values["app-url"] === "string" && values["app-url"].length > 0
      ? values["app-url"]
      : env.GEMINI_APP_URL || undefined;

  const rawCdpUrl =
    typeof values["cdp-url"] === "string" && values["cdp-url"].length > 0
      ? values["cdp-url"]
      : env.GEMINI_CDP_URL?.trim() || undefined;
  const driver = parseDriver(
    typeof values.driver === "string" && values.driver.length > 0
      ? values.driver
      : env.GEMINI_DRIVER ?? (rawCdpUrl ? "playwright" : "extension"),
  );

  const appDataDir = getAppDataDir(env, platform);
  const rawUserDataDir =
    typeof values["user-data-dir"] === "string" && values["user-data-dir"].length > 0
      ? values["user-data-dir"]
      : env.GEMINI_USER_DATA_DIR || getDefaultUserDataDir(env, platform);

  const rawChannel =
    typeof values["browser-channel"] === "string" && values["browser-channel"].length > 0
      ? values["browser-channel"]
      : env.GEMINI_BROWSER_CHANNEL;

  const headless = parseBool(
    typeof values.headless === "boolean" ? values.headless : env.GEMINI_HEADLESS,
    false,
  );

  const debug = parseBool(
    typeof values.debug === "boolean" ? values.debug : env.GEMINI_DEBUG,
    false,
  );

  const extensionToken =
    typeof values["extension-token"] === "string" && values["extension-token"].trim().length > 0
      ? values["extension-token"].trim()
      : env.GEMINI_EXTENSION_TOKEN?.trim() || undefined;

  const extensionId =
    typeof values["extension-id"] === "string" && values["extension-id"].trim().length > 0
      ? values["extension-id"].trim()
      : env.GEMINI_EXTENSION_ID?.trim() || undefined;

  const extensionAllowedTestOrigin = env.GEMINI_EXTENSION_TEST_ORIGIN?.trim() || undefined;

  const bridgeConfigPath = env.GEMINI_BRIDGE_CONFIG_PATH?.trim()
    ? path.resolve(env.GEMINI_BRIDGE_CONFIG_PATH.trim())
    : path.join(appDataDir, "bridge.json");

  const bridgeDefaults = readBridgeDefaults(bridgeConfigPath);
  const extensionPort = parsePort(
    typeof values["extension-port"] === "string" && values["extension-port"].length > 0
      ? values["extension-port"]
      : env.GEMINI_EXTENSION_PORT,
    bridgeDefaults.port ?? DEFAULT_EXTENSION_PORT,
  );
  const resolvedAuthUserPool = authUserPool ?? bridgeDefaults.authUserPool;
  const resolvedAuthUser =
    authUser ??
    bridgeDefaults.authUser ??
    (resolvedAuthUserPool && resolvedAuthUserPool.length === 1 ? resolvedAuthUserPool[0] : undefined);
  const defaultUrlWithAuth = resolvedAuthUser
    ? `https://gemini.google.com/u/${resolvedAuthUser}/app`
    : DEFAULT_APP_URL;
  const rawAppUrl = rawAppUrlExplicit || defaultUrlWithAuth;

  const sessionsPath = env.GEMINI_SESSIONS_PATH?.trim()
    ? path.resolve(env.GEMINI_SESSIONS_PATH.trim())
    : path.join(appDataDir, "sessions.json");

  const cleanupQueuePath = env.GEMINI_CLEANUP_QUEUE_PATH?.trim()
    ? path.resolve(env.GEMINI_CLEANUP_QUEUE_PATH.trim())
    : path.join(path.dirname(sessionsPath), "cleanup-queue.json");
  const rawSessionTtlMs = env.GEMINI_SESSION_TTL_MS?.trim();
  const sessionTtlMs = rawSessionTtlMs ? Number(rawSessionTtlMs) : 86_400_000;
  if (!Number.isSafeInteger(sessionTtlMs) || sessionTtlMs < 0) {
    throw new Error("Invalid GEMINI_SESSION_TTL_MS. Expected a non-negative integer.");
  }

  const rawOutputRoot =
    typeof values["output-root"] === "string" && values["output-root"].trim().length > 0
      ? values["output-root"].trim()
      : env.GEMINI_OUTPUT_ROOT?.trim() || undefined;
  const outputRoot = rawOutputRoot ? path.resolve(rawOutputRoot) : undefined;

  const appUrl = validateAppUrl(rawAppUrl, allowLocalUrl);
  const cdpUrl = rawCdpUrl ? validateCdpUrl(rawCdpUrl) : undefined;
  const userDataDir =
    driver === "extension" || cdpUrl
      ? path.resolve(rawUserDataDir)
      : validateUserDataDir(rawUserDataDir, env, platform);
  const browserChannel = parseBrowserChannel(rawChannel);
  const quiescenceMs = parseQuiescenceMs(env.GEMINI_QUIESCENCE_MS);

  return {
    driver,
    legacyDomTools: parseBool(env.GEMINI_LEGACY_DOM_TOOLS, false),
    appUrl,
    authUser: resolvedAuthUser,
    ...(resolvedAuthUserPool ? { authUserPool: resolvedAuthUserPool } : {}),
    userDataDir,
    cdpUrl,
    browserChannel,
    headless,
    allowLocalUrl,
    quiescenceMs,
    debug,
    extensionPort,
    extensionToken,
    extensionId,
    extensionAllowedTestOrigin,
    bridgeConfigPath,
    sessionsPath,
    cleanupQueuePath,
    sessionTtlMs,
    outputRoot,
  };
}
