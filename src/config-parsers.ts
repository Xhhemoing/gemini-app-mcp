import type { BrowserChannel, DriverKind } from "./types.js";

const DEFAULT_QUIESCENCE_MS = 1_200;

export function parseBool(value: string | boolean | undefined, defaultValue: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (value === undefined || value === "") return defaultValue;
  const normalized = value.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes") return true;
  if (normalized === "false" || normalized === "0" || normalized === "no") return false;
  throw new Error(`Invalid boolean value: "${value}"`);
}

export function parseDriver(value: string): DriverKind {
  const raw = value.trim().toLowerCase();
  if (raw === "playwright" || raw === "extension") {
    return raw;
  }
  throw new Error(`Invalid driver "${value}". Expected "playwright" or "extension".`);
}

export function parseBrowserChannel(value: string | undefined): BrowserChannel {
  const raw = (value?.trim() || "chrome").toLowerCase();
  if (raw === "chrome" || raw === "msedge" || raw === "chromium") {
    return raw;
  }
  throw new Error(
    `Invalid browser channel "${value}". Expected one of: chrome, msedge, chromium.`,
  );
}

export function parsePort(value: string | undefined, defaultPort: number): number {
  const clean = value?.trim();
  if (!clean) return defaultPort;
  if (!/^\d+$/.test(clean)) {
    throw new Error(`Invalid GEMINI_EXTENSION_PORT "${value}". Expected integer 1024..65535.`);
  }
  const parsed = Number(clean);
  if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
    throw new Error(`Invalid GEMINI_EXTENSION_PORT "${value}". Expected integer 1024..65535.`);
  }
  return parsed;
}

export function parseQuiescenceMs(value: string | undefined): number {
  const clean = value?.trim();
  if (!clean) return DEFAULT_QUIESCENCE_MS;
  if (!/^\d+$/.test(clean)) {
    throw new Error(`Invalid GEMINI_QUIESCENCE_MS "${value}". Expected integer 100..15000.`);
  }
  const parsed = Number(clean);
  if (!Number.isFinite(parsed) || parsed < 100 || parsed > 15_000) {
    throw new Error(`Invalid GEMINI_QUIESCENCE_MS "${value}". Expected integer 100..15000.`);
  }
  return parsed;
}

export function parseAuthUser(value: string | undefined): string | undefined {
  const clean = value?.trim();
  if (!clean) return undefined;
  if (!/^\d+$/.test(clean)) {
    throw new Error(`Invalid GEMINI_AUTH_USER "${value}". Expected a non-negative integer like "0" or "1".`);
  }
  return clean;
}

export function parseAuthUserPool(value: string | string[] | undefined): string[] | undefined {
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
