import TurndownService from "turndown";
import { gfm } from "turndown-plugin-gfm";
import type {
  CanvasArtifact,
  ExtractedResponse,
  RawDomResponseExtraction,
  SourceLink,
} from "../types.js";

function chooseMarkdownFence(content: string): string {
  if (!content.includes("```")) return "```";
  if (!content.includes("~~~~")) return "~~~~";
  let maxBackticks = 3;
  for (const m of content.matchAll(/`+/g)) {
    if (m[0].length > maxBackticks) maxBackticks = m[0].length;
  }
  return "`".repeat(maxBackticks + 1);
}

function createTurndown(): TurndownService {
  const td = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
    emDelimiter: "*",
  });
  td.use(gfm);

  td.addRule("fencedCodeBlockWithLang", {
    filter(node) {
      return (
        node.nodeName === "PRE" &&
        node.firstChild !== null &&
        node.firstChild.nodeName === "CODE"
      );
    },
    replacement(_content, node) {
      const codeNode = node.firstChild as HTMLElement;
      const className = codeNode.getAttribute?.("class") || "";
      const langMatch = className.match(/language-([a-zA-Z0-9_+#.-]+)/);
      const lang = langMatch ? langMatch[1] : "";
      const rawCode = (codeNode.textContent || "").replace(/\r\n/g, "\n").replace(/\n$/, "");
      const fence = chooseMarkdownFence(rawCode);
      return `\n\n${fence}${lang}\n${rawCode}\n${fence}\n\n`;
    },
  });

  return td;
}

let cachedTurndown: TurndownService | null = null;
function getTurndown(): TurndownService {
  if (!cachedTurndown) cachedTurndown = createTurndown();
  return cachedTurndown;
}

// Gemini Web grounds answers in search/uploaded context with [cite_start] ... [cite: 1, 2] markers
// that can leak into plain text, markdown, thoughts, and fenced code/JSON blocks.
const GEMINI_CITE_MARKER_RE =
  /(?<=\S)[ \t]+\[cite:\s*\d+(?:\s*,\s*\d+)*\s*\]|\[cite:\s*\d+(?:\s*,\s*\d+)*\s*\]|\[cite_(?:start|end)\]/g;

export function stripGeminiCites(text: string): string {
  if (!text.includes("[cite")) return text;
  const lines = text.split("\n");
  let openFenceChar = "";
  let openFenceLen = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = line.match(/^[ \t]{0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      const ch = fenceMatch[1][0];
      const len = fenceMatch[1].length;
      if (!openFenceChar) {
        openFenceChar = ch;
        openFenceLen = len;
        continue;
      }
      if (ch === openFenceChar && len >= openFenceLen && /^[ \t]{0,3}(?:`{3,}|~{3,})[ \t]*$/.test(line)) {
        openFenceChar = "";
        openFenceLen = 0;
        continue;
      }
    }
    if (!openFenceChar) {
      lines[i] = line.replace(GEMINI_CITE_MARKER_RE, "");
    }
  }
  return lines.join("\n");
}

export function htmlToMarkdown(cleanedHtml: string): string {
  if (!cleanedHtml.trim()) return "";
  return stripGeminiCites(
    getTurndown()
      .turndown(cleanedHtml.replace(GEMINI_CITE_MARKER_RE, ""))
      .replace(/\n{3,}/g, "\n\n")
      .trim(),
  ).trim();
}

export function finalizeExtraction(
  raw: RawDomResponseExtraction,
  includeThoughts: boolean,
  includeSources = true,
): ExtractedResponse {
  const plainText = stripGeminiCites(raw.plainText).trim();
  const markdown = htmlToMarkdown(raw.cleanedHtml) || plainText;
  const thoughts =
    includeThoughts && raw.thoughts ? stripGeminiCites(raw.thoughts).trim() : undefined;
  const codeBlocks = (raw.codeBlocks ?? []).map((block) => ({
    ...block,
    code: stripGeminiCites(block.code),
  }));
  const canvas = raw.canvas
    ? {
        ...raw.canvas,
        content: stripGeminiCites(raw.canvas.content),
      }
    : undefined;
  return {
    markdown,
    plainText,
    ...(thoughts ? { thoughts } : {}),
    codeBlocks,
    sources: includeSources ? (raw.sources ?? []) : [],
    ...(canvas ? { canvas } : {}),
    images: raw.images ?? [],
  };
}

export function renderFullReportMarkdown(params: {
  markdown: string;
  thoughts?: string;
  canvas?: CanvasArtifact;
  sources?: SourceLink[];
  model?: string | null;
  conversationUrl?: string;
}): string {
  const sections: string[] = [];

  if (params.model || params.conversationUrl) {
    const metaLines: string[] = [];
    if (params.model) metaLines.push(`- Model: ${params.model}`);
    if (params.conversationUrl) metaLines.push(`- Source: ${params.conversationUrl}`);
    sections.push(`<!--\n${metaLines.join("\n")}\n-->`);
  }

  if (params.markdown.trim()) {
    sections.push(params.markdown.trim());
  }

  if (params.canvas && params.canvas.content.trim()) {
    const lang = params.canvas.language || "";
    const fence = chooseMarkdownFence(params.canvas.content);
    const body = lang
      ? `${fence}${lang}\n${params.canvas.content.trim()}\n${fence}`
      : params.canvas.content.trim();
    sections.push(`## Canvas: ${params.canvas.title}\n\n${body}`);
  }

  if (params.thoughts && params.thoughts.trim()) {
    sections.push(`## Thoughts\n\n${params.thoughts.trim()}`);
  }

  if (params.sources && params.sources.length > 0) {
    const list = params.sources
      .map((s, idx) => `${idx + 1}. [${s.title}](${s.url}) (${s.domain})`)
      .join("\n");
    sections.push(`## Sources\n\n${list}`);
  }

  return sections.join("\n\n---\n\n") + "\n";
}
