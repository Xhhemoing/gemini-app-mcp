import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

interface StoredBridgeConfig {
  port: number;
  token: string;
  authUser: string;
  authUserPool: string[] | string;
  primarySlot?: string;
  createdAt: string;
  note: string;
}

async function readBridgeConfig(configPath: string): Promise<Partial<StoredBridgeConfig> | null> {
  try {
    const config = JSON.parse(await fs.readFile(configPath, "utf8"));
    return config && typeof config === "object" && !Array.isArray(config) ? config : {};
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    if (err instanceof SyntaxError) return {};
    throw err;
  }
}

export async function loadOrCreateBridgeConfig(
  configPath: string,
  opts: { port?: number; authUser?: string; authUserPool?: string[] } = {},
): Promise<{ config: StoredBridgeConfig; configPath: string; created: boolean }> {
  for (;;) {
    const existing = await readBridgeConfig(configPath);
    const token = typeof existing?.token === "string" ? existing.token.trim() : "";
    const created = token.length < 32;
    const savedPort = existing?.port;
    const config: StoredBridgeConfig = {
      ...existing,
      port: opts.port ?? (savedPort !== undefined && Number.isInteger(savedPort) &&
        savedPort >= 1024 && savedPort <= 65535 ? savedPort : 17_321),
      token: created ? crypto.randomBytes(32).toString("hex") : token,
      authUser: opts.authUser ?? existing?.authUser ?? "",
      authUserPool: opts.authUserPool ?? existing?.authUserPool ?? [],
      createdAt: existing?.createdAt ?? new Date().toISOString(),
      note: existing?.note ?? "Import this file in the Gemini App MCP Bridge Chrome extension popup.",
    };
    const payload = JSON.stringify(config, null, 2);
    if (JSON.stringify(existing, null, 2) === payload) return { config, configPath, created };

    await fs.mkdir(path.dirname(configPath), { recursive: true, mode: 0o700 });
    const tmpPath = `${configPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    try {
      await fs.writeFile(tmpPath, payload + "\n", { encoding: "utf8", mode: 0o600 });
      if (existing === null) {
        try {
          await fs.link(tmpPath, configPath);
          return { config, configPath, created };
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === "EEXIST") continue;
          if (code !== "EPERM" && code !== "EXDEV" && code !== "ENOTSUP") throw err;
        }
      }
      await fs.rename(tmpPath, configPath);
      return { config, configPath, created };
    } finally {
      await fs.unlink(tmpPath).catch(() => {});
    }
  }
}

export async function loadOrCreateBridgeToken(
  bridgeConfigPath: string,
  explicitToken?: string,
  port?: number,
): Promise<{ token: string; configPath: string; created: boolean }> {
  if (explicitToken?.trim()) {
    return { token: explicitToken.trim(), configPath: bridgeConfigPath, created: false };
  }
  const { config, configPath, created } = await loadOrCreateBridgeConfig(bridgeConfigPath, { port });
  return { token: config.token, configPath, created };
}

const bridgeConfigWriteTails = new Map<string, Promise<unknown>>();

export async function updateBridgeAccountConfig(
  configPath: string,
  opts: { authUser?: string | null; authUserPool?: string[] | null; primarySlot?: string | null },
): Promise<{ config: StoredBridgeConfig; configPath: string }> {
  const resolved = path.resolve(configPath);
  const prev = bridgeConfigWriteTails.get(resolved) ?? Promise.resolve();
  const run = prev
    .catch(() => {})
    .then(async () => {
      const existing = await readBridgeConfig(configPath);
      const token = typeof existing?.token === "string" ? existing.token.trim() : "";
      if (token.length < 32) {
        throw new Error(`Refusing to update bridge account config: missing or corrupt token in "${configPath}".`);
      }
      const savedPort = existing?.port;
      const nextAuthUser =
        opts.authUser === null
          ? ""
          : opts.authUser !== undefined
            ? opts.authUser
            : typeof existing?.authUser === "string"
              ? existing.authUser
              : "";
      const nextAuthUserPool =
        opts.authUserPool === null
          ? []
          : opts.authUserPool !== undefined
            ? opts.authUserPool
            : existing?.authUserPool ?? [];
      const nextPrimarySlot =
        opts.primarySlot === null
          ? ""
          : opts.primarySlot !== undefined
            ? opts.primarySlot
            : typeof existing?.primarySlot === "string"
              ? existing.primarySlot
              : "";

      const config: StoredBridgeConfig = {
        ...existing,
        port:
          savedPort !== undefined && Number.isInteger(savedPort) && savedPort >= 1024 && savedPort <= 65535
            ? savedPort
            : 17_321,
        token,
        authUser: nextAuthUser,
        authUserPool: nextAuthUserPool,
        primarySlot: nextPrimarySlot,
        createdAt: existing?.createdAt ?? new Date().toISOString(),
        note: existing?.note ?? "Import this file in the Gemini App MCP Bridge Chrome extension popup.",
      };

      const payload = JSON.stringify(config, null, 2);
      await fs.mkdir(path.dirname(configPath), { recursive: true, mode: 0o700 });
      const tmpPath = `${configPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      try {
        await fs.writeFile(tmpPath, payload + "\n", { encoding: "utf8", mode: 0o600 });
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            await fs.rename(tmpPath, configPath);
            break;
          } catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            if (attempt < 2 && (code === "EPERM" || code === "EACCES" || code === "EBUSY")) {
              await new Promise((r) => setTimeout(r, 40 * (attempt + 1)));
              continue;
            }
            throw err;
          }
        }
      } finally {
        await fs.unlink(tmpPath).catch(() => {});
      }
      return { config, configPath };
    });
  bridgeConfigWriteTails.set(resolved, run);
  try {
    return await run;
  } finally {
    if (bridgeConfigWriteTails.get(resolved) === run) {
      bridgeConfigWriteTails.delete(resolved);
    }
  }
}
