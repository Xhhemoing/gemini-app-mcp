import { describe, expect, it } from "vitest";
import { finalizeExtraction, htmlToMarkdown } from "../src/dom/extractor.js";

describe("markdown extraction", () => {
  it("converts headings, lists, tables, and fenced code blocks cleanly", () => {
    const html = `
      <h2>Summary</h2>
      <p>Here is a <strong>bold</strong> answer with a table:</p>
      <table>
        <thead><tr><th>Model</th><th>Speed</th></tr></thead>
        <tbody><tr><td>Gemini 4</td><td>Fast</td></tr></tbody>
      </table>
      <pre><code class="language-ts">const x: number = 42;\nconsole.log(x);</code></pre>
    `;

    const md = htmlToMarkdown(html);
    expect(md).toContain("## Summary");
    expect(md).toContain("**bold**");
    expect(md).toContain("| Model | Speed |");
    expect(md).toContain("```ts\nconst x: number = 42;\nconsole.log(x);\n```");
  });

  it("uses four-tilde fence when code contains triple backticks", () => {
    const html = `<pre><code class="language-md">\`\`\`js\n1+1\n\`\`\`</code></pre>`;
    const md = htmlToMarkdown(html);
    expect(md).toContain("~~~~md");
    expect(md).toContain("```js");
  });

  it("includes thoughts only when includeThoughts is true", () => {
    const raw = {
      cleanedHtml: "<p>Final answer</p>",
      plainText: "Final answer",
      thoughts: "Step 1: analyze\nStep 2: solve",
      codeBlocks: [],
    };

    const withoutThoughts = finalizeExtraction(raw, false);
    expect(withoutThoughts.thoughts).toBeUndefined();
    expect(withoutThoughts.markdown).toBe("Final answer");

    const withThoughts = finalizeExtraction(raw, true);
    expect(withThoughts.thoughts).toBe("Step 1: analyze\nStep 2: solve");
  });

  it("strips Gemini Web [cite_start], [cite_end], and [cite: 1, 2] markers across markdown, thoughts, canvas, and code blocks", () => {
    const raw = {
      cleanedHtml: `<p>[cite_start]Result is 42 [cite: 1, 2][cite_end].</p><pre><code class="language-json">{"ok": true} [cite: 3]</code></pre>`,
      plainText: "[cite_start]Result is 42 [cite: 1, 2][cite_end].",
      thoughts: "[cite_start]Verified in uploaded doc [cite: 1].",
      codeBlocks: [{ language: "json", code: '{"ok": true} [cite: 3]' }],
      canvas: { title: "Spec", content: "[cite_start]Line A [cite: 4, 5]" },
    };

    const out = finalizeExtraction(raw, true);
    expect(out.markdown).toContain("Result is 42.");
    expect(out.markdown).not.toContain("[cite");
    expect(out.plainText).toBe("Result is 42.");
    expect(out.thoughts).toBe("Verified in uploaded doc.");
    expect(out.codeBlocks[0].code).toBe('{"ok": true}');
    expect(out.canvas?.content).toBe("Line A");
  });
});
