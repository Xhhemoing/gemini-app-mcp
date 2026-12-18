import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Page } from "playwright";
import { startNewChat } from "../src/dom/sidebar.js";
import { uploadFilesToComposer } from "../src/dom/composer.js";

describe("Wave 14 sidebar & composer DOM guards", () => {
  it("startNewChat rejects when page lands on an unexpected origin or fails to leave prior conversation", async () => {
    const stuckPage = {
      url: () => "https://gemini.google.com/app/oldconv123",
      goto: vi.fn(async () => {}),
      waitForTimeout: vi.fn(async () => {}),
      locator: () => ({
        first: () => ({
          isVisible: async () => false,
          waitFor: async () => {},
        }),
      }),
    } as unknown as Page;

    await expect(startNewChat(stuckPage, "https://gemini.google.com/app")).rejects.toThrow(
      /failed to leave previous conversation/,
    );

    const wrongOriginPage = {
      url: () => "https://evil.example/app",
      goto: vi.fn(async () => {}),
      waitForTimeout: vi.fn(async () => {}),
      locator: () => ({
        first: () => ({
          isVisible: async () => false,
          waitFor: async () => {},
        }),
      }),
    } as unknown as Page;

    await expect(startNewChat(wrongOriginPage, "https://gemini.google.com/app")).rejects.toThrow(
      /unexpected origin/,
    );
  });

  it("uploadFilesToComposer requires new previews beyond pre-existing attachments", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-wave14-upload-"));
    const sample = path.join(tmpDir, "new-file.txt");
    fs.writeFileSync(sample, "hello wave14\n", "utf8");
    try {
      let previews = ["old-attachment.pdf"];
      const page = {
        locator: (sel: string) => {
          if (sel.includes('input[type="file"]')) {
            return {
              first: () => ({
                count: async () => 1,
                setInputFiles: async () => {
                  // Simulate upload succeeding by adding a new preview on the next tick
                  setTimeout(() => {
                    previews = ["old-attachment.pdf", "new-file.txt"];
                  }, 50);
                },
              }),
            };
          }
          if (sel.includes("progress") || sel.includes("spinner") || sel.includes("uploading")) {
            return {
              count: async () => 0,
              nth: () => ({ isVisible: async () => false }),
            };
          }
          return {
            allTextContents: async () => previews,
          };
        },
      } as unknown as Page;

      await uploadFilesToComposer(page, [sample]);
      expect(previews.length).toBe(2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
