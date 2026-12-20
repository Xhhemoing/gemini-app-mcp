import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  INLINE_BASE64_THRESHOLD_BYTES,
  MAX_INLINE_BASE64_TOTAL_BYTES,
  MAX_SINGLE_UPLOAD_BYTES,
  detectImageFormatFromBytes,
  prepareUploadFiles,
  saveGeneratedImages,
  saveReportToFile,
  truncateMarkdown,
  validateSafeOutputPath,
} from "../src/core/artifacts.js";
import { renderFullReportMarkdown } from "../src/core/markdown.js";
import { SessionStore } from "../src/core/session-store.js";

// Valid 1x1 PNG bytes
const VALID_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

describe("artifacts & session store safety", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    while (dirs.length > 0) {
      const d = dirs.pop()!;
      await fs.rm(d, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("saves reports with no-overwrite protection and enforces outputRoot and safe filenames", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-art-test-"));
    dirs.push(root);

    const report = renderFullReportMarkdown({
      markdown: "# Report\n\nFindings here.",
      canvas: { title: "Draft Spec", content: "const ok = true;", language: "ts" },
      sources: [{ title: "Example", url: "https://example.com/a", domain: "example.com" }],
    });
    expect(report).toContain("## Canvas: Draft Spec");
    expect(report).toContain("## Sources");

    const reportPath = path.join(root, "deep-research.md");
    const saved = await saveReportToFile(reportPath, report, { outputRoot: root });
    expect(saved.bytes).toBeGreaterThan(20);

    const preparedMd = await prepareUploadFiles([reportPath]);
    expect(preparedMd[0].name).toBe("deep-research-md.txt");
    expect(preparedMd[0].mimeType).toBe("text/plain");

    // Refuse overwrite by default
    await expect(saveReportToFile(reportPath, "new", { outputRoot: root })).rejects.toThrow(
      /overwrite/i,
    );

    // Reject escaping outputRoot
    const outside = path.resolve(root, "..", "escape.md");
    await expect(saveReportToFile(outside, "nope", { outputRoot: root })).rejects.toThrow(
      /escapes/i,
    );

    // Reject Windows reserved device names & ADS
    expect(() => validateSafeOutputPath(path.join(root, "CON.md"))).toThrow(/unsafe/i);
    expect(() => validateSafeOutputPath(path.join(root, "report.md:stream"))).toThrow(/unsafe/i);
  });

  it("validates image magic bytes and MIME consistency before saving", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-img-test-"));
    dirs.push(root);

    expect(detectImageFormatFromBytes(Buffer.from(VALID_PNG_BASE64, "base64"))).toEqual({
      mimeType: "image/png",
      ext: ".png",
    });
    expect(detectImageFormatFromBytes(Buffer.from("not an image at all"))).toBeNull();

    const res = await saveGeneratedImages(
      [
        {
          url: "https://example.com/ok.png",
          width: 512,
          height: 512,
          mimeType: "image/png",
          base64: VALID_PNG_BASE64,
        },
        {
          url: "https://example.com/spoof.jpg",
          width: 512,
          height: 512,
          mimeType: "image/jpeg",
          base64: VALID_PNG_BASE64, // PNG bytes claiming JPEG
        },
        {
          url: "https://example.com/corrupt.png",
          width: 512,
          height: 512,
          mimeType: "image/png",
          base64: Buffer.from("plain text fake png").toString("base64"),
        },
      ],
      path.join(root, "images"),
      "job_abc123",
      { outputRoot: root },
    );

    expect(res.saved).toHaveLength(1);
    expect(res.saved[0].path.endsWith("job_abc123-1.png")).toBe(true);
    expect(res.failed).toHaveLength(2);
    expect(res.failed[0].reason).toContain("mime_mismatch");
    expect(res.failed[1].reason).toContain("invalid_or_unsupported_image_magic_bytes");

    const diskBytes = await fs.readFile(res.saved[0].path);
    expect(diskBytes.equals(Buffer.from(VALID_PNG_BASE64, "base64"))).toBe(true);
  });

  it("truncates long responses cleanly and persists SessionStore records", async () => {
    const truncated = truncateMarkdown("a".repeat(500), 100);
    expect(truncated.truncated).toBe(true);
    expect(truncated.totalChars).toBe(500);
    expect(truncated.text).toContain("truncated 400 chars");

    const root = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-sess-test-"));
    dirs.push(root);
    const storePath = path.join(root, "sessions.json");

    const store1 = new SessionStore(storePath);
    await store1.upsert({
      sessionKey: "arch-review",
      conversationId: "conv_9001",
      url: "https://gemini.google.com/app/conv_9001",
      title: "Architecture Review",
      lastModel: "Gemini 4 Pro",
      lastFeature: "deep_research",
    });

    const store2 = new SessionStore(storePath);
    const loaded = await store2.get("arch-review");
    expect(loaded?.conversationId).toBe("conv_9001");
    expect(loaded?.lastFeature).toBe("deep_research");

    // Cross-instance merge + rpcCursor persistence
    await store2.upsert({
      sessionKey: "second-topic",
      conversationId: "conv_9002",
      url: "https://gemini.google.com/app/conv_9002",
      title: "Second",
      lastModel: "4 Neon",
      lastFeature: "default",
      rpcCursor: { rid: "r_1", rcid: "rc_1", updatedAt: new Date().toISOString() },
    });
    const reloaded = await store1.get("second-topic");
    expect(reloaded?.rpcCursor?.rid).toBe("r_1");
    expect(await store2.delete("arch-review")).toBe(true);
    expect(await store2.delete("second-topic")).toBe(true);
    expect(await store2.list()).toHaveLength(0);

    // Fence-safe markdown truncation closes open code blocks cleanly
    const fenced = "Intro\n```ts\n" + "const x = 1;\n".repeat(40) + "```";
    const cut = truncateMarkdown(fenced, 80);
    expect(cut.truncated).toBe(true);
    expect(cut.text).toContain("\n```\n\n...[truncated");
  });

  it("drops inherited account and cursor when a session key switches conversations", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-sess-test-"));
    dirs.push(root);
    const store = new SessionStore(path.join(root, "sessions.json"));
    const session = {
      sessionKey: "rotating-account",
      conversationId: "oldchat",
      url: "https://gemini.google.com/u/1/app/oldchat",
      title: null,
      lastModel: null,
      lastFeature: "default" as const,
    };
    await store.upsert({
      ...session,
      authUser: "1",
      rpcCursor: { rid: "r_1", rcid: "rc_1", updatedAt: new Date().toISOString() },
    });
    const switched = await store.upsert({
      ...session,
      conversationId: "newchat",
      url: "https://gemini.google.com/app/newchat",
    });
    expect(switched.authUser).toBeUndefined();
    expect(switched.rpcCursor).toBeUndefined();
  });

  it("preserves the account and cursor across canonical ID spellings", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-sess-test-"));
    dirs.push(root);
    const store = new SessionStore(path.join(root, "sessions.json"));
    const session = {
      sessionKey: "continuing-chat",
      conversationId: "c_samechat",
      url: "https://gemini.google.com/u/1/app/samechat",
      title: null,
      lastModel: null,
      lastFeature: "default" as const,
    };
    const rpcCursor = { rid: "r_1", rcid: "rc_1", updatedAt: new Date().toISOString() };
    await store.upsert({ ...session, authUser: "1", rpcCursor });
    const continued = await store.upsert({ ...session, conversationId: "samechat" });
    expect(continued.authUser).toBe("1");
    expect(continued.rpcCursor).toEqual(rpcCursor);
    const cleared = await store.upsert({ ...session, rpcCursor: null });
    expect(cleared.rpcCursor).toBeUndefined();
  });

  it("auto-packs directory paths into a safe text bundle while filtering secrets and noise dirs", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-pack-test-"));
    dirs.push(root);

    await fs.mkdir(path.join(root, "src"), { recursive: true });
    await fs.mkdir(path.join(root, "node_modules", "pkg"), { recursive: true });
    await fs.writeFile(path.join(root, "src", "app.ts"), "export const answer = 42;\n", "utf8");
    await fs.writeFile(path.join(root, ".env"), "API_KEY=super_secret_should_not_upload\n", "utf8");
    await fs.writeFile(path.join(root, "private.key"), "PRIVATE KEY\n", "utf8");
    await fs.writeFile(path.join(root, "node_modules", "pkg", "index.js"), "ignored\n", "utf8");

    const prepared = await prepareUploadFiles([root]);
    expect(prepared).toHaveLength(1);
    expect(prepared[0].name.endsWith("-bundle.txt")).toBe(true);
    expect(prepared[0].mimeType).toBe("text/plain");
    const decoded = Buffer.from(prepared[0].base64, "base64").toString("utf8");
    expect(decoded).toContain("src/app.ts");
    expect(decoded).toContain("export const answer = 42;");
    expect(decoded).not.toContain("super_secret_should_not_upload");
    expect(decoded).not.toContain("PRIVATE KEY");
    expect(decoded).not.toContain("node_modules");
  });

  it("blocks explicit sensitive single-file uploads (.env, bridge.json, *.pem)", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-secret-test-"));
    dirs.push(root);

    const envFile = path.join(root, ".env");
    const envrcFile = path.join(root, ".envrc");
    const npmrcFile = path.join(root, ".npmrc");
    const bridgeFile = path.join(root, "bridge.json");
    const pemFile = path.join(root, "cert.pem");
    await fs.writeFile(envFile, "SECRET=1\n", "utf8");
    await fs.writeFile(envrcFile, "export TOKEN=1\n", "utf8");
    await fs.writeFile(npmrcFile, "//registry.npmjs.org/:_authToken=secret\n", "utf8");
    await fs.writeFile(bridgeFile, "{\"token\":\"abc\"}\n", "utf8");
    await fs.writeFile(pemFile, "-----BEGIN KEY-----\n", "utf8");

    await expect(prepareUploadFiles([envFile])).rejects.toThrow(/Blocked sensitive file upload/i);
    await expect(prepareUploadFiles([envrcFile])).rejects.toThrow(/Blocked sensitive file upload/i);
    await expect(prepareUploadFiles([npmrcFile])).rejects.toThrow(/Blocked sensitive file upload/i);
    await expect(prepareUploadFiles([bridgeFile])).rejects.toThrow(/Blocked sensitive file upload/i);
    await expect(prepareUploadFiles([pemFile])).rejects.toThrow(/Blocked sensitive file upload/i);
  });

  it("blocks plaintext secrets in normal filenames and honors wildcard .gitignore patterns during packing", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-content-secret-test-"));
    dirs.push(root);

    await fs.writeFile(path.join(root, ".gitignore"), "*.local.json\nprivate/*\n", "utf8");
    await fs.mkdir(path.join(root, "private"), { recursive: true });
    await fs.writeFile(path.join(root, "app.ts"), "export const ok = true;\n", "utf8");
    await fs.writeFile(path.join(root, "dev.local.json"), "{\"debug\":true}\n", "utf8");
    await fs.writeFile(path.join(root, "private", "notes.txt"), "do not pack\n", "utf8");
    const leakFile = path.join(root, "harmless-notes.txt");
    await fs.writeFile(leakFile, "token=sk-1234567890abcdefghijklmnop\n", "utf8");

    const packed = await prepareUploadFiles([root]);
    const decoded = Buffer.from(packed[0].base64, "base64").toString("utf8");
    expect(decoded).toContain("app.ts");
    expect(decoded).not.toContain("dev.local.json");
    expect(decoded).not.toContain("do not pack");
    expect(decoded).not.toContain("sk-1234567890abcdefghijklmnop");

    await expect(prepareUploadFiles([leakFile])).rejects.toThrow(/plaintext private key or API secret/i);
  });

  it("honors nested subdirectory .gitignore rules and atomically replaces overwritten reports", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-nested-ignore-test-"));
    dirs.push(root);

    await fs.mkdir(path.join(root, "sub"), { recursive: true });
    await fs.writeFile(path.join(root, "sub", ".gitignore"), "secret-notes.txt\n", "utf8");
    await fs.writeFile(path.join(root, "sub", "public.ts"), "export const v = 1;\n", "utf8");
    await fs.writeFile(path.join(root, "sub", "secret-notes.txt"), "private sub content\n", "utf8");

    const packed = await prepareUploadFiles([root]);
    const decoded = Buffer.from(packed[0].base64, "base64").toString("utf8");
    expect(decoded).toContain("sub/public.ts");
    expect(decoded).not.toContain("private sub content");

    const reportPath = path.join(root, "report.md");
    await saveReportToFile(reportPath, "# v1\n", { outputRoot: root, overwrite: true });
    await saveReportToFile(reportPath, "# v2\n", { outputRoot: root, overwrite: true });
    expect(await fs.readFile(reportPath, "utf8")).toBe("# v2\n");
    const leftovers = (await fs.readdir(root)).filter((name) => name.endsWith(".tmp"));
    expect(leftovers).toEqual([]);
  });

  it("handles odd-length UTF-16BE BOM files without throwing ERR_INVALID_BUFFER_SIZE during secret scan", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-utf16be-odd-"));
    dirs.push(root);
    const oddFile = path.join(root, "truncated.txt");
    // 0xFE 0xFF BOM + 3 bytes ("A" in UTF-16BE + 1 trailing byte) => 5 bytes total (odd!)
    await fs.writeFile(oddFile, Buffer.from([0xfe, 0xff, 0x00, 0x41, 0x00]));
    const uploaded = await prepareUploadFiles([oddFile]);
    expect(uploaded).toHaveLength(1);
  });

  it("skips inline base64 for files >4 MiB, keeps base64 for <=4 MiB, and rejects >100 MiB", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-large-upload-test-"));
    dirs.push(root);

    const smallFile = path.join(root, "small.txt");
    await fs.writeFile(smallFile, "hello small", "utf8");
    const smallPrepared = await prepareUploadFiles([smallFile]);
    expect(smallPrepared[0].bytes).toBe(11);
    expect(Buffer.from(smallPrepared[0].base64, "base64").toString("utf8")).toBe("hello small");

    const largeFile = path.join(root, "video.mp4");
    const largeHandle = await fs.open(largeFile, "w");
    await largeHandle.truncate(INLINE_BASE64_THRESHOLD_BYTES + 1024);
    await largeHandle.close();
    const largePrepared = await prepareUploadFiles([largeFile]);
    expect(largePrepared[0].bytes).toBe(INLINE_BASE64_THRESHOLD_BYTES + 1024);
    expect(largePrepared[0].base64).toBe("");
    expect(largePrepared[0].path).toBe(largeFile);
    expect(largePrepared[0].mimeType).toBe("video/mp4");

    const oversizedFile = path.join(root, "too-big.mp4");
    const overHandle = await fs.open(oversizedFile, "w");
    await overHandle.truncate(MAX_SINGLE_UPLOAD_BYTES + 1);
    await overHandle.close();
    await expect(prepareUploadFiles([oversizedFile])).rejects.toThrow(/exceeds .* byte limit/i);
  });

  it("streams secret scanning across the entire large text file (including across 256 KiB boundaries) and enforces aggregate inline base64 cap", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-codex-artifacts-test-"));
    dirs.push(root);

    // 1. Secret hidden well past 64 KiB and straddling a 256 KiB chunk boundary in a >4 MiB text file
    const secretFile = path.join(root, "huge.log");
    const secret = ["sk", "-", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4"].join("");
    const totalLen = INLINE_BASE64_THRESHOLD_BYTES + 128 * 1024;
    const content = Buffer.alloc(totalLen, " ");
    // Place secret straddling the 512 KiB (2 * 256 KiB) boundary
    Buffer.from(secret, "utf8").copy(content, 512 * 1024 - 8);
    await fs.writeFile(secretFile, content);
    await expect(prepareUploadFiles([secretFile])).rejects.toThrow(/Blocked sensitive file upload/i);

    // 2. Three 4 MiB files: first two stay inline (8 MiB <= 10 MiB), third drops base64 to "" (12 MiB > 10 MiB)
    const files: string[] = [];
    for (let i = 0; i < 3; i++) {
      const f = path.join(root, `part-${i}.bin`);
      const h = await fs.open(f, "w");
      await h.truncate(INLINE_BASE64_THRESHOLD_BYTES);
      await h.close();
      files.push(f);
    }
    const prepared = await prepareUploadFiles(files);
    expect(MAX_INLINE_BASE64_TOTAL_BYTES).toBe(10 * 1024 * 1024);
    expect(prepared[0].base64.length).toBeGreaterThan(0);
    expect(prepared[1].base64.length).toBeGreaterThan(0);
    expect(prepared[2].base64).toBe("");
    expect(prepared[2].bytes).toBe(INLINE_BASE64_THRESHOLD_BYTES);
  });
});
