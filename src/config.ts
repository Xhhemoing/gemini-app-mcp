import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import type { AppConfig } from "./types.js";
import { parseBool, parseDriver, parseBrowserChannel, parsePort, parseQuiescenceMs, parseAuthUser, parseAuthUserPool } from "./config-parsers.js";

const DEFAULT_APP_URL = "https://gemini.google.com/app";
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

function readBridgeDefaults(bridgeConfigPath: string): {
  port?: number;
  authUser?: string;
  authUserPool?: string[];
  primarySlot?: string;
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
    const rawSlot = typeof stored?.authUser === "number" ? String(stored.authUser) : stored?.authUser;
    defaults.authUser = parseAuthUser(rawSlot);
  } catch {
    // Ignore an invalid stored slot.
  }
  try {
    defaults.authUserPool = parseAuthUserPool(stored?.authUserPool);
  } catch {
    // Ignore an invalid stored pool.
  }
  try {
    const rawPrimary = typeof stored?.primarySlot === "number" ? String(stored.primarySlot) : stored?.primarySlot;
    defaults.primarySlot = parseAuthUser(rawPrimary);
  } catch {
    // Ignore an invalid stored primarySlot.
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
  let symlinkHops = 0;

  while (true) {
    try {
      const real = fs.realpathSync.native
        ? fs.realpathSync.native(cursor)
        : fs.realpathSync(cursor);
      return tailSegments.length > 0 ? path.join(real, ...tailSegments.reverse()) : real;
    } catch {
      // Follow dangling symlinks so a symlink pointing to a not-yet-created
      // path inside a forbidden profile directory cannot bypass validation.
      if (symlinkHops < 32) {
        try {
          if (fs.lstatSync(cursor).isSymbolicLink()) {
            const target = fs.readlinkSync(cursor);
            cursor = path.resolve(path.dirname(cursor), target);
            symlinkHops += 1;
            continue;
          }
        } catch {
          // Not a symlink or inaccessible; walk up to parent.
        }
      }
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
      pathLib.join(os.homedir(), "Library", "Application Support", "Chromium"),
      pathLib.join(os.homedir(), "Library", "Application Support", "Microsoft Edge"),
    );
  } else {
    const configBases = new Set<string>([pathLib.join(os.homedir(), ".config")]);
    if (env.XDG_CONFIG_HOME?.trim()) configBases.add(env.XDG_CONFIG_HOME.trim());
    if (env.CHROME_CONFIG_HOME?.trim()) configBases.add(env.CHROME_CONFIG_HOME.trim());
    for (const base of configBases) {
      forbiddenRoots.push(
        pathLib.join(base, "google-chrome"),
        pathLib.join(base, "chromium"),
        pathLib.join(base, "microsoft-edge"),
      );
    }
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
      "primary-slot": { type: "string" },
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

  const primarySlotArg = parseAuthUser(
    typeof values["primary-slot"] === "string" && values["primary-slot"].length > 0
      ? values["primary-slot"]
      : env.GEMINI_PRIMARY_SLOT,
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
    typeof values.driver === "string" && values.driver.trim().length > 0
      ? values.driver
      : env.GEMINI_DRIVER?.trim() || (rawCdpUrl ? "playwright" : "extension"),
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

  const rawTestOrigin = env.GEMINI_EXTENSION_TEST_ORIGIN?.trim() || undefined;
  let extensionAllowedTestOrigin: string | undefined;
  if (rawTestOrigin) {
    let parsedOrigin: URL;
    try {
      parsedOrigin = new URL(rawTestOrigin);
    } catch {
      throw new Error(`Invalid GEMINI_EXTENSION_TEST_ORIGIN "${rawTestOrigin}". Expected http(s) origin.`);
    }
    if (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:") {
      throw new Error(`Invalid GEMINI_EXTENSION_TEST_ORIGIN "${rawTestOrigin}". Expected http(s) origin.`);
    }
    extensionAllowedTestOrigin = parsedOrigin.origin;
  }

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
  const resolvedPrimarySlot = primarySlotArg ?? bridgeDefaults.primarySlot;
  const hasExplicitSlotOverride = Boolean(authUserPool || primarySlotArg);
  const resolvedAuthUser =
    authUser ??
    primarySlotArg ??
    (!hasExplicitSlotOverride ? (bridgeDefaults.primarySlot ?? bridgeDefaults.authUser) : undefined) ??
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
    ...(resolvedPrimarySlot ? { primarySlot: resolvedPrimarySlot } : {}),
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
