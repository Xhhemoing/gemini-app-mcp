export function isExtensionVersionAtLeast(
  raw: string | null | undefined,
  major: number,
  minor: number,
  patch: number,
): boolean {
  if (!raw) return false;
  const parts = raw.trim().split(".").map((n) => Number.parseInt(n, 10));
  if (parts.length < 2 || parts.some((n) => !Number.isFinite(n))) return false;
  const [a, b, c = 0] = parts;
  if (a !== major) return a > major;
  if (b !== minor) return b > minor;
  return c >= patch;
}

export function withAuthUserUrl(appUrl: string, authUser?: string): string {
  if (!authUser) return appUrl;
  try {
    const parsed = new URL(appUrl);
    if (parsed.hostname.toLowerCase() === "gemini.google.com") {
      return `https://gemini.google.com/u/${encodeURIComponent(authUser)}/app`;
    }
    return appUrl;
  } catch {
    return appUrl;
  }
}
