import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as directUploadMod from "../src/core/direct-upload.js";
import { ExtensionDriver } from "../src/drivers/extension-driver.js";
import type { ExtensionBridgeServer } from "../src/extension/bridge.js";
import { createLogger } from "../src/logger.js";
import type { AppConfig } from "../src/types.js";
const { directUploadAttachment } = directUploadMod;

const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function startMockScottyServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: Buffer) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => handler(req, res, Buffer.concat(chunks)));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind mock server");
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("directUploadAttachment", () => {
  it("streams a 2.5 MiB file via Scotty start -> upload, finalize with byte-exact integrity", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-direct-up-"));
    cleanups.push(() => fs.rm(tempDir, { recursive: true, force: true }));

    const filePath = path.join(tempDir, "sample.mp4");
    const payload = crypto.randomBytes(2.5 * 1024 * 1024);
    await fs.writeFile(filePath, payload);

    let received: Buffer | null = null;
    const seenCommands: string[] = [];
    const srv = await startMockScottyServer((req, res, body) => {
      const cmd = String(req.headers["x-goog-upload-command"] ?? "");
      seenCommands.push(cmd);
      if (cmd === "start") {
        res.writeHead(200, {
          "x-goog-upload-url": `${srv.url}/upload/?upload_id=abc`,
          "x-goog-upload-status": "active",
        });
        res.end();
        return;
      }
      if (cmd === "upload, finalize") {
        received = body;
        res.writeHead(200, { "x-goog-upload-status": "final" });
        res.end("/contrib_service/ttl_1d/direct-test-12345");
        return;
      }
      res.writeHead(400);
      res.end();
    });
    cleanups.push(() => srv.close());

    let progressCalls = 0;
    const result = await directUploadAttachment(
      { path: filePath, name: "sample.mp4", mimeType: "video/mp4", bytes: payload.byteLength, base64: "" },
      { endpointUrl: `${srv.url}/upload/`, onProgress: () => progressCalls++ },
    );

    expect(seenCommands).toEqual(["start", "upload, finalize"]);
    expect(result.uploadPath).toBe("/contrib_service/ttl_1d/direct-test-12345");
    expect(result.bytes).toBe(payload.byteLength);
    expect(received && received.equals(payload)).toBe(true);
    expect(progressCalls).toBeGreaterThanOrEqual(2);
  });

  it("resumes remaining tail bytes via Scotty query after a 503 failure", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-direct-resume-"));
    cleanups.push(() => fs.rm(tempDir, { recursive: true, force: true }));

    const total = 2.5 * 1024 * 1024;
    const firstAccepted = 1 * 1024 * 1024;
    const payload = crypto.randomBytes(total);
    const filePath = path.join(tempDir, "resume.mp4");
    await fs.writeFile(filePath, payload);

    const chunks = new Map<number, Buffer>();
    const steps: string[] = [];
    let failOnce = true;

    const srv = await startMockScottyServer((req, res, body) => {
      const cmd = String(req.headers["x-goog-upload-command"] ?? "");
      const offset = Number.parseInt(String(req.headers["x-goog-upload-offset"] ?? "0"), 10);
      steps.push(`${cmd}@${offset}:${body.byteLength}`);
      if (cmd === "start") {
        res.writeHead(200, {
          "x-goog-upload-url": `${srv.url}/upload/?upload_id=resume1`,
          "x-goog-upload-status": "active",
        });
        res.end();
        return;
      }
      if (cmd === "upload, finalize" && failOnce) {
        failOnce = false;
        chunks.set(0, body.subarray(0, firstAccepted));
        res.writeHead(503);
        res.end();
        return;
      }
      if (cmd === "query") {
        res.writeHead(200, { "x-goog-upload-size-received": String(firstAccepted) });
        res.end();
        return;
      }
      if (cmd === "upload, finalize") {
        chunks.set(offset, body);
        res.writeHead(200, { "x-goog-upload-status": "final" });
        res.end("/contrib_service/ttl_1d/resumed-ok-67890");
        return;
      }
      res.writeHead(400);
      res.end();
    });
    cleanups.push(() => srv.close());

    const result = await directUploadAttachment(
      { path: filePath, name: "resume.mp4", mimeType: "video/mp4", bytes: total, base64: "" },
      { endpointUrl: `${srv.url}/upload/` },
    );

    expect(result.uploadPath).toBe("/contrib_service/ttl_1d/resumed-ok-67890");
    expect(steps).toEqual([
      `start@0:${"File name: resume.mp4".length}`,
      `upload, finalize@0:${total}`,
      "query@0:0",
      `upload, finalize@${firstAccepted}:${total - firstAccepted}`,
    ]);
    const reassembled = Buffer.concat([chunks.get(0)!, chunks.get(firstAccepted)!]);
    expect(reassembled.equals(payload)).toBe(true);
  });

  it("blocks off-origin x-goog-upload-url and rejects invalid upload response paths", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-direct-sec-"));
    cleanups.push(() => fs.rm(tempDir, { recursive: true, force: true }));
    const filePath = path.join(tempDir, "sec.bin");
    const payload = crypto.randomBytes(16 * 1024);
    await fs.writeFile(filePath, payload);

    const ssrfSrv = await startMockScottyServer((_req, res) => {
      res.writeHead(200, { "x-goog-upload-url": "https://evil.example.com/steal" });
      res.end();
    });
    cleanups.push(() => ssrfSrv.close());

    await expect(
      directUploadAttachment(
        { path: filePath, name: "sec.bin", mimeType: "application/octet-stream", bytes: payload.byteLength, base64: "" },
        { endpointUrl: `${ssrfSrv.url}/upload/` },
      ),
    ).rejects.toThrow(/DIRECT_UPLOAD_SSRF_BLOCKED/);

    const badRespSrv = await startMockScottyServer((req, res) => {
      const cmd = String(req.headers["x-goog-upload-command"] ?? "");
      if (cmd === "start") {
        res.writeHead(200, { "x-goog-upload-url": `${badRespSrv.url}/upload/?upload_id=bad` });
        res.end();
        return;
      }
      res.writeHead(200);
      res.end("not-a-valid-path");
    });
    cleanups.push(() => badRespSrv.close());

    await expect(
      directUploadAttachment(
        { path: filePath, name: "sec.bin", mimeType: "application/octet-stream", bytes: payload.byteLength, base64: "" },
        { endpointUrl: `${badRespSrv.url}/upload/` },
      ),
    ).rejects.toThrow(/DIRECT_UPLOAD_INVALID_RESPONSE/);
  });

  it("aborts in-flight pre-RPC direct upload on cancelFastGenerate and never submits fast_generate RPC", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-direct-cancel-"));
    cleanups.push(() => fs.rm(tempDir, { recursive: true, force: true }));
    const filePath = path.join(tempDir, "big.mp4");
    const size = 2 * 1024 * 1024;
    await fs.writeFile(filePath, Buffer.alloc(size));

    let receivedSignal: AbortSignal | undefined;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const spy = vi.spyOn(directUploadMod, "directUploadAttachment").mockImplementation(async (_f, opts) => {
      receivedSignal = opts?.signal;
      markStarted();
      return await new Promise((_resolve, reject) => {
        if (opts?.signal?.aborted) {
          reject(new Error("aborted"));
          return;
        }
        opts?.signal?.addEventListener(
          "abort",
          () => reject(new Error("aborted")),
          { once: true },
        );
      });
    });
    cleanups.push(async () => spy.mockRestore());

    const callRpc = vi.fn(async (method: string) => {
      if (method === "cancel_fast_generate") return { cancelled: false };
      throw new Error(`Unexpected RPC call: ${method}`);
    });
    const fakeBridge = {
      port: 17321,
      extensionVersion: "2.11.0",
      isClientConnected: () => true,
      callRpc,
      stageUploadFile: vi.fn(),
      releaseUploadBlobs: vi.fn(),
      stop: vi.fn(async () => {}),
    } as unknown as ExtensionBridgeServer;

    const driver = new ExtensionDriver(
      { appUrl: "https://gemini.google.com/app", authUser: "0" } as AppConfig,
      createLogger(false),
      fakeBridge,
    );

    const jobPromise = driver.fastGenerate({
      jobId: "job-cancel-test",
      prompt: "review video",
      files: [{ path: filePath, name: "big.mp4", mimeType: "video/mp4", bytes: size, base64: "" }],
      timeoutMs: 60_000,
    });

    await started;
    const cancelled = await driver.cancelFastGenerate("job-cancel-test");
    expect(cancelled).toBe(true);
    expect(receivedSignal?.aborted).toBe(true);
    await expect(jobPromise).rejects.toThrow(/FAST_CANCELLED/);
    expect(callRpc.mock.calls.some(([m]) => m === "fast_generate")).toBe(false);
    expect(fakeBridge.stageUploadFile).not.toHaveBeenCalled();
  });
});
