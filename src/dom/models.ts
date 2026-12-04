import type { Locator, Page } from "playwright";
import { combinedSelector, SELECTORS } from "../browser/selectors.js";
import type { ModelOption } from "../types.js";

interface IndexedModelOption extends ModelOption {
  domIndex: number;
}

async function findVisibleTrigger(page: Page): Promise<Locator | null> {
  for (const selector of SELECTORS.modelSwitcherTrigger) {
    const loc = page.locator(
      selector + ":not(:is(bard-sidenav, conversations-list, side-navigation-content) *):visible",
    ).first();
    if (await loc.isVisible().catch(() => false)) {
      return loc;
    }
  }
  return null;
}

async function openModelMenu(page: Page): Promise<{ trigger: Locator; overlay: Locator }> {
  const trigger = await findVisibleTrigger(page);
  if (!trigger) {
    throw new Error("Model switcher button was not found on the current Gemini page.");
  }

  await trigger.click();

  const overlays = page.locator(combinedSelector(SELECTORS.modelMenuOverlay));
  const deadline = Date.now() + 4_000;
  while (Date.now() < deadline) {
    for (const overlay of await overlays.all()) {
      const options = await readIndexedModelOptions(overlay).catch(() => []);
      if (options.length > 0) return { trigger, overlay };
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  throw new Error("Model switcher menu overlay did not open.");
}

async function closeModelMenu(page: Page, overlay: Locator): Promise<void> {
  await page.keyboard.press("Escape").catch(() => {});
  await overlay.waitFor({ state: "hidden", timeout: 2_000 }).catch(() => {});
}

async function readIndexedModelOptions(overlay: Locator): Promise<IndexedModelOption[]> {
  const itemSel = combinedSelector(SELECTORS.modelMenuItem);
  return overlay.evaluate((container, sel) => {
    const items = Array.from(container.querySelectorAll(sel));
    const options: Array<{
      domIndex: number;
      label: string;
      description?: string;
      selected: boolean;
      disabled: boolean;
    }> = [];

    items.forEach((el, domIndex) => {
      const style = window.getComputedStyle(el);
      if (el.getClientRects().length === 0 || style.visibility === "hidden" || style.opacity === "0") {
        return;
      }

      const lines = (el.textContent || "")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      if (lines.length === 0) return;

      const titleEl =
        el.querySelector("[data-test-id='model-name']") ||
        el.querySelector(".mode-title, .model-title, strong, h3");
      const descEl =
        el.querySelector("[data-test-id='model-description']") ||
        el.querySelector(".mode-description, .model-description, small");

      const label = (titleEl?.textContent || lines[0]).replace(/\s+/g, " ").trim();
      const descriptionRaw =
        descEl?.textContent?.replace(/\s+/g, " ").trim() ||
        (lines.length > 1 ? lines.slice(1).join(" ") : undefined);

      const selected =
        el.getAttribute("aria-checked") === "true" ||
        el.getAttribute("aria-selected") === "true" ||
        el.classList.contains("is-selected") ||
        el.classList.contains("selected") ||
        Boolean(el.querySelector('[data-mat-icon-name="check"], [data-test-id="selected-icon"]'));

      const disabled =
        el.getAttribute("aria-disabled") === "true" ||
        (el as HTMLButtonElement).disabled === true ||
        el.classList.contains("disabled");

      options.push({
        domIndex,
        label,
        ...(descriptionRaw ? { description: descriptionRaw } : {}),
        selected,
        disabled,
      });
    });

    return options;
  }, itemSel, { timeout: 250 });
}

export async function listModels(page: Page): Promise<{
  currentModel: string | null;
  models: ModelOption[];
}> {
  const { trigger, overlay } = await openModelMenu(page);
  try {
    const triggerLabel = (await trigger.innerText().catch(() => ""))
      .replace(/\s+/g, " ")
      .trim();
    const indexed = await readIndexedModelOptions(overlay);
    const models: ModelOption[] = indexed.map(({ domIndex: _idx, ...opt }) => opt);
    const selectedFromMenu = models.find((m) => m.selected)?.label ?? null;
    return {
      currentModel: selectedFromMenu || triggerLabel || null,
      models,
    };
  } finally {
    await closeModelMenu(page, overlay);
  }
}

const MODEL_ALIASES: Record<string, string[]> = {
  "gemini-4-carbon": ["carbon", "code & complex work"],
  "4-carbon": ["carbon", "code & complex work"],
  "4 carbon": ["carbon", "code & complex work"],
  "gemini-4-argon": ["carbon", "argon", "code & complex work"],
  "4-argon": ["carbon", "argon", "code & complex work"],
  "4 argon": ["carbon", "argon", "code & complex work"],
  argon: ["carbon", "argon", "code & complex work"],
  "gemini-4-neon": ["neon", "deeper analysis"],
  "4-neon": ["neon", "deeper analysis"],
  "4 neon": ["neon", "deeper analysis"],
  "gemini-3.1-pro": ["neon", "deeper analysis", "pro"],
  "3.1-pro": ["neon", "deeper analysis", "pro"],
  "gemini-4-hydrogen": ["hydrogen", "everyday help"],
  "4-hydrogen": ["hydrogen", "everyday help"],
  "4 hydrogen": ["hydrogen", "everyday help"],
  "gemini-3.6-flash": ["hydrogen", "everyday help", "fast"],
  "gemini-auto": ["auto"],
};

export function resolveModelQueryCandidates(requestedModel: string): string[] {
  const raw = requestedModel.trim().toLowerCase();
  if (!raw) return [];
  const stripped = raw.replace(
    /-(?:thinking(?:-(?:high|medium|low))?|high|medium|low|xhigh)$/i,
    "",
  );
  const aliasTerms = MODEL_ALIASES[raw] ?? MODEL_ALIASES[stripped] ?? [];
  return Array.from(new Set([raw, ...(stripped !== raw ? [stripped] : []), ...aliasTerms]));
}

export async function selectModel(
  page: Page,
  requestedModel: string,
): Promise<{ previousModel: string | null; selectedModel: string }> {
  const query = requestedModel.trim().toLowerCase();
  if (!query) {
    throw new Error("Model name must be a non-empty string.");
  }
  const queryCandidates = resolveModelQueryCandidates(requestedModel);

  const { trigger, overlay } = await openModelMenu(page);
  const previousModel =
    (await trigger.innerText().catch(() => "")).replace(/\s+/g, " ").trim() || null;

  const options = await readIndexedModelOptions(overlay);
  const exactMatches = options.filter((opt) => opt.label.toLowerCase() === query);

  const directPartial =
    exactMatches.length > 0
      ? exactMatches
      : options.filter(
          (opt) =>
            opt.label.toLowerCase().includes(query) ||
            (opt.description?.toLowerCase().includes(query) ?? false),
        );

  const partialMatches =
    directPartial.length > 0
      ? directPartial
      : options.filter((opt) => {
          const hay = `${opt.label} ${opt.description ?? ""}`.toLowerCase();
          return queryCandidates.some((c) => hay.includes(c));
        });

  if (partialMatches.length === 0) {
    await closeModelMenu(page, overlay);
    const available = options.map((o) => o.label).join(", ");
    throw new Error(
      `Model "${requestedModel}" not found. Available models: ${available || "(none detected)"}`,
    );
  }

  if (partialMatches.length > 1) {
    await closeModelMenu(page, overlay);
    const ambiguous = partialMatches.map((m) => m.label).join(", ");
    throw new Error(
      `Model "${requestedModel}" matched multiple options (${ambiguous}). Please specify a more exact name.`,
    );
  }

  const match = partialMatches[0];
  if (match.disabled) {
    await closeModelMenu(page, overlay);
    throw new Error(`Model "${match.label}" is currently disabled/unavailable in Gemini App.`);
  }

  if (match.selected) {
    await closeModelMenu(page, overlay);
    return {
      previousModel,
      selectedModel: match.label,
    };
  }

  // Use the exact unfiltered DOM index so hidden/empty items never shift the click target
  const itemLocator = overlay
    .locator(combinedSelector(SELECTORS.modelMenuItem))
    .nth(match.domIndex);
  await itemLocator.click();
  await overlay.waitFor({ state: "hidden", timeout: 3_000 }).catch(() => {});

  // Confirm the active model updated via trigger text (or re-checked menu state)
  const expectedLower = match.label.toLowerCase();
  let confirmed = false;
  const confirmDeadline = Date.now() + 2_500;
  while (Date.now() < confirmDeadline) {
    const currentTriggerText = (await trigger.innerText().catch(() => ""))
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
    const strippedTriggerText = currentTriggerText.replace(/^gemini\s*/, "").trim();
    for (const candidate of [currentTriggerText, strippedTriggerText]) {
      if (
        candidate.length >= 2 &&
        (candidate === expectedLower ||
          candidate.includes(expectedLower) ||
          expectedLower.includes(candidate))
      ) {
        confirmed = true;
        break;
      }
    }
    if (confirmed) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  if (!confirmed) {
    // Fallback confirmation: inspect menu aria-checked once
    const { overlay: verifyOverlay } = await openModelMenu(page);
    try {
      const refreshed = await readIndexedModelOptions(verifyOverlay);
      confirmed = refreshed.some(
        (opt) => opt.label.toLowerCase() === expectedLower && opt.selected,
      );
    } finally {
      await closeModelMenu(page, verifyOverlay);
    }
  }

  if (!confirmed) {
    throw new Error(
      `Clicked model "${match.label}", but Gemini App did not confirm the selection.`,
    );
  }

  return {
    previousModel,
    selectedModel: match.label,
  };
}
