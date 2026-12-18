function getJspbField(container, index) {
  if (!Array.isArray(container) || container.length === 0) return null;
  let value = index >= 0 && index < container.length ? container[index] : null;
  const isEmpty =
    value == null ||
    (Array.isArray(value) && value.length === 0) ||
    (typeof value === "object" && !Array.isArray(value));
  if (isEmpty) {
    const tail = container[container.length - 1];
    if (tail && typeof tail === "object" && !Array.isArray(tail)) {
      value = tail[String(index + 1)] ?? null;
    } else {
      value = null;
    }
  }
  if (value == null || (Array.isArray(value) && value.length === 0)) return null;
  return value;
}

function extractDomainSafe(rawUrl) {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./i, "");
  } catch {
    return "";
  }
}

export function extractRichSourcesFromCandidate(candidate) {
  const richBlock = candidate?.[12];
  const groups = getJspbField(richBlock, 43);
  if (!Array.isArray(groups)) return [];
  const byId = new Map();
  for (const group of groups) {
    const marker = group?.[0]?.[0];
    const entries = group?.[1];
    if (typeof marker !== "string" || !Array.isArray(entries)) continue;
    const bracket = marker.match(/\[cite:\s*([\d,\s]+)\]/);
    const nums = (bracket ? bracket[1] : marker).match(/\d+/g) || [];
    for (let i = 0; i < Math.min(nums.length, entries.length); i++) {
      const id = Number.parseInt(nums[i], 10);
      if (byId.has(id)) continue;
      const meta = entries[i]?.[3]?.[0];
      const url = typeof meta?.[1] === "string" ? meta[1].trim() : "";
      if (!/^https?:\/\//i.test(url)) continue;
      const title = typeof meta?.[2] === "string" && meta[2].trim() ? meta[2].trim() : extractDomainSafe(url) || url;
      byId.set(id, { id, title, url, domain: extractDomainSafe(url) });
    }
  }
  const seenUrls = new Set();
  const ordered = [];
  for (const [, src] of Array.from(byId.entries()).sort((a, b) => a[0] - b[0])) {
    if (seenUrls.has(src.url)) continue;
    seenUrls.add(src.url);
    ordered.push({ title: src.title, url: src.url, domain: src.domain });
  }
  return ordered;
}

export function extractRichGeneratedImagesFromCandidate(candidate) {
  const richBlock = candidate?.[12];
  const genContainer = getJspbField(richBlock, 7);
  const items = Array.isArray(genContainer?.[0]) ? genContainer[0] : [];
  const out = [];
  const seen = new Set();
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const url = item?.[0]?.[3]?.[3];
    if (typeof url !== "string" || !/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);
    const alt = typeof item?.[0]?.[3]?.[2] === "string" ? item[0][3][2] : "";
    const imageId = typeof item?.[1]?.[0] === "string" ? item[1][0] : "";
    out.push({ url, alt, imageId });
  }
  return out;
}

export function extractDeepResearchPlanFromCandidate(candidate) {
  if (!Array.isArray(candidate)) return null;
  const richBlock = candidate[12];
  // Location A: candidate[12] field 56 (AHd directly, per U1d)
  let ahd = getJspbField(richBlock, 55);
  if (!Array.isArray(ahd)) ahd = null;
  // Location B: candidate[12] field 28 (zHd) -> field 1 (AHd)
  if (!ahd) {
    const zhd = getJspbField(richBlock, 27);
    if (Array.isArray(zhd?.[0])) ahd = zhd[0];
  }
  // Location C: candidate field 56 (AHd)
  if (!ahd) {
    const direct = getJspbField(candidate, 55);
    if (Array.isArray(direct)) ahd = direct;
  }
  // Location D: scan attachment wrapper list inside richBlock (_.uI oneof field 28 -> zHd[0])
  if (!ahd && Array.isArray(richBlock)) {
    for (let i = 0; i < richBlock.length && !ahd; i++) {
      const slot = richBlock[i];
      if (!Array.isArray(slot)) continue;
      for (const item of slot) {
        if (!Array.isArray(item)) continue;
        const zhd = getJspbField(item, 27);
        if (Array.isArray(zhd?.[0])) {
          ahd = zhd[0];
          break;
        }
      }
    }
  }
  if (!Array.isArray(ahd)) {
    // Fallback: if Google emits the canonical deep_research_confirmation_content placeholder without parsed AHd
    const textJoined = Array.isArray(candidate[1]) ? candidate[1].filter((t) => typeof t === "string").join("\n") : "";
    if (/googleusercontent\.com\/deep_research_confirmation_content\/\d+/i.test(textJoined)) {
      return {
        title: "Deep Research Plan",
        steps: [],
        confirmLabel: "Start research",
        confirmQuery: "Start research",
      };
    }
    return null;
  }

  const title = typeof ahd[0] === "string" ? ahd[0].trim() : "";
  const rawSteps = Array.isArray(ahd[1]) ? ahd[1] : [];
  const steps = [];
  for (const s of rawSteps) {
    if (!Array.isArray(s)) continue;
    const displayName = typeof s[1] === "string" ? s[1].trim() : "";
    const description = typeof s[2] === "string" ? s[2].trim() : "";
    if (displayName || description) {
      steps.push({
        type: typeof s[0] === "number" ? s[0] : 0,
        displayName,
        description,
      });
    }
  }
  const timeEstimation = typeof ahd[2] === "string" ? ahd[2].trim() : "";
  const confirmRaw = Array.isArray(ahd[3]) ? ahd[3] : null;
  const confirmLabel = typeof confirmRaw?.[0] === "string" ? confirmRaw[0].trim() : "";
  const confirmAction = Array.isArray(confirmRaw?.[1]) ? confirmRaw[1] : null;
  const confirmQuery =
    (typeof confirmAction?.[3] === "string" && confirmAction[3].trim()) ||
    confirmLabel ||
    "";
  if (!confirmLabel && !confirmQuery && steps.length === 0) return null;

  return {
    title,
    steps,
    ...(timeEstimation ? { timeEstimation } : {}),
    confirmLabel: confirmLabel || "Start research",
    confirmQuery: confirmQuery || "Start research",
  };
}

export function formatResearchPlanMarkdown(plan, fallbackText = "") {
  if (!plan) return fallbackText;
  const lines = [];
  if (plan.title) lines.push(`## ${plan.title}`);
  if (plan.steps && plan.steps.length > 0) {
    plan.steps.forEach((step, idx) => {
      const head = step.displayName ? `**${step.displayName}**` : `Step ${idx + 1}`;
      const body = step.description ? `: ${step.description}` : "";
      lines.push(`${idx + 1}. ${head}${body}`);
    });
  }
  if (plan.timeEstimation) {
    lines.push("", `_${plan.timeEstimation}_`);
  }
  const formatted = lines.join("\n").trim();
  return formatted || fallbackText;
}

function extractUrlsFromDeepNested(node, out, seen, depth = 0) {
  if (depth > 8 || !node || out.length >= 40) return;
  if (Array.isArray(node)) {
    // Check common [url, title] or [_, url, title] shapes used by Deep Research URL_SOURCE
    for (let i = 0; i < node.length; i++) {
      const v = node[i];
      if (typeof v === "string" && /^https?:\/\//i.test(v)) {
        const cleanUrl = v.trim();
        if (!seen.has(cleanUrl) && !/(?:^|\.)googleusercontent\.com$/i.test(extractDomainSafe(cleanUrl))) {
          const maybeTitle =
            (typeof node[i + 1] === "string" && node[i + 1].trim() && !/^https?:\/\//i.test(node[i + 1])
              ? node[i + 1].trim()
              : typeof node[i - 1] === "string" && node[i - 1].trim() && !/^https?:\/\//i.test(node[i - 1])
                ? node[i - 1].trim()
                : extractDomainSafe(cleanUrl)) || cleanUrl;
          seen.add(cleanUrl);
          out.push({ title: maybeTitle, url: cleanUrl, domain: extractDomainSafe(cleanUrl) });
        }
      } else if (v && typeof v === "object") {
        extractUrlsFromDeepNested(v, out, seen, depth + 1);
      }
    }
  } else if (typeof node === "object") {
    for (const v of Object.values(node)) {
      if (v && typeof v === "object") extractUrlsFromDeepNested(v, out, seen, depth + 1);
    }
  }
}

export function extractArtifactFromUu(u) {
  if (!Array.isArray(u)) return null;
  const artifactId = typeof u[0] === "string" ? u[0].trim() : "";
  const title = typeof u[2] === "string" ? u[2].trim() : "";
  const fallbackText = typeof u[4] === "string" ? u[4] : "";
  const typeNum = typeof u[10] === "number" ? u[10] : 0;

  const docImmersive = getJspbField(u, 13); // field 14: _.JId [text, attachments, structuredContent, _, language]
  const codeImmersive = getJspbField(u, 14); // field 15: EId [code, language, ...]
  const drImmersive = getJspbField(u, 17); // field 18: _.QId [text, attachments, language, structuredContent]

  let kind = "unknown";
  let text = "";
  let language = "";
  const sources = [];
  const seenUrls = new Set();

  if (Array.isArray(drImmersive)) {
    kind = "deep_research";
    text = typeof drImmersive[0] === "string" ? drImmersive[0] : fallbackText;
    language = typeof drImmersive[2] === "string" ? drImmersive[2].trim() : "";
    if (drImmersive[1]) extractUrlsFromDeepNested(drImmersive[1], sources, seenUrls);
  } else if (Array.isArray(codeImmersive)) {
    kind = "code";
    text = typeof codeImmersive[0] === "string" ? codeImmersive[0] : fallbackText;
    language = typeof codeImmersive[1] === "string" ? codeImmersive[1].trim() : "";
  } else if (Array.isArray(docImmersive)) {
    kind = "doc";
    text = typeof docImmersive[0] === "string" ? docImmersive[0] : fallbackText;
    language = typeof docImmersive[4] === "string" ? docImmersive[4].trim() : "";
    if (docImmersive[1]) extractUrlsFromDeepNested(docImmersive[1], sources, seenUrls);
  } else {
    if (typeNum === 3) kind = "deep_research";
    else if (typeNum === 2) kind = "code";
    else if (typeNum === 1) kind = "doc";
    text = fallbackText;
    if (u[5]) extractUrlsFromDeepNested(u[5], sources, seenUrls);
  }

  if (!artifactId && !title && !text) return null;
  return {
    ...(artifactId ? { artifactId } : {}),
    kind,
    title: title || (kind === "deep_research" ? "Deep Research Report" : "Canvas"),
    text,
    ...(language ? { language } : {}),
    ...(sources.length > 0 ? { sources } : {}),
  };
}

export function extractArtifactsFromCandidate(candidate) {
  if (!Array.isArray(candidate)) return [];
  const out = [];
  const seen = new Set();
  for (const fieldIdx of [30, 41]) {
    const arr = getJspbField(candidate, fieldIdx);
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      const parsed = extractArtifactFromUu(item);
      if (!parsed) continue;
      const key = parsed.artifactId || `${parsed.kind}:${parsed.title}:${parsed.text.length}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(parsed);
    }
  }
  return out;
}
