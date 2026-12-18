import fs from "node:fs/promises";
import path from "node:path";
import type { Locator, Page } from "playwright";
import {
  combinedSelector,
  MIC_OR_STOP_LABEL_PATTERN,
  SELECTORS,
} from "../browser/selectors.js";

async function findFirstVisible(
  page: Page,
  selectors: readonly string[],
  timeoutMs = 3_000,
): Promise<Locator | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const selector of selectors) {
      const loc = page.locator(selector);
      const count = await loc.count().catch(() => 0);
      for (let i = 0; i < Math.min(count, 5); i++) {
        const nth = loc.nth(i);
        if (await nth.isVisible().catch(() => false)) {
          return nth;
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return null;
}

function normalizePromptText(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\u00a0/g, " ")
    .trim();
}

export async function validateUploadPaths(filePaths: readonly string[]): Promise<string[]> {
  const resolved: string[] = [];
  for (const rawPath of filePaths) {
    const abs = path.resolve(rawPath);
    let stat;
    try {
      stat = await fs.stat(abs);
    } catch {
      throw new Error(`Upload file not found: "${abs}"`);
    }
    if (!stat.isFile()) {
      throw new Error(`Upload path is not a regular file: "${abs}"`);
    }
    resolved.push(abs);
  }
  return resolved;
}

async function findScopedFileInput(page: Page): Promise<Locator | null> {
  const scopedSelectors = [
    'input-container input[type="file"]',
    'uploader input[type="file"]',
    '#composer-area input[type="file"]',
    'form input[type="file"]',
    ...SELECTORS.uploadFileInput,
  ];
  for (const sel of scopedSelectors) {
    const loc = page.locator(sel).first();
    if ((await loc.count().catch(() => 0)) > 0) {
      return loc;
    }
  }
  return null;
}

export async function uploadFilesToComposer(
  page: Page,
  filePaths: readonly string[],
): Promise<void> {
  if (filePaths.length === 0) return;
  const resolvedPaths = await validateUploadPaths(filePaths);
  const expectedNames = resolvedPaths.map((p) => path.basename(p).toLowerCase());
  const previewSel = combinedSelector(SELECTORS.uploadPreview);
  const preExistingTexts = await page
    .locator(previewSel)
    .allTextContents()
    .catch(() => [] as string[]);
  const preExistingCount = preExistingTexts.length;
  const preNameCounts = new Map<string, number>();
  for (const t of preExistingTexts) {
    const low = t.toLowerCase();
    for (const name of expectedNames) {
      if (low.includes(name)) {
        preNameCounts.set(name, (preNameCounts.get(name) ?? 0) + 1);
      }
    }
  }

  const directInput = await findScopedFileInput(page);
  if (directInput) {
    await directInput.setInputFiles(resolvedPaths);
  } else {
    const uploadTrigger = await findFirstVisible(page, SELECTORS.uploadTrigger, 5_000);
    if (!uploadTrigger) {
      throw new Error("Could not find file upload button in Gemini composer.");
    }

    const chooserPromise = page
      .waitForEvent("filechooser", { timeout: 5_000 })
      .catch(() => null);

    await uploadTrigger.click();

    const localItem = await findFirstVisible(page, SELECTORS.uploadLocalMenuItem, 2_000);
    if (localItem) {
      await localItem.click();
    }

    const chooser = await chooserPromise;
    if (chooser) {
      await chooser.setFiles(resolvedPaths);
    } else {
      const delayedInput = await findScopedFileInput(page);
      if (!delayedInput) {
        throw new Error("File chooser did not open and no <input type='file'> was found.");
      }
      await delayedInput.setInputFiles(resolvedPaths);
    }
  }

  // Confirm newly uploaded attachment previews appear beyond any pre-existing previews
  const previewDeadline = Date.now() + 10_000;
  let previewsConfirmed = false;
  while (Date.now() < previewDeadline) {
    const previewTexts = await page
      .locator(previewSel)
      .allTextContents()
      .catch(() => [] as string[]);
    const addedCount = previewTexts.length - preExistingCount;
    if (addedCount >= expectedNames.length) {
      const lowered = previewTexts.map((t) => t.trim().toLowerCase());
      const reqCounts = new Map<string, number>();
      for (const name of expectedNames) {
        reqCounts.set(name, (reqCounts.get(name) ?? 0) + 1);
      }
      const allNamedPresent = [...reqCounts.entries()].every(([name, need]) => {
        const stem = name.length > 8 ? name.slice(0, 8) : name;
        const have = lowered.filter((t) => t.includes(name) || (stem.length >= 4 && t.includes(stem))).length;
        return have >= (preNameCounts.get(name) ?? 0) + need;
      });
      const addedSlice = lowered.slice(preExistingCount);
      const thumbnailOnly = addedSlice.length >= expectedNames.length && addedSlice.every((t) => t.length === 0);
      if (allNamedPresent || thumbnailOnly) {
        previewsConfirmed = true;
        break;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  if (!previewsConfirmed) {
    throw new Error(
      `Timed out waiting for uploaded file preview(s) to appear for: ${expectedNames.join(", ")}`,
    );
  }

  // Wait for upload progress spinners to finish; fail if still spinning at deadline
  const spinnerLoc = page.locator(combinedSelector(SELECTORS.uploadSpinner));
  const spinnerDeadline = Date.now() + 25_000;
  while (Date.now() < spinnerDeadline) {
    const count = await spinnerLoc.count().catch(() => 0);
    let anyVisible = false;
    for (let i = 0; i < Math.min(count, 5); i++) {
      if (await spinnerLoc.nth(i).isVisible().catch(() => false)) {
        anyVisible = true;
        break;
      }
    }
    if (!anyVisible) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  throw new Error("Timed out waiting for file upload spinner(s) to finish.");
}

/**
 * Injects multiline-safe prompt text into Gemini's Quill/contenteditable composer
 * and verifies the full normalized prompt is present before returning.
 */
export async function fillComposerPrompt(page: Page, prompt: string): Promise<void> {
  const composer = await findFirstVisible(page, SELECTORS.composer, 5_000);
  if (!composer) {
    throw new Error("Could not find visible Gemini prompt composer.");
  }

  const expected = normalizePromptText(prompt);
  await composer.click();

  const tagName = await composer.evaluate((el) => el.tagName.toLowerCase());
  if (tagName === "textarea" || tagName === "input") {
    await composer.fill(prompt);
    const actual = normalizePromptText(await composer.inputValue());
    if (actual !== expected) {
      throw new Error("Composer textarea value did not match requested prompt after fill.");
    }
    return;
  }

  const selectAllKey = process.platform === "darwin" ? "Meta+A" : "Control+A";
  await page.keyboard.press(selectAllKey);
  await page.keyboard.press("Backspace");

  const actualAfterInject = await composer.evaluate((el, text) => {
    const normalize = (s: string) =>
      s
        .replace(/\r\n/g, "\n")
        .replace(/\r/g, "\n")
        .replace(/\u00a0/g, " ")
        .trim();

    const target = el as HTMLElement;
    const expectedNorm = normalize(text);
    const readCurrent = () => normalize(target.innerText || target.textContent || "");

    target.focus();

    // Strategy 1: Synthetic paste (preserves newlines without firing Enter submit)
    const dt = new DataTransfer();
    dt.setData("text/plain", text);
    target.dispatchEvent(
      new ClipboardEvent("paste", {
        clipboardData: dt,
        bubbles: true,
        cancelable: true,
      }),
    );
    if (readCurrent() === expectedNorm) {
      return readCurrent();
    }

    // Strategy 2: Clear + execCommand("insertText")
    target.textContent = "";
    document.execCommand("insertText", false, text);
    if (readCurrent() === expectedNorm) {
      return readCurrent();
    }

    // Strategy 3: Direct textContent + InputEvent so Angular/Quill updates form state
    target.textContent = text;
    target.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        cancelable: true,
        inputType: "insertFromPaste",
        data: text,
      }),
    );
    return readCurrent();
  }, prompt);

  if (normalizePromptText(actualAfterInject) !== expected) {
    throw new Error(
      `Composer content mismatch after injection (expected ${expected.length} chars, got ${actualAfterInject.length} chars).`,
    );
  }
}

export async function clickSendButton(page: Page): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    for (const selector of SELECTORS.sendButton) {
      const loc = page.locator(selector);
      const count = await loc.count().catch(() => 0);
      for (let i = 0; i < Math.min(count, 5); i++) {
        const candidate = loc.nth(i);
        const visible = await candidate.isVisible().catch(() => false);
        if (!visible) continue;
        const ariaLabel = (await candidate.getAttribute("aria-label").catch(() => "")) || "";
        if (MIC_OR_STOP_LABEL_PATTERN.test(ariaLabel)) {
          continue;
        }
        await candidate.click();
        return;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  throw new Error(
    "Send button did not become enabled/clickable (ensure composer is non-empty and not already generating).",
  );
}

export async function clickStopButton(page: Page): Promise<boolean> {
  const stopBtn = await findFirstVisible(page, SELECTORS.stopButton, 1_500);
  if (!stopBtn) return false;
  await stopBtn.click();

  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const stillVisible = await stopBtn.isVisible().catch(() => false);
    if (!stillVisible) break;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return true;
}
