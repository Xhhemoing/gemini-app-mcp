import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser } from "playwright";
import { inspectSession } from "../src/dom/gates.js";
import { extractResponseByIndex } from "../src/dom/extractor.js";

describe("passive gate detection & DOM extraction", () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await chromium.launch({ channel: "chrome", headless: true }).catch(() =>
      chromium.launch({ headless: true }),
    );
  });

  afterAll(async () => {
    await browser?.close();
  });

  it("detects ready state when composer is visible and no sign-in gate exists", async () => {
    const page = await browser.newPage();
    await page.setContent(`
      <html>
        <head><title>Quantum Notes - Google Gemini</title></head>
        <body>
          <a aria-label="Google Account: test@example.com">A</a>
          <button data-test-id="bard-mode-menu-button">Gemini 4 Pro</button>
          <rich-textarea><div class="ql-editor" contenteditable="true"></div></rich-textarea>
        </body>
      </html>
    `);

    const snap = await inspectSession(page, "persistent_profile");
    expect(snap.status).toBe("ready");
    expect(snap.currentModel).toBe("Gemini 4 Pro");
    expect(snap.title).toBe("Quantum Notes");
    await page.close();
  });

  it("detects needs_login when Sign in button is shown without authenticated account", async () => {
    const page = await browser.newPage();
    await page.setContent(`
      <html>
        <body>
          <a href="https://accounts.google.com/ServiceLogin">Sign in</a>
          <rich-textarea><div class="ql-editor" contenteditable="true"></div></rich-textarea>
        </body>
      </html>
    `);

    const snap = await inspectSession(page, "persistent_profile");
    expect(snap.status).toBe("needs_login");
    expect(snap.actionRequired).toContain("sign in");
    await page.close();
  });

  it("detects needs_human_verification on CAPTCHA without clicking anything", async () => {
    const page = await browser.newPage();
    await page.setContent(
      `
      <html>
        <body>
          <div id="captcha-form">
            <iframe src="about:blank#recaptcha" title="reCAPTCHA" width="300" height="80"></iframe>
          </div>
          <script>
            window.__clicks = 0;
            document.addEventListener("click", () => { window.__clicks++; });
          </script>
        </body>
      </html>
    `,
      { waitUntil: "domcontentloaded" },
    );

    const snap = await inspectSession(page, "persistent_profile");
    expect(snap.status).toBe("needs_human_verification");
    expect(snap.actionRequired).toMatch(/manual/i);
    const clicks = await page.evaluate(() => (window as unknown as { __clicks: number }).__clicks);
    expect(clicks).toBe(0);
    await page.close();
  });

  it("detects generating state when Stop button is visible", async () => {
    const page = await browser.newPage();
    await page.setContent(`
      <html>
        <body>
          <rich-textarea><div class="ql-editor" contenteditable="true"></div></rich-textarea>
          <button aria-label="Stop generating">Stop</button>
        </body>
      </html>
    `);

    const snap = await inspectSession(page, "cdp");
    expect(snap.status).toBe("generating");
    expect(snap.connectionMode).toBe("cdp");
    await page.close();
  });

  it("extracts code-block cleanly while stripping Copy code chrome and separating thoughts", async () => {
    const page = await browser.newPage();
    await page.setContent(`
      <html>
        <body>
          <model-response>
            <model-thoughts>Internal reasoning step</model-thoughts>
            <message-content>
              <div class="markdown">
                <p>Here is the snippet:</p>
                <code-block>
                  <div class="code-block-decoration">
                    <span>python</span>
                    <button aria-label="Copy code">Copy code</button>
                  </div>
                  <pre><code>def add(a, b):\n    return a + b</code></pre>
                </code-block>
              </div>
            </message-content>
            <message-actions><button aria-label="Copy">Copy</button></message-actions>
          </model-response>
        </body>
      </html>
    `);

    const extracted = await extractResponseByIndex(page, 0, true);
    expect(extracted.markdown).toContain("Here is the snippet:");
    expect(extracted.markdown).toContain("```python\ndef add(a, b):\n    return a + b\n```");
    expect(extracted.markdown).not.toContain("Copy code");
    expect(extracted.markdown).not.toContain("Internal reasoning step");
    expect(extracted.thoughts).toBe("Internal reasoning step");
    expect(extracted.codeBlocks).toEqual([
      { language: "python", code: "def add(a, b):\n    return a + b" },
    ]);
    await page.close();
  });
});
