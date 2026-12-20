import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { canonicalizePath } from "../config.js";
import type {
  ExtractedImageRaw,
  FailedImageArtifact,
  PreparedUploadFile,
  SavedImageArtifact,
} from "../types.js";

export const MAX_SINGLE_UPLOAD_BYTES = 100 * 1024 * 1024; // 100 MiB (aligned with Gemini Web via local HTTP binary transfer + resumable upload)
export const MAX_TOTAL_UPLOAD_BYTES = 200 * 1024 * 1024; // 200 MiB total combined limit
export const INLINE_BASE64_THRESHOLD_BYTES = 4 * 1024 * 1024; // <= 4 MiB stays inline base64; larger files stream via bridge HTTP blob endpoint
export const MAX_INLINE_BASE64_TOTAL_BYTES = 10 * 1024 * 1024; // 10 MiB raw (~13.3 MiB base64) stays safely under the 16 MiB WS frame cap
export const MAX_SINGLE_IMAGE_BYTES = 8 * 1024 * 1024; // 8 MiB
export const MAX_TOTAL_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MiB total

const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

const EXT_TO_MIME: Record<string, string> = {
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xls": "application/vnd.ms-excel",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".ipynb": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".ts": "text/plain",
  ".tsx": "text/plain",
  ".jsx": "text/plain",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".cjs": "text/javascript",
  ".py": "text/x-python",
  ".rs": "text/plain",
  ".go": "text/plain",
  ".java": "text/plain",
  ".cpp": "text/plain",
  ".c": "text/plain",
  ".h": "text/plain",
  ".cs": "text/plain",
  ".rb": "text/plain",
  ".php": "text/plain",
  ".swift": "text/plain",
  ".kt": "text/plain",
  ".sql": "text/plain",
  ".vue": "text/plain",
  ".svelte": "text/plain",
  ".sh": "text/plain",
  ".ps1": "text/plain",
  ".toml": "text/plain",
  ".log": "text/plain",
  ".html": "text/html",
  ".css": "text/css",
  ".xml": "application/xml",
  ".yaml": "text/yaml",
  ".yml": "text/yaml",
};

const PACK_IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".nuxt",
  "target",
  "__pycache__",
  ".venv",
  "venv",
  ".cache",
  "coverage",
  ".turbo",
  ".idea",
  ".vscode",
  ".taro",
  ".swc",
]);

const PACK_IGNORED_FILES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "Cargo.lock",
  "poetry.lock",
  "uv.lock",
  "composer.lock",
  "Gemfile.lock",
]);

const PACK_IGNORED_EXT_RE = /\.(?:min\.js|min\.css|map|snap|wasm|ico|ttf|woff|woff2|eot|pyc|pyo|exe|dll|so|dylib|sqlite|db)$/i;

const PACK_SECRET_FILE_RE =
  /^(?:\.env.*|\.npmrc|\.pypirc|\.netrc|auth\.json|bridge\.json|local-config\.json|id_rsa(?:\..*)?|id_ed25519(?:\..*)?)$|\.(?:pem|key|p12|pfx|jks|keystore)$|(?:secret|credential|cookie)/i;

const PACK_SECRET_CONTENT_RE =
  /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----|\bsk-[A-Za-z0-9_-]{20,}\b|\bghp_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{30,}\b|\bAIza[0-9A-Za-z_-]{35}\b|\bAKIA[0-9A-Z]{16}\b/;

function matchGlobLinear(pattern: string, text: string): boolean {
  const p = pattern.toLowerCase();
  const s = text.toLowerCase();
  let pi = 0;
  let si = 0;
  let starP = -1;
  let starS = -1;
  let starCrossSlash = false;
  while (si < s.length) {
    if (pi < p.length && p[pi] === "*") {
      const isDouble = p[pi + 1] === "*";
      while (pi < p.length && p[pi] === "*") pi++;
      starP = pi;
      starS = si;
      starCrossSlash = isDouble;
    } else if (pi < p.length && (p[pi] === "?" ? s[si] !== "/" : p[pi] === s[si])) {
      pi++;
      si++;
    } else if (starP !== -1 && (starCrossSlash || s[starS] !== "/")) {
      starS++;
      si = starS;
      pi = starP;
    } else {
      return false;
    }
  }
  while (pi < p.length && p[pi] === "*") pi++;
  return pi === p.length;
}

function decodeTextForSecretScan(buf: Buffer): string | null {
  // Detect UTF-16LE / UTF-16BE BOM so UTF-16 config files are still secret-scanned
  if (buf.byteLength >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString("utf16le");
  }
  if (buf.byteLength >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const raw = buf.subarray(2, buf.byteLength - ((buf.byteLength - 2) % 2));
    return Buffer.from(raw).swap16().toString("utf16le");
  }
  if (isLikelyBinaryBuffer(buf)) return null;
  return buf.toString("utf8");
}

const SECRET_SCAN_CHUNK_BYTES = 256 * 1024; // even size for UTF-16 alignment
const SECRET_SCAN_OVERLAP_CHARS = 256;

async function scanLargeFileForSecrets(abs: string, rawName: string): Promise<void> {
  const fh = await fs.open(abs, "r");
  try {
    const headBuf = Buffer.alloc(4096);
    const { bytesRead: headRead } = await fh.read(headBuf, 0, headBuf.byteLength, 0);
    const head = headBuf.subarray(0, headRead);
    if (head.byteLength === 0) return;

    let mode: "utf8" | "utf16le" | "utf16be" = "utf8";
    let pos = 0;
    if (head.byteLength >= 2 && head[0] === 0xff && head[1] === 0xfe) {
      mode = "utf16le";
      pos = 2;
    } else if (head.byteLength >= 2 && head[0] === 0xfe && head[1] === 0xff) {
      mode = "utf16be";
      pos = 2;
    } else if (isLikelyBinaryBuffer(head)) {
      return;
    }

    const chunkBuf = Buffer.alloc(SECRET_SCAN_CHUNK_BYTES);
    const utf8Decoder = mode === "utf8" ? new StringDecoder("utf8") : null;
    let carry: Buffer = Buffer.alloc(0);
    let overlap = "";

    const checkChunkText = (decoded: string) => {
      if (!decoded) return;
      const windowText = overlap + decoded;
      if (PACK_SECRET_CONTENT_RE.test(windowText)) {
        throw new Error(
          `Blocked sensitive file upload "${rawName}" (plaintext private key or API secret detected in file content).`,
        );
      }
      overlap =
        windowText.length > SECRET_SCAN_OVERLAP_CHARS
          ? windowText.slice(-SECRET_SCAN_OVERLAP_CHARS)
          : windowText;
    };

    while (true) {
      const { bytesRead } = await fh.read(chunkBuf, 0, SECRET_SCAN_CHUNK_BYTES, pos);
      if (bytesRead === 0) break;
      pos += bytesRead;
      const slice = chunkBuf.subarray(0, bytesRead);
      if (utf8Decoder) {
        checkChunkText(utf8Decoder.write(slice));
        continue;
      }
      const combined = carry.byteLength > 0 ? Buffer.concat([carry, slice]) : slice;
      const evenLen = combined.byteLength - (combined.byteLength % 2);
      if (evenLen > 0) {
        const evenSlice = combined.subarray(0, evenLen);
        const decoded =
          mode === "utf16be"
            ? Buffer.from(evenSlice).swap16().toString("utf16le")
            : evenSlice.toString("utf16le");
        checkChunkText(decoded);
      }
      carry = combined.byteLength > evenLen ? Buffer.from(combined.subarray(evenLen)) : Buffer.alloc(0);
    }

    if (utf8Decoder) {
      checkChunkText(utf8Decoder.end());
    }
  } finally {
    await fh.close();
  }
}

function loadSimpleGitignoreMatcher(
  dirAbs: string,
): Promise<((rel: string, isDir: boolean) => boolean) | null> {
  return fs
    .readFile(path.join(dirAbs, ".gitignore"), "utf8")
    .then((raw) => {
      const dirNames = new Set<string>();
      const exactPaths = new Set<string>();
      const extSuffixes: string[] = [];
      const baseGlobs: string[] = [];
      const pathGlobs: string[] = [];
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("!")) continue;
        const clean = trimmed.replace(/^\/+/, "");
        const hasWildcard = clean.includes("*") || clean.includes("?");
        if (hasWildcard && clean.length > 160) continue;
        if (clean.endsWith("/")) {
          const d = clean.slice(0, -1);
          if (d && !d.includes("*") && !d.includes("?")) dirNames.add(d);
          else if (d) (d.includes("/") ? pathGlobs : baseGlobs).push(d);
        } else if (clean.startsWith("*.")) {
          const suf = clean.slice(1).toLowerCase();
          if (suf.length > 1 && !suf.includes("*") && !suf.includes("?")) extSuffixes.push(suf);
          else baseGlobs.push(clean);
        } else if (!hasWildcard) {
          exactPaths.add(clean);
        } else {
          (clean.includes("/") ? pathGlobs : baseGlobs).push(clean);
        }
      }
      return (rel: string, isDir: boolean) => {
        const base = path.posix.basename(rel);
        if (isDir && (dirNames.has(base) || dirNames.has(rel) || exactPaths.has(rel))) return true;
        if (exactPaths.has(rel) || exactPaths.has(base)) return true;
        const lower = base.toLowerCase();
        if (extSuffixes.some((suf) => lower.endsWith(suf))) return true;
        if (baseGlobs.some((pat) => matchGlobLinear(pat, base))) return true;
        if (pathGlobs.some((pat) => matchGlobLinear(pat, rel))) return true;
        return false;
      };
    })
    .catch((err: unknown) => {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
      throw new Error(
        `Failed to read .gitignore at "${path.join(dirAbs, ".gitignore")}": ${err instanceof Error ? err.message : String(err)}`,
      );
    });
}

const MAX_PACK_DEPTH = 6;
const MAX_PACK_FILES = 200;
const MAX_PACK_SINGLE_FILE_BYTES = 512 * 1024;
const MAX_PACK_BUNDLE_BYTES = 6 * 1024 * 1024;

function isLikelyBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.byteLength, 4096);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export async function packDirectoryToTextBundle(
  dirPath: string,
  options: { maxBundleBytes?: number } = {},
): Promise<{ name: string; buffer: Buffer; includedFiles: number; skippedFiles: number }> {
  const rootAbs = path.resolve(dirPath);
  const maxBytes = options.maxBundleBytes ?? MAX_PACK_BUNDLE_BYTES;
  const rootMatcher = await loadSimpleGitignoreMatcher(rootAbs);
  const included: Array<{ rel: string; text: string }> = [];
  let totalBytes = 0;
  let skippedFiles = 0;

  type ScopedMatcher = { prefix: string; match: (rel: string, isDir: boolean) => boolean };
  const initialMatchers: ScopedMatcher[] = rootMatcher ? [{ prefix: "", match: rootMatcher }] : [];

  function matchesAnyGitignore(
    matchers: readonly ScopedMatcher[],
    rel: string,
    isDir: boolean,
  ): boolean {
    for (const m of matchers) {
      const subRel = m.prefix ? (rel.startsWith(`${m.prefix}/`) ? rel.slice(m.prefix.length + 1) : "") : rel;
      if (subRel && m.match(subRel, isDir)) return true;
    }
    return false;
  }

  async function walk(
    currentDir: string,
    depth: number,
    activeMatchers: readonly ScopedMatcher[],
  ): Promise<void> {
    if (depth > MAX_PACK_DEPTH || included.length >= MAX_PACK_FILES || totalBytes >= maxBytes) {
      return;
    }
    let matchers = activeMatchers;
    if (depth > 0) {
      const subMatcher = await loadSimpleGitignoreMatcher(currentDir);
      if (subMatcher) {
        const dirRel = path.relative(rootAbs, currentDir).replace(/\\/g, "/");
        matchers = [...activeMatchers, { prefix: dirRel, match: subMatcher }];
      }
    }
    const entries = await fs.readdir(currentDir, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (included.length >= MAX_PACK_FILES || totalBytes >= maxBytes) {
        skippedFiles++;
        continue;
      }
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isSymbolicLink()) {
        skippedFiles++;
        continue;
      }
      const rel = path.relative(rootAbs, fullPath).replace(/\\/g, "/");
      if (entry.isDirectory()) {
        if (PACK_IGNORED_DIRS.has(entry.name) || matchesAnyGitignore(matchers, rel, true)) continue;
        await walk(fullPath, depth + 1, matchers);
        continue;
      }
      if (!entry.isFile()) continue;
      if (
        PACK_SECRET_FILE_RE.test(entry.name) ||
        PACK_IGNORED_FILES.has(entry.name) ||
        PACK_IGNORED_EXT_RE.test(entry.name) ||
        matchesAnyGitignore(matchers, rel, false)
      ) {
        skippedFiles++;
        continue;
      }
      const st = await fs.lstat(fullPath).catch(() => null);
      if (!st || st.isSymbolicLink() || st.size === 0 || st.size > MAX_PACK_SINGLE_FILE_BYTES) {
        skippedFiles++;
        continue;
      }
      const buf = await fs.readFile(fullPath).catch(() => null);
      if (!buf || isLikelyBinaryBuffer(buf)) {
        skippedFiles++;
        continue;
      }
      const text = buf.toString("utf8");
      if (PACK_SECRET_CONTENT_RE.test(text)) {
        skippedFiles++;
        continue;
      }
      if (totalBytes + buf.byteLength > maxBytes) {
        skippedFiles++;
        continue;
      }
      included.push({ rel, text });
      totalBytes += buf.byteLength;
    }
  }

  await walk(rootAbs, 0, initialMatchers);
  if (included.length === 0) {
    throw new Error(
      `Directory "${rootAbs}" contains no packable non-sensitive text/code files (skipped ${skippedFiles}). Pack binary/media files into a .zip or pass explicit file paths.`,
    );
  }

  const baseName = sanitizeFileSlug(path.basename(rootAbs)) || "workspace";
  const header = [
    `# Packed Directory Bundle: ${path.basename(rootAbs)}`,
    `Included files: ${included.length} (skipped/filtered: ${skippedFiles})`,
    "",
    "## File Tree",
    ...included.map((f) => `- ${f.rel}`),
    "",
  ].join("\n");
  const body = included
    .map((f) => `===== FILE: ${f.rel} =====\n${f.text}`)
    .join("\n\n");
  const bundleBuf = Buffer.from(`${header}\n${body}\n`, "utf8");
  return {
    name: `${baseName}-bundle.txt`,
    buffer: bundleBuf,
    includedFiles: included.length,
    skippedFiles,
  };
}

function guessMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return EXT_TO_MIME[ext] || "application/octet-stream";
}

function hasWindowsAdsOrInvalidChars(targetPath: string): boolean {
  // On Windows, a colon is only valid as the drive separator at index 1 (e.g. C:\...)
  const withoutDrive =
    process.platform === "win32" && /^[a-zA-Z]:[\\/]/.test(targetPath)
      ? targetPath.slice(2)
      : targetPath;
  if (withoutDrive.includes(":") || withoutDrive.includes("\0")) {
    return true;
  }
  const segments = withoutDrive.split(/[\\/]+/).filter(Boolean);
  for (const seg of segments) {
    if (WINDOWS_RESERVED_NAME_RE.test(seg)) {
      return true;
    }
  }
  return false;
}

export function validateSafeOutputPath(
  rawPath: string,
  options: {
    outputRoot?: string;
    allowedExtensions?: readonly string[];
    isDirectory?: boolean;
  } = {},
): string {
  if (!rawPath || rawPath.trim().length === 0) {
    throw new Error("Output path must be a non-empty string.");
  }
  const resolved = path.resolve(rawPath);

  if (hasWindowsAdsOrInvalidChars(resolved)) {
    throw new Error(`Unsafe output path rejected (reserved device name or ADS): "${rawPath}"`);
  }

  const canonical = canonicalizePath(resolved);

  if (options.outputRoot) {
    const canonicalRoot = canonicalizePath(options.outputRoot);
    const normCand = process.platform === "win32" ? canonical.toLowerCase() : canonical;
    const normRoot = process.platform === "win32" ? canonicalRoot.toLowerCase() : canonicalRoot;
    if (normCand !== normRoot && !normCand.startsWith(normRoot + path.sep)) {
      throw new Error(
        `Output path "${resolved}" escapes configured GEMINI_OUTPUT_ROOT "${canonicalRoot}".`,
      );
    }
  }

  if (!options.isDirectory && options.allowedExtensions && options.allowedExtensions.length > 0) {
    const ext = path.extname(canonical).toLowerCase();
    if (!options.allowedExtensions.includes(ext)) {
      throw new Error(
        `Output path "${rawPath}" must use one of extensions: ${options.allowedExtensions.join(", ")}.`,
      );
    }
  }

  return canonical;
}

export async function prepareUploadFiles(
  filePaths: readonly string[],
): Promise<PreparedUploadFile[]> {
  const prepared: PreparedUploadFile[] = [];
  let totalBytes = 0;
  let inlineBase64Bytes = 0;

  for (const rawPath of filePaths) {
    const abs = path.resolve(rawPath);
    let stat;
    try {
      stat = await fs.lstat(abs);
    } catch {
      throw new Error(`Upload file not found: "${abs}"`);
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`Upload path cannot be a symbolic link: "${abs}"`);
    }
    if (stat.isDirectory()) {
      const packed = await packDirectoryToTextBundle(abs);
      if (packed.buffer.byteLength > MAX_SINGLE_UPLOAD_BYTES) {
        throw new Error(
          `Packed directory "${path.basename(abs)}" (${packed.buffer.byteLength} bytes) exceeds ${MAX_SINGLE_UPLOAD_BYTES} byte limit.`,
        );
      }
      totalBytes += packed.buffer.byteLength;
      if (totalBytes > MAX_TOTAL_UPLOAD_BYTES) {
        throw new Error(
          `Combined upload size (${totalBytes} bytes) exceeds ${MAX_TOTAL_UPLOAD_BYTES} byte limit.`,
        );
      }
      if (inlineBase64Bytes + packed.buffer.byteLength > MAX_INLINE_BASE64_TOTAL_BYTES) {
        throw new Error(
          `Combined inline base64 upload size (${inlineBase64Bytes + packed.buffer.byteLength} bytes) exceeds ${MAX_INLINE_BASE64_TOTAL_BYTES} byte limit.`,
        );
      }
      inlineBase64Bytes += packed.buffer.byteLength;
      prepared.push({
        name: packed.name,
        path: abs,
        mimeType: "text/plain",
        bytes: packed.buffer.byteLength,
        base64: packed.buffer.toString("base64"),
      });
      continue;
    }
    if (!stat.isFile()) {
      throw new Error(`Upload path is not a regular file or directory: "${abs}"`);
    }
    const rawName = path.basename(abs);
    if (PACK_SECRET_FILE_RE.test(rawName)) {
      throw new Error(
        `Blocked sensitive file upload "${rawName}" (credentials/keys/cookies/.env files are never uploaded).`,
      );
    }
    if (stat.size > MAX_SINGLE_UPLOAD_BYTES) {
      throw new Error(
        `Upload file "${rawName}" (${stat.size} bytes) exceeds ${MAX_SINGLE_UPLOAD_BYTES} byte limit.`,
      );
    }
    totalBytes += stat.size;
    if (totalBytes > MAX_TOTAL_UPLOAD_BYTES) {
      throw new Error(
        `Combined upload size (${totalBytes} bytes) exceeds ${MAX_TOTAL_UPLOAD_BYTES} byte limit.`,
      );
    }
    const shouldInline =
      stat.size <= INLINE_BASE64_THRESHOLD_BYTES &&
      inlineBase64Bytes + stat.size <= MAX_INLINE_BASE64_TOTAL_BYTES;
    let base64 = "";
    if (shouldInline) {
      const scanBuf = await fs.readFile(abs);
      const decodedForScan = decodeTextForSecretScan(scanBuf);
      if (decodedForScan !== null && PACK_SECRET_CONTENT_RE.test(decodedForScan)) {
        throw new Error(
          `Blocked sensitive file upload "${rawName}" (plaintext private key or API secret detected in file content).`,
        );
      }
      base64 = scanBuf.toString("base64");
      inlineBase64Bytes += stat.size;
    } else {
      await scanLargeFileForSecrets(abs, rawName);
    }
    const ext = path.extname(abs).toLowerCase();
    // Gemini Web's BardChatUi / Scotty upload validator rejects raw .md/.markdown filenames
    // after chunk upload, while accepting .md.txt (text/plain) reliably.
    const uploadAsPlainTxt = ext === ".md" || ext === ".markdown";
    const safeUploadName = uploadAsPlainTxt
      ? rawName.replace(/\.(markdown|md)$/i, "-$1.txt")
      : rawName;
    prepared.push({
      name: safeUploadName,
      path: abs,
      mimeType: uploadAsPlainTxt ? "text/plain" : guessMimeType(abs),
      bytes: stat.size,
      base64,
    });
  }

  return prepared;
}

export async function saveReportToFile(
  rawPath: string,
  content: string,
  options: { outputRoot?: string; overwrite?: boolean } = {},
): Promise<{ savedPath: string; bytes: number }> {
  const safePath = validateSafeOutputPath(rawPath, {
    outputRoot: options.outputRoot,
    allowedExtensions: [".md", ".txt", ".markdown"],
  });

  await fs.mkdir(path.dirname(safePath), { recursive: true });
  const buf = Buffer.from(content, "utf8");

  if (!options.overwrite) {
    try {
      await fs.writeFile(safePath, buf, { flag: "wx" });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        throw new Error(
          `Refusing to overwrite existing file at "${safePath}". Set overwriteSaveFile=true or choose a new path.`,
        );
      }
      throw err;
    }
  } else {
    // Atomic replace via unique sibling temp file so crashes/ENOSPC never
    // leave a half-written report destroying the previous version, and keep
    // restrictive permissions (0o600 or existing narrower mode) from creation.
    const existingStat = await fs.stat(safePath).catch(() => null);
    const targetMode = existingStat ? (existingStat.mode & 0o600) : 0o600;
    const tmpPath = path.join(
      path.dirname(safePath),
      `.${path.basename(safePath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
    );
    const handle = await fs.open(tmpPath, "wx", targetMode);
    let closed = false;
    try {
      if (process.platform !== "win32") {
        await handle.chmod(targetMode);
      }
      await handle.writeFile(buf);
      await handle.sync();
      await handle.close();
      closed = true;
      await fs.rename(tmpPath, safePath);
    } catch (err) {
      if (!closed) await handle.close().catch(() => {});
      await fs.unlink(tmpPath).catch(() => {});
      throw err;
    }
  }

  return { savedPath: safePath, bytes: buf.byteLength };
}

export function detectImageFormatFromBytes(
  buf: Buffer,
): { mimeType: string; ext: string } | null {
  if (buf.length < 12) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { mimeType: "image/png", ext: ".png" };
  }

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mimeType: "image/jpeg", ext: ".jpg" };
  }

  // WEBP: RIFF....WEBP
  if (
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { mimeType: "image/webp", ext: ".webp" };
  }

  // GIF: GIF87a or GIF89a
  const header6 = buf.subarray(0, 6).toString("ascii");
  if (header6 === "GIF87a" || header6 === "GIF89a") {
    return { mimeType: "image/gif", ext: ".gif" };
  }

  return null;
}

function sanitizeFileSlug(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32) || "gemini";
}

export async function saveGeneratedImages(
  images: readonly ExtractedImageRaw[],
  rawDir: string,
  jobId: string,
  options: { outputRoot?: string } = {},
): Promise<{ saved: SavedImageArtifact[]; failed: FailedImageArtifact[] }> {
  const safeDir = validateSafeOutputPath(rawDir, {
    outputRoot: options.outputRoot,
    isDirectory: true,
  });

  await fs.mkdir(safeDir, { recursive: true });
  const slug = sanitizeFileSlug(jobId);

  const saved: SavedImageArtifact[] = [];
  const failed: FailedImageArtifact[] = [];
  let totalBytes = 0;

  for (let i = 0; i < images.length; i++) {
    const img = images[i];
    if (!img.base64) {
      failed.push({
        url: img.url,
        reason: img.extractionError || "missing_image_bytes",
      });
      continue;
    }

    const buf = Buffer.from(img.base64, "base64");
    if (buf.byteLength > MAX_SINGLE_IMAGE_BYTES) {
      failed.push({ url: img.url, reason: "exceeds_single_image_limit" });
      continue;
    }
    if (totalBytes + buf.byteLength > MAX_TOTAL_IMAGE_BYTES) {
      failed.push({ url: img.url, reason: "exceeds_total_image_limit" });
      continue;
    }

    const detected = detectImageFormatFromBytes(buf);
    if (!detected) {
      failed.push({ url: img.url, reason: "invalid_or_unsupported_image_magic_bytes" });
      continue;
    }
    if (img.mimeType && img.mimeType.toLowerCase() !== detected.mimeType) {
      // Allow image/jpg alias for image/jpeg
      const aliasOk =
        img.mimeType.toLowerCase() === "image/jpg" && detected.mimeType === "image/jpeg";
      if (!aliasOk) {
        failed.push({
          url: img.url,
          reason: `mime_mismatch (declared ${img.mimeType}, bytes ${detected.mimeType})`,
        });
        continue;
      }
    }

    let filePath = path.join(safeDir, `${slug}-${i + 1}${detected.ext}`);
    let written = false;
    for (let suffix = 0; suffix < 100; suffix++) {
      const candidate =
        suffix === 0 ? filePath : path.join(safeDir, `${slug}-${i + 1}-${suffix}${detected.ext}`);
      try {
        await fs.writeFile(candidate, buf, { flag: "wx" });
        filePath = candidate;
        written = true;
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
          throw err;
        }
      }
    }

    if (!written) {
      failed.push({ url: img.url, reason: "could_not_allocate_unique_filename" });
      continue;
    }

    totalBytes += buf.byteLength;
    saved.push({
      path: filePath,
      mimeType: detected.mimeType,
      bytes: buf.byteLength,
      width: img.width,
      height: img.height,
      ...(img.alt ? { alt: img.alt } : {}),
    });
  }

  return { saved, failed };
}

export function truncateMarkdown(
  markdown: string,
  maxChars: number,
): { text: string; truncated: boolean; totalChars: number } {
  const totalChars = markdown.length;
  if (totalChars <= maxChars) {
    return { text: markdown, truncated: false, totalChars };
  }
  let cut = maxChars;
  if (cut > 0) {
    const code = markdown.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1; // avoid splitting UTF-16 surrogate pair
  }
  const sliced = markdown.slice(0, cut);
  let openFenceChar = "";
  let openFenceLen = 0;
  for (const line of sliced.split("\n")) {
    const fenceMatch = line.match(/^[ \t]{0,3}(`{3,}|~{3,})/);
    if (!fenceMatch) continue;
    const ch = fenceMatch[1][0];
    const len = fenceMatch[1].length;
    if (!openFenceChar) {
      openFenceChar = ch;
      openFenceLen = len;
    } else if (ch === openFenceChar && len >= openFenceLen && /^[ \t]{0,3}(?:`{3,}|~{3,})[ \t]*$/.test(line)) {
      openFenceChar = "";
      openFenceLen = 0;
    }
  }
  const fenceCloser = openFenceChar ? `\n${openFenceChar.repeat(openFenceLen)}` : "";
  return {
    text: `${sliced}${fenceCloser}\n\n...[truncated ${totalChars - cut} chars; pass saveToFile or increase maxResponseChars]`,
    truncated: true,
    totalChars,
  };
}

export function extractMarkdownH2Outline(markdown: string, maxHeadings = 12): string[] {
  const headings: string[] = [];
  let inFence = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^[ \t]{0,3}(?:`{3,}|~{3,})/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = line.match(/^(#{1,3})\s+(.+?)\s*#*$/);
    if (!m) continue;
    const clean = m[2].trim();
    if (clean) {
      headings.push(`${m[1]} ${clean}`);
      if (headings.length >= maxHeadings) break;
    }
  }
  return headings;
}

const DATA_IMAGE_URI_RE = /data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=\s]{64,})/gi;

export async function stripInlineDataImageBase64(
  markdown: string,
  outDir: string,
  jobId: string,
  options: { outputRoot?: string } = {},
): Promise<{ markdown: string; savedImages: SavedImageArtifact[] }> {
  if (!markdown || !markdown.includes("data:image/")) {
    return { markdown, savedImages: [] };
  }
  const matches = Array.from(markdown.matchAll(DATA_IMAGE_URI_RE));
  if (matches.length === 0) {
    return { markdown, savedImages: [] };
  }
  const safeDir = validateSafeOutputPath(outDir, {
    outputRoot: options.outputRoot,
    isDirectory: true,
  });
  await fs.mkdir(safeDir, { recursive: true });
  const slug = sanitizeFileSlug(jobId);
  const savedImages: SavedImageArtifact[] = [];
  let result = "";
  let cursor = 0;
  let seq = 0;

  for (const match of matches) {
    const start = match.index ?? 0;
    const full = match[0];
    result += markdown.slice(cursor, start);
    cursor = start + full.length;

    const rawB64 = match[2].replace(/\s+/g, "");
    const buf = Buffer.from(rawB64, "base64");
    const detected = buf.byteLength <= MAX_SINGLE_IMAGE_BYTES ? detectImageFormatFromBytes(buf) : null;
    if (!detected) {
      result += "[stripped-invalid-inline-data-image]";
      continue;
    }
    seq += 1;
    let filePath = path.join(safeDir, `${slug}-embedded-${seq}${detected.ext}`);
    let written = false;
    for (let suffix = 0; suffix < 50; suffix++) {
      const candidate =
        suffix === 0 ? filePath : path.join(safeDir, `${slug}-embedded-${seq}-${suffix}${detected.ext}`);
      try {
        await fs.writeFile(candidate, buf, { flag: "wx" });
        filePath = candidate;
        written = true;
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
    }
    if (written) {
      savedImages.push({
        path: filePath,
        mimeType: detected.mimeType,
        bytes: buf.byteLength,
        width: 0,
        height: 0,
      });
      result += filePath;
    } else {
      result += "[stripped-inline-data-image]";
    }
  }
  result += markdown.slice(cursor);
  return { markdown: result, savedImages };
}
