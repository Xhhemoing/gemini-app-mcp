export type AskPreset = "vision_audit" | "security_audit" | "arch_decision";

export const ASK_PRESETS = ["vision_audit", "security_audit", "arch_decision"] as const;

export function isAskPreset(value: unknown): value is AskPreset {
  return typeof value === "string" && (ASK_PRESETS as readonly string[]).includes(value);
}

const PRESET_PROMPTS: Record<AskPreset, string> = {
  vision_audit:
    "[PRESET: VISION_AUDIT] Act as a ruthless UI/UX pixel & visual critic. Inspect every attached image and output ONLY a compact Markdown table of real defects across 5 checks (Contrast/Readability, Clipping/Overflow, Hierarchy/Clutter, 390px Mobile Ergonomics, Action Clarity) + top 3 surgical fixes. Zero praise, zero filler, <=800 words.\n\n",
  security_audit:
    "[PRESET: SECURITY_AUDIT] Act as a red-team security & concurrency auditor. Report ONLY concrete, triggerable P0/P1 defects (correctness, race conditions, auth/permission bypass, data corruption, secret leaks, resource leaks) with exact file:line and minimal patch. Zero style nits, zero hypothetical defense bloat.\n\n",
  arch_decision:
    "[PRESET: ARCH_DECISION] Act as a first-principles staff architect. Start with a 3-sentence executive verdict, followed by a concise Tradeoff Matrix and explicit No-Gos (what NOT to build). Zero fluff, zero boilerplate.\n\n",
};

export function applyAskPreset(params: {
  preset?: AskPreset;
  prompt: string;
  model?: string;
  crossReview?: boolean;
}): {
  prompt: string;
  model?: string;
  crossReview?: boolean;
} {
  if (!params.preset) {
    return {
      prompt: params.prompt,
      model: params.model,
      crossReview: params.crossReview,
    };
  }
  const prefix = PRESET_PROMPTS[params.preset];
  const model = params.preset === "vision_audit" && !params.model ? "Neon" : params.model;
  const crossReview =
    params.preset === "vision_audit"
      ? (params.crossReview ?? false)
      : params.crossReview ?? true;
  return {
    prompt: `${prefix}${params.prompt}`,
    model,
    crossReview,
  };
}
