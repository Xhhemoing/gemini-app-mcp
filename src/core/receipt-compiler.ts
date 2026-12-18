/**
 * Tail-First Prism MCKP Structured Receipt Compiler (strictly <= 3,072 UTF-8 Bytes).
 *
 * Enforces physical UTF-8 byte ceiling (so multi-byte CJK reports never breach 4KB
 * `EFF_NO_RAW_REPORT_FULL_READ` guards), partitions Zone 1 sub-slots so [REFUTE] never
 * starves [VERDICT] or [VERBATIM], and avoids partial-signature truncation by emitting
 * exact line-range pointers when a verbatim block exceeds its intact byte slot.
 */

export interface CompiledPrismReceipt {
  text: string;
  truncated: boolean;
  totalChars: number;
  utf8Bytes: number;
  verdict: string;
  refuteAlerts: string[];
  verbatimBlocks: string[];
  findings: Array<{ severity: string; anchor: string; summary: string }>;
  tableSlices: Array<{ startLine: number; endLine: number; rows: number; header: string }>;
}

const REFUTE_LINE_RE = /(?:\[REFUTE\]|⚠️\s*REFUTE\b|\bREFUTE\b.*?:)/i;
const FILE_ANCHOR_RE = /([A-Za-z0-9_./\\-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|json|html|css|sql)):(\d+)(?:-(\d+))?/;
const FINDING_ITEM_RE = /^(?:#{2,4}\s+|[-*]\s+|\d+\.\s+|\|\s*\*\*?P[012]|\*\*?\[?P[012])/i;
const SEVERITY_RE = /\b(P0|P1|P2)\b/i;

function utf8Len(str: string): number {
  return Buffer.byteLength(str, "utf8");
}

function safeUtf8Prefix(str: string, maxBytes: number): string {
  if (maxBytes <= 0 || !str) return "";
  if (utf8Len(str) <= maxBytes) return str;
  // Binary search character index whose UTF-8 byte length <= maxBytes without splitting surrogate pairs
  let lo = 0;
  let hi = Math.min(str.length, maxBytes);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (utf8Len(str.slice(0, mid)) <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  if (lo > 0) {
    const code = str.charCodeAt(lo - 1);
    if (code >= 0xd800 && code <= 0xdbff) lo -= 1;
  }
  return str.slice(0, lo);
}

function closeOpenCodeFence(text: string): string {
  let openChar = "";
  let openLen = 0;
  for (const line of text.split("\n")) {
    const m = line.match(/^[ \t]{0,3}(`{3,}|~{3,})/);
    if (!m) continue;
    const ch = m[1][0];
    const len = m[1].length;
    if (!openChar) {
      openChar = ch;
      openLen = len;
    } else if (ch === openChar && len >= openLen && /^[ \t]{0,3}(?:`{3,}|~{3,})[ \t]*$/.test(line)) {
      openChar = "";
      openLen = 0;
    }
  }
  return openChar ? `${text}\n${openChar.repeat(openLen)}` : text;
}

function extractVerdictSection(markdown: string): { label: string; body: string } {
  const headingRe =
    /(?:^|\n)(#{1,4}\s*(?:\[VERDICT\]|VERDICT|一锤定音|核心结论|最终裁决|终审裁决|Conclusion|Final\s+Verdict)[^\n]*)\n([\s\S]*?)(?=\n#{1,4}\s|$)/gi;
  const matches = Array.from(markdown.matchAll(headingRe));
  if (matches.length > 0) {
    const chosen = matches[0][1].includes("[VERDICT]") ? matches[0] : matches[matches.length - 1];
    const body = safeUtf8Prefix(chosen[2].trim(), 460);
    const label = /PASS\b/i.test(body) && !/FIX_BEFORE_COMMIT|P0|P1/i.test(body) ? "PASS" : "ACTIONABLE";
    return { label, body };
  }
  const paras = markdown
    .trim()
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  const tail = paras.length > 0 ? safeUtf8Prefix(paras[paras.length - 1], 360) : "";
  return { label: "SUMMARY", body: tail };
}

function extractVerbatimBlocksWithLines(
  markdown: string,
): Array<{ text: string; startLine: number; endLine: number }> {
  const out: Array<{ text: string; startLine: number; endLine: number }> = [];
  const verbSec = /(?:^|\n)#{2,4}\s*\[VERBATIM\][^\n]*\n([\s\S]*?)(?=\n#{2,4}\s|(?![\s\S]))/i.exec(markdown);
  if (verbSec?.[1]?.trim()) {
    const prefixLines = markdown.slice(0, verbSec.index).split(/\r?\n/).length;
    const body = verbSec[1].trim();
    const span = body.split(/\r?\n/).length;
    out.push({ text: body, startLine: prefixLines + 1, endLine: prefixLines + span + 1 });
    return out;
  }
  const codeRe = /```(?:ts|typescript|js|py|python|rust|sql|json)?\n([\s\S]{12,1200}?)```/g;
  let m: RegExpExecArray | null;
  while ((m = codeRe.exec(markdown)) !== null) {
    if (/(?:interface|type|function|def\s+|pub\s+fn|receipt\s*=|CREATE\s+TABLE)/i.test(m[1])) {
      const startLine = markdown.slice(0, m.index).split(/\r?\n/).length;
      const body = "```\n" + m[1].trim() + "\n```";
      out.push({ text: body, startLine, endLine: startLine + body.split(/\r?\n/).length });
      break;
    }
  }
  return out;
}

function scanTablesFindingsAndRefutes(markdown: string): {
  refuteAlerts: string[];
  findings: Array<{ severity: string; anchor: string; summary: string }>;
  tableSlices: Array<{ startLine: number; endLine: number; rows: number; header: string }>;
  conditionalLines: string[];
} {
  const lines = markdown.split(/\r?\n/);
  const refuteAlerts: string[] = [];
  const findings: Array<{ severity: string; anchor: string; summary: string }> = [];
  const tableSlices: Array<{ startLine: number; endLine: number; rows: number; header: string }> = [];
  const conditionalLines: string[] = [];

  let inFence = false;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^[ \t]{0,3}(?:`{3,}|~{3,})/.test(line)) {
      inFence = !inFence;
      i++;
      continue;
    }
    if (!inFence) {
      const trimmed = line.trim();
      if (trimmed && REFUTE_LINE_RE.test(trimmed) && refuteAlerts.length < 4) {
        refuteAlerts.push(safeUtf8Prefix(trimmed.replace(/^[-*]\s+/, ""), 220));
      }
      if (
        trimmed &&
        /(?:\bIF\b.*?(?:->|→|\bTHEN\b)|死阈值|死线\s*[:：]|翻转阈值)/i.test(trimmed) &&
        conditionalLines.length < 6
      ) {
        conditionalLines.push(safeUtf8Prefix(trimmed.replace(/^[-*]\s+/, ""), 200));
      }
      if (trimmed && FINDING_ITEM_RE.test(trimmed)) {
        const sm = SEVERITY_RE.exec(trimmed);
        if (sm && findings.length < 12) {
          const win = `${trimmed} ${lines[i + 1] ?? ""}`;
          const am = FILE_ANCHOR_RE.exec(win);
          findings.push({
            severity: sm[1].toUpperCase(),
            anchor: am ? `${am[1]}:${am[2]}` : "",
            summary: safeUtf8Prefix(trimmed.replace(/^#{2,4}\s+|^[-*]\s+|^\d+\.\s+/, ""), 180),
          });
        }
      }
      if (trimmed.startsWith("|") && i + 1 < lines.length && /^\s*\|[\s:-]+\|/.test(lines[i + 1])) {
        const startLine = i + 1;
        const header = safeUtf8Prefix(trimmed, 180);
        let j = i + 2;
        while (j < lines.length && lines[j].trim().startsWith("|")) j++;
        const endLine = j;
        tableSlices.push({
          startLine,
          endLine,
          rows: Math.max(0, endLine - startLine - 1),
          header,
        });
        i = j;
        continue;
      }
    }
    i++;
  }
  return { refuteAlerts, findings, tableSlices, conditionalLines };
}

function solveKnapsackBlocksBytes(
  candidates: Array<{ text: string; utility: number }>,
  budgetBytes: number,
): string[] {
  if (budgetBytes <= 32 || candidates.length === 0) return [];
  const step = 16;
  const capUnits = Math.max(1, Math.floor(budgetBytes / step));
  const items = candidates
    .map((c, idx) => ({
      idx,
      text: c.text,
      utility: c.utility,
      w: Math.max(1, Math.ceil((utf8Len(c.text) + 2) / step)),
    }))
    .filter((it) => it.w <= capUnits);
  if (items.length === 0) return [];

  const n = items.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(capUnits + 1).fill(0));
  for (let i = 1; i <= n; i++) {
    const it = items[i - 1];
    for (let w = 0; w <= capUnits; w++) {
      dp[i][w] = dp[i - 1][w];
      if (w >= it.w) {
        const cand = dp[i - 1][w - it.w] + it.utility;
        if (cand > dp[i][w]) dp[i][w] = cand;
      }
    }
  }
  const chosen: number[] = [];
  let rem = capUnits;
  for (let i = n; i >= 1; i--) {
    if (dp[i][rem] !== dp[i - 1][rem]) {
      chosen.push(i - 1);
      rem -= items[i - 1].w;
    }
  }
  chosen.reverse();
  return chosen.map((idx) => items[idx].text);
}

export function compileTailFirstPrismReceipt(
  markdown: string,
  opts: { maxChars?: number; savedFilePath?: string } = {},
): CompiledPrismReceipt {
  const totalChars = markdown.length;
  const totalBytes = utf8Len(markdown);
  // Enforce BOTH caller char cap AND physical 3,072 UTF-8 byte ceiling!
  const effectiveByteCap = Math.max(360, Math.min(opts.maxChars ?? 3000, 3072));
  const { label: verdictLabel, body: verdictBody } = extractVerdictSection(markdown);
  const verbatimEntries = extractVerbatimBlocksWithLines(markdown);
  const verbatimBlocks = verbatimEntries.map((v) => v.text);
  const { refuteAlerts, findings, tableSlices, conditionalLines } = scanTablesFindingsAndRefutes(markdown);

  if (totalBytes <= effectiveByteCap && totalChars <= (opts.maxChars ?? 3072)) {
    return {
      text: markdown,
      truncated: false,
      totalChars,
      utf8Bytes: totalBytes,
      verdict: verdictLabel,
      refuteAlerts,
      verbatimBlocks,
      findings,
      tableSlices,
    };
  }

  const footer = `\n\n...[Tail-First Prism Receipt <=3KB (${totalChars} chars / ${totalBytes}B)${opts.savedFilePath ? `; full saved: ${opts.savedFilePath}` : ""}]`;
  const fenceSlackBytes = 12;
  const bodyByteBudget = Math.max(200, effectiveByteCap - utf8Len(footer) - fenceSlackBytes);

  // Zone 1: Partitioned sub-slots so [REFUTE] can NEVER starve [VERDICT] or [VERBATIM]
  const zone1Parts: string[] = [];
  let zone1Bytes = 0;
  const addZone1Part = (header: string, content: string, subCapBytes: number) => {
    if (!content) return;
    const clipped = closeOpenCodeFence(safeUtf8Prefix(content, Math.max(64, subCapBytes - utf8Len(header) - 4)));
    const block = `${header}\n${clipped}`;
    const bLen = utf8Len(block);
    if (zone1Bytes + bLen + 2 <= Math.floor(bodyByteBudget * 0.68)) {
      zone1Parts.push(block);
      zone1Bytes += bLen + 2;
    }
  };

  if (verdictBody) {
    addZone1Part("### [VERDICT]", verdictBody, Math.min(440, Math.floor(bodyByteBudget * 0.28)));
  }
  if (refuteAlerts.length > 0) {
    addZone1Part(
      "### [REFUTE]",
      refuteAlerts.map((r) => `- ${r}`).join("\n"),
      Math.min(360, Math.floor(bodyByteBudget * 0.22)),
    );
  }
  if (verbatimEntries.length > 0) {
    const v0 = verbatimEntries[0];
    const vCap = Math.min(520, Math.floor(bodyByteBudget * 0.28));
    // Never mangle a verbatim signature mid-token: if intact block doesn't fit, emit exact line-slice pointer!
    if (utf8Len(v0.text) + 18 <= vCap) {
      zone1Parts.push(`### [VERBATIM]\n${v0.text}`);
      zone1Bytes += utf8Len(`### [VERBATIM]\n${v0.text}`) + 2;
    } else {
      const ptr = `### [VERBATIM POINTER]\nExact block exceeds inline verbatim budget; slice lines L${v0.startLine}-L${v0.endLine}${opts.savedFilePath ? ` of ${opts.savedFilePath}` : ""}.`;
      zone1Parts.push(ptr);
      zone1Bytes += utf8Len(ptr) + 2;
    }
  }

  // Zone 2: Exact MCKP DP in UTF-8 bytes
  const zone2ByteBudget = Math.max(48, bodyByteBudget - zone1Bytes);
  const candidates: Array<{ text: string; utility: number }> = [];

  const p0p1 = findings.filter((f) => f.severity === "P0" || f.severity === "P1").slice(0, 8);
  if (p0p1.length > 0) {
    candidates.push({
      utility: 120,
      text: `### [P0/P1 FINDINGS]\n${p0p1.map((f) => `- [${f.severity}] ${f.anchor ? `${f.anchor} ` : ""}${f.summary}`).join("\n")}`,
    });
  }
  if (conditionalLines.length > 0) {
    candidates.push({
      utility: 95,
      text: `### [CONDITIONS & THRESHOLDS]\n${conditionalLines.map((c) => `- ${c}`).join("\n")}`,
    });
  }
  if (tableSlices.length > 0) {
    candidates.push({
      utility: 80,
      text: `### [VIRTUAL TABLE SLICES]\n${tableSlices
        .slice(0, 4)
        .map((t) => `- L${t.startLine}-L${t.endLine} (${t.rows} rows): ${t.header}`)
        .join("\n")}`,
    });
  }
  const leadPreview = safeUtf8Prefix(markdown.trim(), Math.min(540, Math.floor(zone2ByteBudget * 0.6))).trim();
  if (leadPreview) {
    candidates.push({
      utility: 55,
      text: `### [LEAD CONTEXT]\n${closeOpenCodeFence(leadPreview)}`,
    });
  }

  const packedZone2 = solveKnapsackBlocksBytes(candidates, zone2ByteBudget);
  let assembled = [...zone1Parts, ...packedZone2].join("\n\n").trim();
  if (!assembled) {
    assembled = closeOpenCodeFence(safeUtf8Prefix(markdown, bodyByteBudget));
  } else if (utf8Len(assembled) > bodyByteBudget) {
    assembled = closeOpenCodeFence(safeUtf8Prefix(assembled, bodyByteBudget));
  }

  let finalOut = `${assembled}${footer}`;
  if (opts.maxChars && finalOut.length > opts.maxChars) {
    const charBodyCap = Math.max(64, opts.maxChars - footer.length - 8);
    finalOut = `${closeOpenCodeFence(assembled.slice(0, charBodyCap))}${footer}`;
  }
  if (utf8Len(finalOut) > effectiveByteCap) {
    finalOut = `${closeOpenCodeFence(safeUtf8Prefix(assembled, Math.max(64, effectiveByteCap - utf8Len(footer) - 8)))}${footer}`;
  }

  return {
    text: finalOut,
    truncated: true,
    totalChars,
    utf8Bytes: utf8Len(finalOut),
    verdict: verdictLabel,
    refuteAlerts,
    verbatimBlocks,
    findings,
    tableSlices,
  };
}
