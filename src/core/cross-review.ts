import type { GeminiFeature } from "../types.js";

export type CrossReviewSubStatus = "pending" | "running" | "completed" | "failed" | "skipped";

export interface CrossReviewState {
  enabled: true;
  models: ["Carbon", "Neon"];
  stage: "r1_parallel" | "r2_cross" | "completed" | "degraded" | "failed" | "stopped";
  r1: {
    carbon: CrossReviewSubStatus;
    neon: CrossReviewSubStatus;
  };
  r2: {
    carbon: CrossReviewSubStatus;
    neon: CrossReviewSubStatus;
  };
  degradedReason?: string;
}

export interface CrossReviewEligibilityInput {
  crossReview?: boolean;
  feature?: GeminiFeature;
  model?: string;
  sessionKey?: string;
  conversationId?: string;
  prompt?: string;
  carbonSlotCongested?: boolean;
}

export type CrossReviewExecutionMode = "off" | "single_arbiter" | "full_4way";

const AUTO_OR_DUAL_MODEL_RE = /^(?:auto|gemini-auto|dual|cross|cross-review)$/i;
const LIGHTWEIGHT_SINGLE_PASS_PROMPT_RE =
  /^\s*(?:translate|summarize|extract\s+json|format\s+as|翻译|提取\s*JSON|仅提取|格式化为)\b/i;
const MAX_DRAFT_CHARS_FOR_CRITIQUE = 24_000;

/**
 * Resolve whether `gemini_ask` should automatically run the built-in
 * Dual-Model Cross-Review pipeline (R1 Carbon + Neon blind parallel -> R2 mutual cross-critique).
 *
 * Default policy:
 * - Enabled automatically when `feature === "default"`, no `sessionKey`/`conversationId`,
 *   `crossReview !== false`, and `model` is omitted (or explicitly `auto`/`dual`/`cross`).
 * - Disabled when an explicit single model is requested (e.g. `model: "Neon"` or `model: "Carbon"`)
 *   unless `crossReview: true` is explicitly passed.
 * - Never enabled for non-default features (`create_image`, `canvas`, `deep_research`) or multi-turn chats.
 */
export function resolveCrossReviewEnabled(opts: CrossReviewEligibilityInput): boolean {
  if (opts.crossReview === false) return false;
  const feature = opts.feature ?? "default";
  if (feature !== "default") return false;
  if (opts.sessionKey || opts.conversationId) return false;
  if (opts.crossReview === true) return true;
  if (process.env.GEMINI_DEFAULT_CROSS_REVIEW?.trim().toLowerCase() === "off") {
    return false;
  }
  if (opts.prompt && LIGHTWEIGHT_SINGLE_PASS_PROMPT_RE.test(opts.prompt) && opts.prompt.length < 1200) {
    return false;
  }
  const model = opts.model?.trim();
  if (!model || AUTO_OR_DUAL_MODEL_RE.test(model)) {
    return true;
  }
  return false;
}

/**
 * Demand-reduction & queue-congestion shedding plan:
 * - Explicit `crossReview: true` on an idle Carbon slot runs `full_4way` (preserving 100% contract parity).
 * - Implicit default cross-review under Carbon queue congestion (`carbonSlotCongested`) or
 *   `GEMINI_DEFAULT_CROSS_REVIEW=arbiter` sheds the redundant second Carbon R2 call (`single_arbiter`),
 *   cutting Carbon queue occupancy by 50% and preventing R2 tail-starvation.
 */
export function resolveCrossReviewExecutionMode(opts: CrossReviewEligibilityInput): CrossReviewExecutionMode {
  if (!resolveCrossReviewEnabled(opts)) return "off";
  const envPolicy = process.env.GEMINI_DEFAULT_CROSS_REVIEW?.trim().toLowerCase();
  if (envPolicy === "arbiter" && opts.crossReview !== true) {
    return "single_arbiter";
  }
  if (opts.carbonSlotCongested && opts.crossReview !== true) {
    return "single_arbiter";
  }
  return "full_4way";
}

function extractFileAnchors(text: string, maxAnchors = 24): string[] {
  const anchors: string[] = [];
  const seen = new Set<string>();
  const lines = text.split(/\r?\n/);
  for (const raw of lines) {
    if (anchors.length >= maxAnchors) break;
    const line = raw.trim();
    if (!line) continue;
    let candidate: string | null = null;
    if (line.startsWith("diff --git ")) {
      candidate = line.slice(0, 140);
    } else if (line.length <= 256 && line.startsWith("===") && line.endsWith("===") && /^===\s+[^\s=].*\s+===$/.test(line)) {
      candidate = line.slice(0, 140);
    } else if (/^#{1,4}\s+[\w./\\-]+\.[a-z0-9]{1,8}\b/i.test(line)) {
      candidate = line.slice(0, 140);
    }
    if (candidate && !seen.has(candidate)) {
      seen.add(candidate);
      anchors.push(candidate);
    }
  }
  return anchors;
}

function clipDraftForCritique(text: string, maxChars = MAX_DRAFT_CHARS_FOR_CRITIQUE): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const anchors = extractFileAnchors(trimmed);
  const anchorHeader =
    anchors.length > 0
      ? `[Indexed file/diff anchors present in full source (${anchors.length}):\n${anchors.map((a) => `- ${a}`).join("\n")}\n]\n\n`
      : "";
  const budget = Math.max(512, maxChars - anchorHeader.length);
  const headLen = Math.floor(budget * 0.75);
  const tailLen = Math.max(128, budget - headLen - 64);
  return `${anchorHeader}${trimmed.slice(0, headLen)}\n\n...[truncated ${Math.max(0, trimmed.length - headLen - tailLen)} chars for cross-review]...\n\n${trimmed.slice(-tailLen)}`;
}

export function buildCrossCritiquePrompt(params: {
  originalPrompt: string;
  selfModel: "Carbon" | "Neon";
  peerModel: "Carbon" | "Neon";
  ownDraft: string;
  peerDraft: string;
}): string {
  const ownClipped = clipDraftForCritique(params.ownDraft);
  const peerClipped = clipDraftForCritique(params.peerDraft);
  return [
    "你（模型 A）与另一位独立模型（模型 B）刚刚在互不见面的情况下，各自完整完成了同一项任务。现在进入【Round 2 交叉互审与完善】阶段。",
    "严格纪律：禁止礼貌夸奖、禁止寒暄水话、禁止新增过度防御或空泛套话；必须严格延续原始任务的语言、格式与约束（若原始任务为英文，则全文及修订要点标题均必须使用英文）。",
    "你必须完成三件事：",
    "1. **去水纠偏**：直接删改你和模型 B 初稿中缺乏事实依据、逻辑错误、重复冗余或偏离重点的部分；",
    "2. **盲区吸收**：将模型 B 中真正击中你盲区的高价值洞见、边界细节与可行方案无损融入；",
    "3. **输出最终完善稿**：直接交付一份完整、自洽、质量高于两份初稿的最终版本，并在文末附上对应原语言的修订要点标题（英文用 `### Cross-Review Delta`，中文用 `### 交叉互审修订要点`，≤5 条，简述你修正或吸收的关键差异）。",
    `【原始任务】\n${clipDraftForCritique(params.originalPrompt, 12_000)}`,
    `【模型 A（你的 Round 1 初稿）】\n${ownClipped}`,
    `【模型 B（对手的 Round 1 独立初稿）】\n${peerClipped}`,
  ].join("\n\n");
}

export interface CrossReviewSynthesisInput {
  r1Carbon?: string;
  r1Neon?: string;
  r2Carbon?: string;
  r2Neon?: string;
  errors?: string[];
  compactOnly?: boolean;
}

function escapeCollapsibleDetails(md: string): string {
  return md.replace(/<\/details\s*>/gi, "&lt;/details&gt;");
}

export function extractCrossReviewHighlights(md: string, maxChars = 1200): string | null {
  const match = md.match(
    /(?:^|\n)#{2,4}\s*(?:交叉互审修订要点|Cross-Review\s+Delta)[^\n]*\n([\s\S]*?)(?=\n#{1,4}\s|$)/i,
  );
  if (!match) return null;
  const body = match[1].trim();
  if (!body) return null;
  return body.length > maxChars ? `${body.slice(0, maxChars).trimEnd()}\n...` : body;
}

export function mergeCrossReviewFinalMarkdown(input: CrossReviewSynthesisInput): {
  markdown: string;
  degraded: boolean;
  degradedReason?: string;
} {
  const r2Carbon = input.r2Carbon?.trim() || "";
  const r2Neon = input.r2Neon?.trim() || "";
  const r1Carbon = input.r1Carbon?.trim() || "";
  const r1Neon = input.r1Neon?.trim() || "";
  const errNote = (input.errors ?? []).filter(Boolean).join("; ");

  if (r2Carbon && r2Neon) {
    const neonHighlights = extractCrossReviewHighlights(r2Neon);
    if (input.compactOnly) {
      const parts = [
        r2Carbon,
        ...(errNote || neonHighlights ? ["---"] : []),
        ...(errNote ? [`> _[Cross-Review Note: ${errNote}]_`] : []),
        ...(neonHighlights ? [`### Neon R2 Cross-Review Delta\n\n${neonHighlights}`] : []),
      ];
      return { markdown: parts.join("\n\n"), degraded: false };
    }
    const safeR2Neon = escapeCollapsibleDetails(r2Neon);
    const parts = [
      r2Carbon,
      "---",
      "## 交叉互审 · Neon 独立修订与补充视角",
      ...(errNote ? [`> _[Cross-Review Note: ${errNote}]_`] : []),
      ...(neonHighlights ? [`### Neon R2 核心修订摘要\n\n${neonHighlights}`] : []),
      "<details>",
      "<summary>展开 Neon R2 完整交叉修订稿（与 Carbon R2 双盲互审对照）</summary>",
      "",
      safeR2Neon,
      "",
      "</details>",
    ];
    return { markdown: parts.join("\n\n"), degraded: false };
  }

  if (r2Carbon) {
    const reason = errNote || "Neon R2 failed; returning Carbon R2 cross-refined output.";
    return {
      markdown: `${r2Carbon}\n\n> _[Cross-Review Note: ${reason}]_`,
      degraded: true,
      degradedReason: reason,
    };
  }

  if (r2Neon) {
    const reason = errNote || "Carbon R2 failed; returning Neon R2 cross-refined output.";
    return {
      markdown: `${r2Neon}\n\n> _[Cross-Review Note: ${reason}]_`,
      degraded: true,
      degradedReason: reason,
    };
  }

  if (r1Carbon && r1Neon) {
    const reason = errNote || "Both R2 cross-critique calls failed; returning both R1 blind drafts.";
    const combined = [
      `> _[Cross-Review Degraded: ${reason}]_`,
      "## Carbon R1 独立稿",
      r1Carbon,
      "---",
      "## Neon R1 独立稿",
      r1Neon,
    ].join("\n\n");
    return { markdown: combined, degraded: true, degradedReason: reason };
  }

  if (r1Carbon) {
    const reason = errNote || "Neon R1 failed; returning Carbon R1 output without R2 cross-review.";
    return {
      markdown: `${r1Carbon}\n\n> _[Cross-Review Degraded: ${reason}]_`,
      degraded: true,
      degradedReason: reason,
    };
  }

  if (r1Neon) {
    const reason = errNote || "Carbon R1 failed; returning Neon R1 output without R2 cross-review.";
    return {
      markdown: `${r1Neon}\n\n> _[Cross-Review Degraded: ${reason}]_`,
      degraded: true,
      degradedReason: reason,
    };
  }

  return {
    markdown: "",
    degraded: true,
    degradedReason: errNote || "All cross-review sub-jobs failed.",
  };
}
