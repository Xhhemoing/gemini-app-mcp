import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { expect, it, vi } from "vitest";
import { JobManager } from "../src/core/job-manager.js";
import { SessionStore } from "../src/core/session-store.js";
import type { GeminiDriver } from "../src/drivers/types.js";
import { registerChatTools } from "../src/tools/chat.js";
import type { SessionSnapshot } from "../src/types.js";

// Fixtures declare their matching selectors and visibility without launching Chrome.
class FixtureElement {
  children: FixtureElement[] = [];
  visible = true;
  classList = { contains: () => false };
  click = vi.fn();
  files: unknown = null;
  dispatchEvent = vi.fn(() => true);

  constructor(
    readonly selectors: string[],
    private ownText = "",
    readonly attrs: Record<string, string> = {},
    public parentElement?: FixtureElement,
  ) {
    parentElement?.children.push(this);
  }

  get textContent(): string {
    return [this.ownText, ...this.children.map((c) => c.textContent)].filter(Boolean).join(" ");
  }
  set textContent(val: string) {
    this.ownText = val;
    this.children = [];
  }
  get innerText(): string { return this.textContent; }
  get innerHTML(): string { return `<p>${this.textContent}</p>`; }

  isConnected = true;
  focus = vi.fn();
  getAttribute(name: string) { return this.attrs[name] ?? null; }
  setAttribute(name: string, val: string) { this.attrs[name] = val; }
  removeAttribute(name: string) { delete this.attrs[name]; }
  getClientRects() { return { length: this.visible ? 1 : 0 }; }
  getBoundingClientRect() { return { width: 20, height: 20 }; }
  matches(selectors: string): boolean {
    return selectors.split(", ").some((s) => this.selectors.includes(s));
  }
  remove(): void {
    this.isConnected = false;
    if (this.parentElement) {
      this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
    }
  }
  cloneNode(deep = false): FixtureElement {
    const copy = new FixtureElement([...this.selectors], this.ownText, { ...this.attrs });
    copy.visible = this.visible;
    if (deep) {
      for (const child of this.children) {
        const childCopy = child.cloneNode(true);
        childCopy.parentElement = copy;
        copy.children.push(childCopy);
      }
    }
    return copy;
  }
  contains(element: FixtureElement): boolean {
    return element === this || this.children.some((child) => child.contains(element));
  }
  closest(selectors: string): FixtureElement | null {
    if (selectors.split(", ").some((selector) => this.selectors.includes(selector))) return this;
    return this.parentElement?.closest(selectors) ?? null;
  }

  querySelectorAll(selectors: string): FixtureElement[] {
    const matches = selectors.split(", ");
    return this.children.flatMap((child) => [
      ...(!matches.some((selector) => child.selectors.includes(selector)) ? [] : [child]),
      ...child.querySelectorAll(selectors),
    ]);
  }

  querySelector(selectors: string) { return this.querySelectorAll(selectors)[0] ?? null; }
}

async function contentFixture() {
  const body = new FixtureElement([]);
  const location = {
    href: "https://gemini.google.com/app",
    origin: "https://gemini.google.com",
    pathname: "/app",
    hostname: "gemini.google.com",
  };
  const escape = vi.fn();
  let time = 0;
  class MockDataTransfer {
    private list: Array<{ name: string; type: string }> = [];
    private data = new Map<string, string>();
    items = { add: (file: { name: string; type: string }) => this.list.push(file) };
    setData(type: string, val: string) { this.data.set(type, val); }
    getData(type: string) { return this.data.get(type) ?? ""; }
    get files() { return [...this.list]; }
  }
  class MockFile {
    constructor(readonly parts: unknown[], readonly name: string, readonly opts: { type?: string } = {}) {}
    get type() { return this.opts.type ?? ""; }
  }
  const context = vm.createContext({
    document: {
      body, hidden: true,
      documentElement: new FixtureElement([]),
      querySelectorAll: body.querySelectorAll.bind(body),
      querySelector: body.querySelector.bind(body),
      dispatchEvent: escape,
      createElement: (tag: string) => new FixtureElement([tag]),
    },
    window: { location, dispatchEvent() {}, getComputedStyle: () => ({}) },
    chrome: { runtime: { sendMessage({ ms }: { ms: number }, done: () => void) {
      time += ms;
      done();
    } } },
    Date: { now: () => time },
    atob: (b64: string) => Buffer.from(b64, "base64").toString("binary"),
    DataTransfer: MockDataTransfer,
    ClipboardEvent: class {
      readonly clipboardData: unknown;
      constructor(readonly type: string, init?: { clipboardData?: unknown }) {
        this.clipboardData = init?.clipboardData;
      }
    },
    File: MockFile,
    Event: class { constructor(readonly type: string) {} },
    URL, performance, CustomEvent, KeyboardEvent: class {},
    MutationObserver: class { observe() {} disconnect() {} },
  });
  vm.runInContext(await readFile("extension/content.js", "utf8"), context);
  return {
    body, location, escape,
    dispatch: context.window.__geminiMcpContentApi.dispatchAction as
      (message: Record<string, unknown>) => Promise<unknown>,
  };
}

it.each([
  ["deep_research", "Deep research", true],
  ["create_image", "Create image", false],
])("selects %s through Upload & tools", async (feature, label, useSubmenu) => {
  const { body, dispatch } = await contentFixture();
  const trigger = new FixtureElement(["simplified-input-menu button"], "", {
    "aria-label": "Upload & tools",
  }, body);
  trigger.click.mockImplementation(() => {
    const top = new FixtureElement(["gem-popover"], "", {}, body);
    top.visible = false; // Custom element <gem-popover> often has 0x0 box while child items are visible
    if (useSubmenu) {
      const more = new FixtureElement(["gem-menu-item", '[role="menuitem"]'], "More tools", {}, top);
      more.click.mockImplementation(() => {
        const submenu = new FixtureElement(["gem-popover"], "", {}, body);
        submenu.visible = false;
        new FixtureElement(["gem-menu-item", '[role="menuitemcheckbox"]'], label, {}, submenu)
          .click.mockImplementation(selected);
      });
    } else {
      new FixtureElement(["gem-menu-item", '[role="menuitemcheckbox"]'], label, {}, top)
        .click.mockImplementation(selected);
    }
  });
  const selected = vi.fn();
  await expect(dispatch({ action: "set_feature", feature })).resolves.toEqual({ feature, activated: true });
  expect(selected).toHaveBeenCalledOnce();
});

it("keeps a matching active tool and clears it before switching or returning to default", async () => {
  const { body, dispatch } = await contentFixture();
  const active = new FixtureElement(['[data-test-id="deselect-drawer-item-gem-button"]'], "", {}, body);
  const deselect = new FixtureElement(['[data-test-id="deselect-drawer-item-gem-button"] button'],
    "", { "aria-label": "Deselect Deep research" }, active);
  deselect.click.mockImplementation(() => { deselect.visible = active.visible = false; });
  const image = new FixtureElement(["toolbox-drawer button"], "Create image", {}, body);
  image.click.mockImplementation(() => {
    expect(deselect.visible).toBe(false);
    active.visible = deselect.visible = true;
    deselect.attrs["aria-label"] = "Deselect Create image";
  });
  await expect(dispatch({ action: "set_feature", feature: "deep_research" })).resolves.toMatchObject({ activated: true });
  expect(deselect.click).not.toHaveBeenCalled();
  await expect(dispatch({ action: "set_feature", feature: "create_image" })).resolves.toMatchObject({ activated: true });
  expect(image.click).toHaveBeenCalledOnce();
  await expect(dispatch({ action: "set_feature", feature: "default" })).resolves.toEqual({
    feature: "default", activated: true,
  });
  expect(deselect.click).toHaveBeenCalledTimes(2);
  expect(active.click).not.toHaveBeenCalled();
});

it("leaves a pressed direct composer tool active", async () => {
  const { body, dispatch } = await contentFixture();
  const canvas = new FixtureElement(["#composer-area button"], "Canvas", {
    "aria-pressed": "true",
  }, body);
  await expect(dispatch({ action: "set_feature", feature: "canvas" })).resolves.toEqual({
    feature: "canvas", activated: true,
  });
  expect(canvas.click).not.toHaveBeenCalled();
});

it("lists and selects modes while a conversation More menu remains open", async () => {
  const { body, dispatch } = await contentFixture();
  const sidebar = new FixtureElement(["bard-sidenav"], "", {}, body);
  const more = new FixtureElement(
    ['button[aria-haspopup="menu"]', '[data-test-id="bard-mode-menu-button"]'], "More", {}, sidebar,
  );
  const actions = new FixtureElement(['.cdk-overlay-container [role="menu"]'], "", {}, body);
  const actionItems = ["Pin", "Rename", "Delete"].map(
    (label) => new FixtureElement(['[role="menuitem"]'], label, {}, actions),
  );
  const trigger = new FixtureElement(['[data-test-id="bard-mode-menu-button"]'], "Pro", {}, body);
  const panel = new FixtureElement([".mode-menu-panel", '.cdk-overlay-container [role="menu"]'], "", {}, body);
  const fast = new FixtureElement(['[data-test-id^="bard-mode-option-"]'], "Fast", {
    "data-test-id": "bard-mode-option-hydrogen",
  }, panel);
  panel.visible = fast.visible = false;
  trigger.click.mockImplementation(() => {
    panel.visible = fast.visible = !panel.visible;
    trigger.attrs["aria-expanded"] = String(panel.visible);
  });
  fast.click.mockImplementation(() => {
    trigger.textContent = "Fast";
    trigger.attrs["aria-expanded"] = "false";
    panel.visible = fast.visible = false;
  });

  await expect(dispatch({ action: "list_models" })).resolves.toMatchObject({
    models: [{ label: "Fast" }],
  });
  await expect(dispatch({ action: "select_model", model: "Fast" })).resolves.toEqual({
    previousModel: "Pro", selectedModel: "Fast",
  });
  expect(more.click).not.toHaveBeenCalled();
  expect(fast.click).toHaveBeenCalledOnce();
  for (const item of actionItems) expect(item.click).not.toHaveBeenCalled();
});

it("toggles Temporary Chat on a fresh composer without resetting the selected model", async () => {
  const { body, dispatch } = await contentFixture();
  new FixtureElement(['rich-textarea div.ql-editor[contenteditable="true"]'], "", {}, body);
  const newChat = new FixtureElement(['[data-test-id="new-chat-button"]'], "", {}, body);
  const temp = new FixtureElement(['[data-test-id="temp-chat-button"]'], "", {}, body);
  temp.visible = false;
  const sidebar = new FixtureElement(['[data-test-id="side-nav-menu-button"]'], "", {}, body);
  sidebar.click.mockImplementation(() => { temp.visible = !temp.visible; });
  const banner = new FixtureElement([".chat-history.temporary-chat"], "", {}, body);
  banner.visible = false;
  temp.click.mockImplementation(() => { banner.visible = true; });

  await expect(dispatch({ action: "start_new_chat", temporary: true })).resolves.toEqual({
    temporaryActive: true,
  });
  expect(newChat.click).not.toHaveBeenCalled();
  expect(temp.click).toHaveBeenCalledOnce();
  expect(sidebar.click).toHaveBeenCalledTimes(2);
});

it("turns off Temporary Chat when New chat leaves it active", async () => {
  const { body, dispatch } = await contentFixture();
  new FixtureElement(['rich-textarea div.ql-editor[contenteditable="true"]'], "", {}, body);
  const newChat = new FixtureElement(['[data-test-id="new-chat-button"]'], "", {}, body);
  const temp = new FixtureElement(['[data-test-id="temp-chat-button"]'], "", {
    "aria-label": "Turn off temporary chat",
  }, body);
  temp.click.mockImplementation(() => { temp.attrs["aria-label"] = "Turn on temporary chat"; });
  await expect(dispatch({ action: "start_new_chat", temporary: false })).resolves.toEqual({
    temporaryActive: false,
  });
  expect(newChat.click).toHaveBeenCalledOnce();
  expect(temp.click).toHaveBeenCalledOnce();
});

function chatDriver(conversationId: string | null) {
  const calls: string[] = [];
  const session: SessionSnapshot = {
    status: "ready", url: "https://gemini.google.com/app", conversationId,
    title: "Gemini", currentModel: "Pro", connectionMode: "extension",
  };
  const driver = {
    config: {},
    ensureReady: async () => {},
    inspectSession: async () => session,
    startNewChat: async ({ temporary }: { temporary: boolean }) => {
      calls.push(temporary ? "temporary chat" : "regular chat");
      session.temporaryActive = temporary;
      session.conversationId = null;
      return { temporaryActive: temporary };
    },
    selectModel: async (model: string) => {
      calls.push(model);
      return { selectedModel: model };
    },
    setFeature: async (feature: string) => {
      calls.push(feature);
      return {};
    },
    submitPrompt: async () => {
      calls.push("submit");
      return { prevUserCount: 0, prevResponseCount: 0, prevLastResponseHtmlLength: 0 };
    },
  } as unknown as GeminiDriver;
  return { calls, session, driver, jobs: new JobManager(driver, new SessionStore(path.join(os.tmpdir(), "gemini-mcp-test-unused-sessions.json"))) };
}

it("exits Temporary Chat automatically before enabling deep_research", async () => {
  const { jobs, session, calls } = chatDriver(null);
  session.temporaryActive = true;
  const result = await jobs.submitAsk({ prompt: "Research", feature: "deep_research", wait: false });
  expect(result.ok).toBe(true);
  expect(result.job?.temporaryActive).toBe(false);
  expect(calls).toEqual(["regular chat", "deep_research", "submit"]);
});

it.each([
  { conversationId: "saved_chat", model: "Fast", expected: ["regular chat", "Fast", "temporary chat", "submit"] },
  { conversationId: null, model: "Fast", expected: ["Fast", "temporary chat", "submit"] },
  { conversationId: "saved_chat", model: undefined, expected: ["temporary chat", "submit"] },
])("orders model=$model and Temporary Chat before submitting (initial conversation=$conversationId)", async ({
  conversationId, model, expected,
}) => {
  const { jobs, calls } = chatDriver(conversationId);
  const result = await jobs.submitAsk({ prompt: "Test", isolation: "temporary", model, wait: false });
  expect(result.job?.temporaryActive).toBe(true);
  expect(calls).toEqual(expected);
});

it.each([
  { model: "Fast", expected: ["regular chat", "Fast", "temporary chat"] },
  { model: undefined, expected: ["temporary chat"] },
])("gemini_new_chat orders model=$model and Temporary Chat", async ({ model, expected }) => {
  const { driver, jobs, calls } = chatDriver(null);
  const server = new McpServer({ name: "test-chat-server", version: "1.0.0" });
  const client = new Client({ name: "test-chat-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  registerChatTools(server, driver, jobs);
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const result = await client.callTool({ name: "gemini_new_chat", arguments: { temporary: true, model } });
    expect(result.structuredContent).toMatchObject({
      ok: true, temporaryActive: true, ...(model ? { selectedModel: model } : {}),
    });
    expect(calls).toEqual(expected);
  } finally {
    await client.close();
    await server.close();
  }
});

async function awakeFixture(hash: string) {
  const nativeTimer = vi.fn(() => 1);
  const window = {
    name: "personal-tab", setTimeout: nativeTimer, clearTimeout: vi.fn(),
    requestAnimationFrame: vi.fn(), cancelAnimationFrame: vi.fn(), addEventListener: vi.fn(),
  };
  const history = { replaceState: vi.fn() };
  const tasks: Array<() => void> = [];
  let now = 0;
  const context = vm.createContext({
    window, history,
    document: { readyState: "loading", hidden: true },
    location: { hash, pathname: "/u/1/app", search: "?hl=en" },
    performance: { now: () => now },
    MessageChannel: class {
      port1 = { onmessage: () => {}, close() {} };
      port2 = { postMessage: () => tasks.push(() => this.port1.onmessage()) };
    },
  });
  vm.runInContext(await readFile("extension/page-awake.js", "utf8"), context);
  return { window, history, nativeTimer, tasks, elapse: (ms: number) => { now += ms; } };
}

it("leaves personal document-start timers untouched", async () => {
  const { window, history, nativeTimer } = await awakeFixture("");
  expect(window).not.toHaveProperty("__geminiMcpPageAwakeInstalled");
  expect(window.name).toBe("personal-tab");
  expect(window.setTimeout).toBe(nativeTimer);
  expect(window.addEventListener).not.toHaveBeenCalled();
  expect(history.replaceState).not.toHaveBeenCalled();
});

it("bootstraps a managed tab and resumes unthrottled callbacks after the timer cap", async () => {
  const { window, history, tasks, elapse } = await awakeFixture("#__gemini_mcp");
  expect(window).toHaveProperty("__geminiMcpPageAwakeInstalled", true);
  expect(window.name).toBe("__gemini_mcp_isolated_tab__");
  expect(history.replaceState).toHaveBeenCalledWith(null, "", "/u/1/app?hl=en");
  const schedule = window.setTimeout as unknown as (callback: () => void, delay: number) => number;
  const callback = vi.fn();
  for (let i = 0; i < 200; i++) {
    schedule(callback, 0);
    tasks.shift()?.();
  }
  expect(callback).toHaveBeenCalledTimes(200);
  schedule(callback, 0);
  expect(tasks).toHaveLength(0);
  elapse(51);
  schedule(callback, 0);
  expect(tasks).toHaveLength(1);
  tasks.shift()?.();
  expect(callback).toHaveBeenCalledTimes(202);
});

it("parses Gemini 4 jslog c_<id> sidebar items, navigates via SPA click, and closes sidebar", async () => {
  const { body, location, dispatch } = await contentFixture();
  new FixtureElement(['rich-textarea div.ql-editor[contenteditable="true"]'], "", {}, body);
  const toggle = new FixtureElement(['[data-test-id="side-nav-menu-button"]'], "", {}, body);
  const item = new FixtureElement(
    ['conversations-list [data-test-id="conversation"]'],
    "Overview of FNV-1a Hashing",
    { jslog: '186016;track:generic_click;metadata:[[["c_3f24ad43816a0a7e",null,0]]]' },
    body,
  );
  item.visible = false;
  toggle.click.mockImplementation(() => { item.visible = !item.visible; });
  item.click.mockImplementation(() => {
    location.href = "https://gemini.google.com/app/3f24ad43816a0a7e";
    location.pathname = "/app/3f24ad43816a0a7e";
  });

  await expect(dispatch({ action: "list_conversations", limit: 10 })).resolves.toEqual([
    {
      id: "3f24ad43816a0a7e",
      title: "Overview of FNV-1a Hashing",
      url: "https://gemini.google.com/app/3f24ad43816a0a7e",
      pinned: false,
      active: false,
    },
  ]);
  expect(item.visible).toBe(false);

  await expect(dispatch({ action: "click_conversation_link", id: "3f24ad43816a0a7e" })).resolves.toEqual({
    navigated: true,
  });
  expect(item.click).toHaveBeenCalledOnce();
  expect(item.visible).toBe(false);
});

it("extracts Deep Research immersive report + sources and expands collapsed model-thoughts", async () => {
  const { body, dispatch } = await contentFixture();
  const resp = new FixtureElement(["model-response"], "", {}, body);
  const thoughts = new FixtureElement(["model-thoughts"], "", {}, resp);
  const thoughtBtn = new FixtureElement(
    ['model-thoughts button[data-test-id="thoughts-header-button"]', "button"],
    "Show thinking",
    { "aria-label": "Show thinking", "aria-expanded": "false" },
    thoughts,
  );
  let thoughtBody: FixtureElement | null = null;
  thoughtBtn.click.mockImplementation(() => {
    const expanding = thoughtBtn.attrs["aria-expanded"] === "false";
    thoughtBtn.attrs["aria-expanded"] = String(expanding);
    if (expanding) {
      thoughtBody = new FixtureElement(["div"], "Step 1: Verify FNV-1a prime constants.", {}, thoughts);
    } else {
      thoughtBody?.remove();
    }
  });

  new FixtureElement(["message-content"], "Short summary card only", {}, resp);
  const entry = new FixtureElement(
    ["deep-research-immersive-entry-point"],
    "",
    {},
    resp,
  );
  const openBtn = new FixtureElement(
    ['deep-research-immersive-entry-point [data-test-id="open-button"]', "button"],
    "Open",
    {},
    entry,
  );
  openBtn.click.mockImplementation(() => {
    const panel = new FixtureElement(["deep-research-immersive-panel"], "", {}, body);
    const md = new FixtureElement(
      [".markdown"],
      "Full Deep Research Report on FNV-1a non-cryptographic hash properties and avalanche behavior.",
      {},
      panel,
    );
    new FixtureElement(
      ["a[href]"],
      "IETF FNV Draft",
      { href: "https://datatracker.ietf.org/doc/html/draft-eastlake-fnv" },
      md,
    );
  });

  const raw = (await dispatch({
    action: "extract_raw_turn",
    index: 0,
    includeThoughts: true,
    extractImages: false,
  })) as { plainText: string; thoughts?: string; sources: Array<{ url: string }> };

  expect(openBtn.click).toHaveBeenCalledOnce();
  expect(raw.plainText).toContain("Full Deep Research Report on FNV-1a");
  expect(raw.thoughts).toBe("Step 1: Verify FNV-1a prime constants.");
  expect(thoughtBtn.attrs["aria-expanded"]).toBe("false");
  expect(raw.sources).toEqual([
    {
      title: "IETF FNV Draft",
      url: "https://datatracker.ietf.org/doc/html/draft-eastlake-fnv",
      domain: "datatracker.ietf.org",
    },
  ]);
});

it("warms Upload & tools on Gemini 4, targets direct uploader > input[type=file], and verifies aria-label preview", async () => {
  const { body, dispatch } = await contentFixture();
  const menu = new FixtureElement(["simplified-input-menu"], "", {}, body);
  const toolsBtn = new FixtureElement(["simplified-input-menu button"], "", {
    "aria-label": "Upload & tools",
  }, menu);
  const deadWrapper = new FixtureElement(["images-files-uploader"], "", {}, body);
  const deadInput = new FixtureElement(
    ["images-files-uploader", 'input[type="file"]'],
    "",
    {},
    deadWrapper,
  );
  let docInput: FixtureElement | null = null;
  toolsBtn.click.mockImplementation(() => {
    const uploader = new FixtureElement(["uploader"], "", {}, body);
    new FixtureElement(
      ['uploader > input[type="file"]', 'input[type="file"]'],
      "",
      { accept: "image/*,video/*" },
      uploader,
    );
    docInput = new FixtureElement(
      ['uploader > input[type="file"]', 'input[type="file"]'],
      "",
      { accept: ".txt,.md,.pdf" },
      uploader,
    );
    docInput.dispatchEvent.mockImplementation((evt: { type?: string }) => {
      if (evt?.type === "change") {
        new FixtureElement(
          ["uploader-file-preview"],
          "",
          { "aria-label": "upload-probe.md, Markdown" },
          body,
        );
      }
      return true;
    });
  });

  await expect(
    dispatch({
      action: "upload_files",
      files: [
        {
          name: "upload-probe.md",
          mimeType: "text/markdown",
          base64: Buffer.from("MAGIC_UPLOAD_TOKEN_59281").toString("base64"),
        },
      ],
    }),
  ).resolves.toEqual({ uploaded: 1 });
  expect(toolsBtn.click).toHaveBeenCalledOnce();
  expect(deadInput.files).toBeNull();
  expect(docInput).not.toBeNull();
});

it("auto-reclaims a settled background job lease and ignores pre-turn mutations on multi-turn chats", async () => {
  const session: SessionSnapshot = {
    status: "ready",
    url: "https://gemini.google.com/app/conv_multi",
    conversationId: "conv_multi",
    title: "Multi",
    currentModel: "Fast",
    connectionMode: "extension",
  };
  let userCount = 1;
  let responseCount = 1;
  let lastHtmlLength = 25;
  const driver = {
    config: { quiescenceMs: 50 },
    ensureReady: async () => {},
    inspectSession: async () => session,
    openConversation: async () => ({ id: "conv_multi", url: session.url }),
    submitPrompt: async () => ({
      prevUserCount: userCount,
      prevResponseCount: responseCount,
      prevLastResponseHtmlLength: lastHtmlLength,
    }),
    pollTurnState: async () => ({
      session,
      probe: {
        userCount,
        responseCount,
        stopVisible: false,
        busyVisible: false,
        actionBarVisible: true,
        researchPlanVisible: false,
        lastHtmlLength,
        lastHtmlHash: `h_${lastHtmlLength}`,
        lastHtmlNonEmpty: true,
        bannerText: null,
        quotaLimited: false,
        quietElapsedMs: 500,
      },
    }),
    extractRawTurn: async (idx: number) => ({
      cleanedHtml: `<p>Turn ${idx}</p>`,
      plainText: `Turn ${idx}`,
      codeBlocks: [],
      sources: [],
      images: [],
    }),
  } as unknown as GeminiDriver;

  const manager = new JobManager(driver, new SessionStore(path.join(os.tmpdir(), "gemini-mcp-test-unused-multi.json")));
  const first = await manager.submitAsk({
    prompt: "Turn 2",
    conversationId: "conv_multi",
    wait: false,
  });
  expect(first.ok).toBe(true);

  // Before the new user-query renders, an incidental mutation to turn 0 must NOT resolve turnIndex!
  lastHtmlLength = 30;
  const premature = await manager.pollJob(first.job!.jobId, { waitMs: 0 });
  expect(premature.turnIndex).toBeNull();
  expect(premature.status).toBe("running");

  // Once Gemini finishes Turn 2 in the background without explicit caller polling,
  // a new submitAsk automatically settles the finished job and acquires the lease!
  userCount = 2;
  responseCount = 2;
  lastHtmlLength = 42;
  const second = await manager.submitAsk({
    prompt: "Turn 3",
    conversationId: "conv_multi",
    wait: false,
  });
  expect(second.ok).toBe(true);
  const settledFirst = await manager.pollJob(first.job!.jobId, { waitMs: 0 });
  expect(settledFirst.status).toBe("completed");
  expect(settledFirst.turnIndex).toBe(1);
});

it("fails fast after one silent reload and releases the tab lease when Gemini frontend fails to load", async () => {
  const reloadFlags: boolean[] = [];
  const brokenSession: SessionSnapshot = {
    status: "error",
    url: "chrome-error://chromewebdata/",
    conversationId: null,
    title: null,
    currentModel: null,
    connectionMode: "extension",
    actionRequired: "Gemini web frontend failed to load in Chrome.",
  };
  const submitSpy = vi.fn();
  const driver = {
    config: { quiescenceMs: 50 },
    ensureReady: async (opts?: { forceReload?: boolean }) => {
      reloadFlags.push(Boolean(opts?.forceReload));
    },
    inspectSession: async () => brokenSession,
    submitPrompt: submitSpy,
  } as unknown as GeminiDriver;

  const manager = new JobManager(driver, new SessionStore(path.join(os.tmpdir(), "gemini-mcp-test-unused-broken.json")));
  const res = await manager.submitAsk({ prompt: "Should fail fast without hanging" });
  expect(res.ok).toBe(false);
  expect(res.session?.status).toBe("error");
  expect(reloadFlags).toEqual([false, true]);
  expect(submitSpy).not.toHaveBeenCalled();
  expect(manager.hasActiveLease()).toBe(false);
});

it("extracts Gemini 4 lr26 immersive-panel inside side-navigation-v2 and waits for 0x0 custom-element upload spinners", async () => {
  const { body, dispatch } = await contentFixture();
  const shell = new FixtureElement(["side-navigation-v2"], "", {}, body);
  const resp = new FixtureElement(["model-response"], "", {}, shell);
  new FixtureElement(["message-content"], "I've completed your research.", {}, resp);
  new FixtureElement(["immersive-entry-chip"], "FNV-1a Report", {}, resp);
  const panel = new FixtureElement(["immersive-panel"], "", {}, shell);
  new FixtureElement(
    [".markdown"],
    "FNV-1a is a byte-oriented non-cryptographic hash function in the Fowler-Noll-Vo family with 32-bit and 64-bit prime constants.",
    {},
    panel,
  );

  const raw = (await dispatch({
    action: "extract_raw_turn",
    index: 0,
    includeThoughts: false,
    extractImages: false,
  })) as { plainText: string };
  expect(raw.plainText).toContain("FNV-1a is a byte-oriented non-cryptographic hash function");

  // Also verify uploadFiles waits for a 0x0-box <mat-progress-spinner class="loading-spinner"> in DOM before returning
  const menu = new FixtureElement(["simplified-input-menu"], "", {}, shell);
  const toolsBtn = new FixtureElement(["simplified-input-menu button"], "", {
    "aria-label": "Upload & tools",
  }, menu);
  let spinnerRemoved = false;
  toolsBtn.click.mockImplementation(() => {
    const uploader = new FixtureElement(["uploader"], "", {}, shell);
    const docInput = new FixtureElement(
      ['uploader > input[type="file"]', 'input[type="file"]'],
      "",
      { accept: ".txt,.md,.pdf" },
      uploader,
    );
    docInput.dispatchEvent.mockImplementation((evt: { type?: string }) => {
      if (evt?.type === "change") {
        const preview = new FixtureElement(["uploader-file-preview"], "upload-probe", {}, shell);
        const spinner = new FixtureElement(
          ["uploader-file-preview mat-progress-spinner", "uploader-file-preview .loading-spinner"],
          "",
          {},
          preview,
        );
        spinner.visible = false; // Angular custom element host has 0x0 client rect while spinning!
        setTimeout(() => {}, 0);
        // Remove spinner on first subsequent query after initial check
        let checks = 0;
        const origQuery = body.querySelectorAll.bind(body);
        body.querySelectorAll = (sel: string) => {
          if (sel.includes("loading-spinner") && ++checks >= 3 && spinner.isConnected) {
            spinner.remove();
            spinnerRemoved = true;
          }
          return origQuery(sel);
        };
      }
      return true;
    });
  });

  await expect(
    dispatch({
      action: "upload_files",
      files: [
        {
          name: "upload-probe.md",
          mimeType: "text/markdown",
          base64: Buffer.from("MAGIC_UPLOAD_TOKEN_59281").toString("base64"),
        },
      ],
    }),
  ).resolves.toEqual({ uploaded: 1 });
  expect(spinnerRemoved).toBe(true);
});

it("submits a 600+ char multiline prompt without doubling when Quill <p><br></p> adds extra innerText newlines", async () => {
  const { body, dispatch } = await contentFixture();
  const rich = new FixtureElement(["rich-textarea"], "", {}, body);
  const composer = new FixtureElement(
    ['rich-textarea div.ql-editor[contenteditable="true"]'],
    "",
    {},
    rich,
  );
  const sendBtn = new FixtureElement(
    ['gem-icon-button.send-button.submit button:not([disabled]):not([aria-disabled="true"])'],
    "Send",
    { "aria-label": "Send message" },
    body,
  );
  const multilinePrompt = Array.from(
    { length: 8 },
    (_, idx) => `Section ${idx + 1}: Audit visual micro-interactions and copywriting tone across mobile viewports.`,
  ).join("\n\n");
  expect(multilinePrompt.length).toBeGreaterThan(600);
  sendBtn.click.mockImplementation(() => {
    new FixtureElement(["user-query"], multilinePrompt, {}, body);
    composer.textContent = "";
  });

  // Simulate Quill rendering <p><br></p> as \n\n\n in Chromium's .innerText while execCommand("delete") is a hidden-tab no-op
  let injectedCount = 0;
  composer.dispatchEvent.mockImplementation((evt: { type?: string; clipboardData?: { files?: unknown[] } }) => {
    if (evt?.type === "paste") {
      injectedCount += 1;
      composer.textContent =
        injectedCount === 1
          ? multilinePrompt.replace(/\n\n/g, "\n\n\n")
          : multilinePrompt + "\n" + multilinePrompt;
    }
    return false; // preventDefault() called
  });

  await expect(dispatch({ action: "submit_prompt", prompt: multilinePrompt })).resolves.toMatchObject({
    prevUserCount: 0,
    prevResponseCount: 0,
  });
  expect(injectedCount).toBe(1);
  expect(sendBtn.click).toHaveBeenCalledOnce();

  // Also verify page-awake.js relaxes Quill's .enter.emit binding filter and dispatches Ctrl+Enter on multiline text
  const keyEvents: Array<{ type: string; ctrlKey?: boolean }> = [];
  const awakeListeners = new Map<string, () => void>();
  const enterBinding: Record<string, unknown> = {
    shiftKey: false,
    handler: function fakeGeminiEnter() { return "this.enter.emit()"; },
  };
  const mockComposer = {
    innerText: "Line 1\n\nLine 2",
    __quill: {
      insertText: () => {},
      getText: () => "Line 1\n\nLine 2\n",
      getLength: () => 15,
      setSelection: vi.fn(),
      keyboard: { bindings: { 13: [enterBinding] } },
    },
    closest: () => null,
    parentElement: null,
    dispatchEvent: (ev: { type: string; ctrlKey?: boolean }) => {
      keyEvents.push(ev);
      return true;
    },
  };
  const awakeCtx = vm.createContext({
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    addEventListener: (name: string, fn: () => void) => awakeListeners.set(name, fn),
    document: {
      hidden: true,
      documentElement: { getAttribute: () => null, setAttribute: () => {}, removeAttribute: () => {} },
      querySelector: () => mockComposer,
      addEventListener: () => {},
    },
    performance: { now: () => 100 },
    KeyboardEvent: class {
      readonly ctrlKey: boolean;
      constructor(readonly type: string, init?: { ctrlKey?: boolean }) {
        this.ctrlKey = Boolean(init?.ctrlKey);
      }
    },
    MessageChannel,
    setTimeout,
    clearTimeout,
  });
  awakeCtx.window = awakeCtx;
  vm.runInContext(await readFile("extension/page-awake.js", "utf8"), awakeCtx);
  awakeListeners.get("__gemini_mcp_press_enter")?.();
  expect(enterBinding.ctrlKey).toBeNull();
  expect(enterBinding.metaKey).toBeNull();
  expect(mockComposer.__quill.setSelection).toHaveBeenCalledWith(14, 0, "silent");
  expect(keyEvents.filter((e) => e.type === "keydown" && e.ctrlKey)).toHaveLength(1);
});

it("resolves canonical Gemini 4 model aliases (gemini-4-carbon, argon, gemini-4-neon, gemini-4-hydrogen-thinking)", async () => {
  const { body, dispatch } = await contentFixture();
  const trigger = new FixtureElement(['input-area-v2 button.input-area-switch'], "Hydrogen", {}, body);
  const panel = new FixtureElement([".mode-menu-panel"], "", {}, body);
  const optHydrogen = new FixtureElement(['[data-test-id^="bard-mode-option-"]'], "Everyday help 4 Hydrogen", {
    "data-test-id": "bard-mode-option-hydrogen",
    "aria-checked": "true",
  }, panel);
  const optCarbon = new FixtureElement(['[data-test-id^="bard-mode-option-"]'], "Code & complex work 4 Carbon", {
    "data-test-id": "bard-mode-option-carbon",
  }, panel);
  const optNeon = new FixtureElement(['[data-test-id^="bard-mode-option-"]'], "Deeper analysis 4 Neon", {
    "data-test-id": "bard-mode-option-neon",
  }, panel);
  panel.visible = optHydrogen.visible = optCarbon.visible = optNeon.visible = false;
  trigger.click.mockImplementation(() => {
    panel.visible = optHydrogen.visible = optCarbon.visible = optNeon.visible = !panel.visible;
    trigger.attrs["aria-expanded"] = String(panel.visible);
  });
  optHydrogen.click.mockImplementation(() => {
    panel.visible = optHydrogen.visible = optCarbon.visible = optNeon.visible = false;
  });
  optCarbon.click.mockImplementation(() => {
    trigger.textContent = "Carbon";
    panel.visible = optHydrogen.visible = optCarbon.visible = optNeon.visible = false;
  });
  optNeon.click.mockImplementation(() => {
    trigger.textContent = "Neon";
    panel.visible = optHydrogen.visible = optCarbon.visible = optNeon.visible = false;
  });

  // Already on Hydrogen via canonical alias + thinking suffix: clicks selected option to cleanly dismiss popover
  await expect(dispatch({ action: "select_model", model: "gemini-4-hydrogen-thinking" })).resolves.toEqual({
    previousModel: "Hydrogen",
    selectedModel: "Everyday help 4 Hydrogen",
  });
  expect(optHydrogen.click).toHaveBeenCalledOnce();

  // Switch via legacy alias "argon" -> Carbon
  await expect(dispatch({ action: "select_model", model: "argon" })).resolves.toEqual({
    previousModel: "Hydrogen",
    selectedModel: "Code & complex work 4 Carbon",
  });
  expect(optCarbon.click).toHaveBeenCalledOnce();

  // Switch via "gemini-4-neon" -> Neon
  await expect(dispatch({ action: "select_model", model: "gemini-4-neon" })).resolves.toEqual({
    previousModel: "Carbon",
    selectedModel: "Deeper analysis 4 Neon",
  });
  expect(optNeon.click).toHaveBeenCalledOnce();
});

it("runs concurrent temporary asks lock-free via fastGenerate and falls back to DOM on protocol error", async () => {
  let inflight = 0;
  let maxInflight = 0;
  const submitPrompt = vi.fn(async () => ({
    prevUserCount: 0,
    prevResponseCount: 0,
    prevLastResponseHtmlLength: 0,
  }));
  const pollTurnState = vi.fn(async () => ({
    session: {
      status: "ready" as const,
      url: "https://gemini.google.com/app",
      conversationId: null,
      title: null,
      currentModel: "Hydrogen",
      connectionMode: "extension" as const,
    },
    probe: {
      userCount: 1,
      responseCount: 1,
      stopVisible: false,
      busyVisible: false,
      actionBarVisible: true,
      researchPlanVisible: false,
      lastHtmlLength: 18,
      lastHtmlHash: "h1",
      lastHtmlNonEmpty: true,
      bannerText: null,
      quotaLimited: false,
      quietElapsedMs: 200,
    },
  }));
  const extractRawTurn = vi.fn(async () => ({
    cleanedHtml: "<p>DOM_FALLBACK_OK</p>",
    plainText: "DOM_FALLBACK_OK",
    codeBlocks: [],
    sources: [],
    images: [],
  }));
  const driver = {
    connectionMode: "extension",
    config: { appUrl: "https://gemini.google.com/app", quiescenceMs: 50 },
    fastGenerate: vi.fn(async ({ prompt }: { prompt: string }) => {
      if (prompt.includes("FALLBACK")) {
        throw new Error("FAST_MODEL_UNSUPPORTED: force fallback");
      }
      if (prompt.includes("FORCE_TIMEOUT")) {
        throw new Error("FAST_TIMEOUT: StreamGenerate timed out after 30000ms.");
      }
      if (prompt.includes("FORCE_QUOTA")) {
        throw new Error("QUOTA_LIMITED: StreamGenerate returned HTTP 429.");
      }
      inflight += 1;
      maxInflight = Math.max(maxInflight, inflight);
      await new Promise((r) => setTimeout(r, 25));
      inflight -= 1;
      return {
        text: `[cite_start]Reply for ${prompt} [cite: 1]\n\`\`\`python?code_reference&code_event_index=1\nprint(1+1)\n\`\`\`\n\`\`\`text?code_stdout&code_event_index=1\n2\n\`\`\`\n\`\`\`ts\nconst ok = true;\n\`\`\``,
        thoughts: "[cite_start]Fast thought [cite: 2]",
        reportedModel: "4 Hydrogen",
        conversationId: null,
        temporaryActive: true,
        url: "https://gemini.google.com/app",
      };
    }),
    ensureReady: async () => {},
    inspectSession: async () => ({
      status: "ready",
      url: "https://gemini.google.com/app",
      conversationId: null,
      title: null,
      currentModel: "Hydrogen",
      connectionMode: "extension",
    }),
    startNewChat: async () => ({ temporaryActive: true }),
    submitPrompt,
    pollTurnState,
    extractRawTurn,
  } as unknown as GeminiDriver;

  const manager = new JobManager(driver, new SessionStore(path.join(os.tmpdir(), "gemini-mcp-test-unused-fast.json")));
  const [a, b] = await Promise.all([
    manager.submitAsk({ prompt: "REQ_1", model: "gemini-4-hydrogen", includeThoughts: true }),
    manager.submitAsk({ prompt: "REQ_2", model: "gemini-4-hydrogen" }),
  ]);

  expect(maxInflight).toBe(2);
  expect(a.ok).toBe(true);
  expect(b.ok).toBe(true);
  expect(a.job?.transport).toBe("fast_rpc");
  expect(a.job?.response?.markdown).toContain("Reply for REQ_1");
  expect(a.job?.response?.markdown).toContain("```python\nprint(1+1)");
  expect(a.job?.response?.markdown).toContain("```text\n2");
  expect(a.job?.response?.markdown).not.toContain("[cite");
  expect(a.job?.response?.thoughts).toBe("Fast thought");
  expect(a.job?.response?.codeBlocks).toEqual([
    { language: "python", code: "print(1+1)" },
    { language: "text", code: "2" },
    { language: "ts", code: "const ok = true;" },
  ]);
  expect(a.job?.session.currentModel).toBe("4 Hydrogen");
  expect(submitPrompt).not.toHaveBeenCalled();

  // Timeout & quota errors must NOT fall back to DOM (prevents double-wait hang)
  const timedOut = await manager.submitAsk({ prompt: "FORCE_TIMEOUT" });
  expect(timedOut.ok).toBe(false);
  expect(timedOut.job?.status).toBe("timed_out");
  const quotaErr = await manager.submitAsk({ prompt: "FORCE_QUOTA" });
  expect(quotaErr.ok).toBe(false);
  expect(quotaErr.job?.status).toBe("quota_limited");
  expect(submitPrompt).not.toHaveBeenCalled();

  // Whitelisted FAST_MODEL_UNSUPPORTED falls back cleanly to DOM
  const fallback = await manager.submitAsk({ prompt: "FALLBACK", timeoutMs: 30_000 });
  expect(fallback.ok).toBe(true);
  expect(fallback.job?.transport).toBe("dom");
  expect(fallback.job?.fallbackReason).toBe("FAST_MODEL_UNSUPPORTED");
  expect(submitPrompt).toHaveBeenCalledOnce();
});

it("runs concurrent Deep Research jobs in isolated per-job background tab slots without busy conflicts", async () => {
  const seenSlots: string[] = [];
  let activeSlot = "default";
  const driver = {
    connectionMode: "extension" as const,
    config: { appUrl: "https://gemini.google.com/app", quiescenceMs: 50 },
    supportsTabSlots: () => true,
    runInTabSlot: async <T,>(slot: string, fn: () => Promise<T>): Promise<T> => {
      const prev = activeSlot;
      activeSlot = slot;
      seenSlots.push(slot);
      try {
        return await fn();
      } finally {
        activeSlot = prev;
      }
    },
    closeTabSlot: vi.fn(async () => {}),
    ensureReady: async () => {},
    inspectSession: async () => ({
      status: "ready" as const,
      url: `https://gemini.google.com/app/${activeSlot}`,
      conversationId: activeSlot,
      title: null,
      currentModel: "Neon",
      connectionMode: "extension" as const,
    }),
    startNewChat: async () => ({ temporaryActive: false }),
    setFeature: async () => ({}),
    submitPrompt: async () => ({
      prevUserCount: 0,
      prevResponseCount: 0,
      prevLastResponseHtmlLength: 0,
    }),
  } as unknown as GeminiDriver;

  const manager = new JobManager(driver, new SessionStore(path.join(os.tmpdir(), "gemini-mcp-test-unused-dr-pool.json")));
  const [dr1, dr2] = await Promise.all([
    manager.submitAsk({ prompt: "Research topic 1", feature: "deep_research", wait: false }),
    manager.submitAsk({ prompt: "Research topic 2", feature: "deep_research", wait: false }),
  ]);

  expect(dr1.ok).toBe(true);
  expect(dr2.ok).toBe(true);
  expect(dr1.busy).toBeUndefined();
  expect(dr2.busy).toBeUndefined();
  expect(dr1.job?.jobId).not.toBe(dr2.job?.jobId);
  expect(manager.getActiveDomJobIds()).toHaveLength(2);
  expect(new Set(seenSlots).size).toBeGreaterThanOrEqual(2);
});

it("serializes same-sessionKey fast asks, forwards cancelFastGenerate on stopJob, and excludes image saves from fast path", async () => {
  const cancelFastGenerate = vi.fn(async () => true);
  let activeSameKey = 0;
  let maxSameKey = 0;
  const driver = {
    connectionMode: "extension" as const,
    config: { appUrl: "https://gemini.google.com/app", quiescenceMs: 50 },
    fastGenerate: vi.fn(async ({ prompt }: { prompt: string }) => {
      if (prompt.includes("HANG_ME")) {
        await new Promise((r) => setTimeout(r, 500));
      }
      activeSameKey += 1;
      maxSameKey = Math.max(maxSameKey, activeSameKey);
      await new Promise((r) => setTimeout(r, 25));
      activeSameKey -= 1;
      return {
        text: `OK:${prompt}`,
        reportedModel: "4 Hydrogen",
        conversationId: "conv_serial_1",
        responseId: `r_${prompt}`,
        choiceId: `rc_${prompt}`,
        temporaryActive: false,
        url: "https://gemini.google.com/app/conv_serial_1",
      };
    }),
    cancelFastGenerate,
    ensureReady: async () => {},
    inspectSession: async () => ({
      status: "ready" as const,
      url: "https://gemini.google.com/app",
      conversationId: null,
      title: null,
      currentModel: "Hydrogen",
      connectionMode: "extension" as const,
    }),
    startNewChat: async () => ({ temporaryActive: true }),
    submitPrompt: vi.fn(async () => ({
      prevUserCount: 0,
      prevResponseCount: 0,
      prevLastResponseHtmlLength: 0,
    })),
  } as unknown as GeminiDriver;

  const store = new SessionStore(
    `${process.env.TEMP || "/tmp"}/gemini-serial-key-${Date.now()}-${Math.random().toString(16).slice(2)}.json`,
  );
  const manager = new JobManager(driver, store);

  await Promise.all([
    manager.submitAsk({ prompt: "T1", sessionKey: "same-key" }),
    manager.submitAsk({ prompt: "T2", sessionKey: "same-key" }),
  ]);
  expect(maxSameKey).toBe(1);

  const started = await manager.submitAsk({ prompt: "HANG_ME", wait: false });
  expect(started.job?.jobId).toBeTruthy();
  const stopped = await manager.stopJob(started.job!.jobId);
  expect(stopped.status).toBe("stopped");
  expect(cancelFastGenerate).toHaveBeenCalledWith(started.job!.jobId);

  // downloadImagesDir must bypass fastGenerate and route to DOM
  const beforeCalls = (driver.fastGenerate as ReturnType<typeof vi.fn>).mock.calls.length;
  await manager.submitAsk({ prompt: "Draw", downloadImagesDir: "C:/tmp/imgs", wait: false });
  expect((driver.fastGenerate as ReturnType<typeof vi.fn>).mock.calls.length).toBe(beforeCalls);
  expect(driver.submitPrompt).toHaveBeenCalledOnce();
});

it("auto-heals a stale sessionKey when Gemini Web reports CONVERSATION_NOT_FOUND", async () => {
  const startNewChat = vi.fn(async () => ({ temporaryActive: false }));
  const openConversation = vi.fn(async () => {
    throw new Error('CONVERSATION_NOT_FOUND: Conversation "dead_chat_1" does not exist or was deleted on Gemini Web.');
  });
  const submitPrompt = vi.fn(async () => ({
    prevUserCount: 0,
    prevResponseCount: 0,
    prevLastResponseHtmlLength: 0,
  }));
  const driver = {
    connectionMode: "extension" as const,
    config: { appUrl: "http://127.0.0.1:9999/app", quiescenceMs: 50 },
    ensureReady: async () => {},
    inspectSession: async () => ({
      status: "ready" as const,
      url: "http://127.0.0.1:9999/app/fresh_chat_2",
      conversationId: "fresh_chat_2",
      title: null,
      currentModel: "Hydrogen",
      connectionMode: "extension" as const,
    }),
    openConversation,
    startNewChat,
    submitPrompt,
  } as unknown as GeminiDriver;

  const store = new SessionStore(
    `${process.env.TEMP || "/tmp"}/gemini-heal-key-${Date.now()}-${Math.random().toString(16).slice(2)}.json`,
  );
  await store.upsert({
    sessionKey: "stale-key",
    conversationId: "dead_chat_1",
    url: "http://127.0.0.1:9999/app/dead_chat_1",
    title: "Deleted",
    lastModel: "Hydrogen",
    lastFeature: "default",
  });

  const manager = new JobManager(driver, store);
  const res = await manager.submitAsk({ prompt: "Continue", sessionKey: "stale-key", wait: false });
  expect(res.ok).toBe(true);
  expect(openConversation).toHaveBeenCalledOnce();
  expect(startNewChat).toHaveBeenCalledOnce();
  expect(submitPrompt).toHaveBeenCalledOnce();
  const healed = await store.get("stale-key");
  expect(healed?.conversationId).toBe("fresh_chat_2");
});

it("reports Carbon downgrades without leaking text, and preserves sources for verified replies", async () => {
  let downgrade = true;
  const progressSeen: string[] = [];
  const fastGenerate = vi.fn(async (opts: { gemId?: string; onProgress?: (p: { stage: string }) => void }) => {
    opts.onProgress?.({ stage: "streaming" });
    return {
      text: "Grounded answer",
      sources: [{ title: "Docs", url: "https://example.com/docs", domain: "example.com" }],
      requestedModel: "gemini-4-carbon",
      reportedModel: downgrade ? "4 Hydrogen" : "4 Carbon",
      modelDowngraded: downgrade,
      conversationId: null,
      temporaryActive: true,
      url: "https://gemini.google.com/app",
    };
  });
  const driver = {
    connectionMode: "extension" as const,
    config: { appUrl: "https://gemini.google.com/app", quiescenceMs: 50 },
    fastGenerate,
  } as unknown as GeminiDriver;

  const manager = new JobManager(driver, new SessionStore(path.join(os.tmpdir(), "gemini-mcp-test-unused-v240.json")));
  const res = await manager.submitAsk({
    prompt: "Check latest docs",
    model: "gemini-4-carbon",
    gemId: "gem_custom_9",
    includeSources: true,
    onProgress: (p) => progressSeen.push(p.stage),
  });

  expect(res.ok).toBe(false);
  expect(res.job?.error).toContain("MODEL_MISMATCH");
  expect(res.job?.response).toBeUndefined();
  expect(fastGenerate).toHaveBeenCalledWith(expect.objectContaining({ gemId: "gem_custom_9" }));
  expect(progressSeen).toEqual(["streaming"]);
  expect(res.job?.modelDowngraded).toBe(true);
  expect(res.job?.requestedModel).toBe("gemini-4-carbon");
  downgrade = false;
  const verified = await manager.submitAsk({
    prompt: "Check docs", model: "gemini-4-carbon", includeSources: true,
  });
  expect(verified.ok).toBe(true);
  expect(verified.job?.response?.sources).toEqual([
    { title: "Docs", url: "https://example.com/docs", domain: "example.com" },
  ]);

  const noSrcRes = await manager.submitAsk({
    prompt: "Check without sources",
    model: "gemini-4-carbon",
  });
  expect(noSrcRes.ok).toBe(true);
  expect(noSrcRes.job?.response?.sources).toBeUndefined();
  manager.dispose();
});

it("v2.8: tracks wait=false progress/updatedAt, guards async kickoff preambles from auto_delete, inlines small text files, and soft-hands off slow wait=true jobs", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gemini-v28-test-"));
  try {
    const smallMd = path.join(tmpDir, "spec.md");
    await writeFile(smallMd, "# Spec\nKey invariant: never drop progress.\n", "utf8");
    const fakeZip = path.join(tmpDir, "bundle.zip");
    await writeFile(fakeZip, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01, 0x02]));

    const deleteConversations = vi.fn(async (ids: string[]) => ({ deleted: ids, failed: [] }));
    let resolveSlow!: () => void;
    let callIndex = 0;

    const fastGenerate = vi.fn(
      async (opts: {
        prompt: string;
        files?: Array<{ name: string }>;
        onProgress?: (p: { stage: string; textChars?: number; thoughtChars?: number; elapsedMs?: number }) => void;
      }) => {
        callIndex += 1;
        // Call 1: wait=false progress tracking + small .md auto-inlining
        if (callIndex === 1) {
          expect(opts.files).toBeUndefined();
          expect(opts.prompt).toContain("ATTACHED FILE: spec-md.txt");
          expect(opts.prompt).toContain("Key invariant: never drop progress.");
          opts.onProgress?.({ stage: "thinking", thoughtChars: 420, elapsedMs: 1200 });
          await new Promise<void>((r) => {
            resolveSlow = r;
          });
          opts.onProgress?.({ stage: "streaming", textChars: 88, thoughtChars: 420, elapsedMs: 2500 });
          return {
            text: "Full architecture review completed cleanly.",
            reportedModel: "4 Neon",
            conversationId: "cid_v28_1",
            remoteConversationId: "cid_v28_1",
            responseId: "r_1",
            choiceId: "rc_1",
            temporaryActive: true,
            url: "https://gemini.google.com/app/cid_v28_1",
          };
        }
        // Call 2: .zip triggers short kickoff preamble -> must NOT auto_delete!
        if (callIndex === 2) {
          expect(opts.files?.length).toBe(1);
          expect(opts.files?.[0]?.name).toBe("bundle.zip");
          return {
            text: "已解压源码并启动并行逐模块审计（覆盖全部核心模块），完成后将汇总核实无误的 P0/P1 问题并输出报告。",
            reportedModel: "4 Neon",
            conversationId: "cid_v28_zip_keep",
            remoteConversationId: "cid_v28_zip_keep",
            responseId: "r_2",
            choiceId: "rc_2",
            temporaryActive: false,
            url: "https://gemini.google.com/app/cid_v28_zip_keep",
          };
        }
        // Call 3: slow wait=true soft handoff to async
        await new Promise((r) => setTimeout(r, 120));
        return {
          text: "Slow Carbon analysis finished after soft handoff.",
          reportedModel: "4 Carbon",
          conversationId: "cid_v28_slow",
          remoteConversationId: "cid_v28_slow",
          responseId: "r_3",
          choiceId: "rc_3",
          temporaryActive: true,
          url: "https://gemini.google.com/app/cid_v28_slow",
        };
      },
    );

    const driver = {
      connectionMode: "extension" as const,
      config: { appUrl: "https://gemini.google.com/app", quiescenceMs: 50 },
      fastGenerate,
      deleteConversations,
    } as unknown as GeminiDriver;

    const manager = new JobManager(driver, new SessionStore(path.join(tmpDir, "sessions.json")));

    // 1) wait=false wires internal onProgress -> updatedAt advances, progress & getJobSummaries populated
    const asyncStart = await manager.submitAsk({
      prompt: "Audit spec",
      files: [smallMd],
      wait: false,
    });
    expect(asyncStart.ok).toBe(true);
    const jobId1 = asyncStart.job!.jobId;
    await new Promise((r) => setTimeout(r, 15));
    const midPoll = await manager.pollJob(jobId1, { waitMs: 0 });
    expect(midPoll.status).toBe("running");
    expect(midPoll.progress?.stage).toBe("thinking");
    expect(midPoll.progress?.thoughtChars).toBe(420);
    expect(midPoll.recommendedPollSec).toBe(15);
    const summariesDuring = manager.getJobSummaries();
    expect(summariesDuring.activeJobs.some((j) => j.jobId === jobId1 && j.stage === "thinking")).toBe(true);

    resolveSlow();
    const done1 = await manager.pollJob(jobId1, { waitMs: 2_000 });
    expect(done1.status).toBe("completed");
    expect(deleteConversations).toHaveBeenCalledWith(["cid_v28_1"], expect.anything());
    const summariesAfter = manager.getJobSummaries();
    expect(summariesAfter.recentJobs.some((j) => j.jobId === jobId1 && j.status === "completed")).toBe(true);

    // 2) Short kickoff preamble on .zip must NOT trigger auto_delete and must preserve conversationId
    deleteConversations.mockClear();
    const zipRes = await manager.submitAsk({
      prompt: "Audit bundle",
      files: [fakeZip],
      wait: true,
      timeoutMs: 30_000,
    });
    expect(zipRes.ok).toBe(true);
    expect(zipRes.job?.suspiciousShortReply).toBe(true);
    expect(zipRes.job?.cleanup?.policy).toBe("keep");
    expect(zipRes.job?.cleanup?.remoteDeleted).toBe(false);
    expect(zipRes.job?.conversationId).toBe("cid_v28_zip_keep");
    expect(zipRes.job?.response?.uiBanner).toMatch(/gemini_get_conversation/i);
    expect(deleteConversations).not.toHaveBeenCalled();

    // 3) Slow wait=true hands off cleanly to async before host timeout and finishes via pollJob
    const slowRes = await manager.submitAsk({
      prompt: "Deep Carbon review",
      model: "Carbon",
      wait: true,
      timeoutMs: 5_000,
      syncWaitCapMs: 40,
    });
    expect(slowRes.ok).toBe(true);
    expect(slowRes.handedOffToAsync).toBe(true);
    expect(slowRes.job?.status).toBe("running");
    const slowDone = await manager.pollJob(slowRes.job!.jobId, { waitMs: 2_000 });
    expect(slowDone.status).toBe("completed");
    expect(slowDone.response?.markdown).toContain("Slow Carbon analysis finished");

    manager.dispose();
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

it("v2.9: captures early rpc_progress cid for cancel cleanup, cleans Turn-1 cancelled sessionKey orphans, freezes timed_out durationMs, and supports batch pollJobs", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gemini-v29-test-"));
  try {
    const deleteConversations = vi.fn(async (ids: string[]) => ({ deleted: ids, failed: [] }));
    const cancelFastGenerate = vi.fn(async () => true);
    let call = 0;
    let rejectCall1!: (err: Error) => void;

    const fastGenerate = vi.fn(
      async (opts: {
        jobId?: string;
        prompt: string;
        onProgress?: (p: { stage: string; cid?: string; elapsedMs?: number }) => void;
      }) => {
        call += 1;
        // Call 1: Brand-new Turn-1 sessionKey emits early cid via rpc_progress, then gets cancelled
        if (call === 1) {
          opts.onProgress?.({ stage: "thinking", cid: "cid_session_t1_leak", elapsedMs: 500 });
          await new Promise<void>((_, reject) => {
            rejectCall1 = reject;
          });
        }
        // Call 2: Immediately times out -> durationMs must freeze and stopJob must not overwrite timed_out
        if (call === 2) {
          throw new Error("FAST_TIMEOUT: StreamGenerate exceeded timeoutMs (15000ms).");
        }
        // Calls 3 & 4: Batch pollJobs Promise.race
        await new Promise((r) => setTimeout(r, call === 3 ? 20 : 120));
        return {
          text: `Batch answer ${call}`,
          reportedModel: "4 Neon",
          conversationId: `cid_batch_${call}`,
          remoteConversationId: `cid_batch_${call}`,
          responseId: `r_${call}`,
          choiceId: `rc_${call}`,
          temporaryActive: true,
          url: `https://gemini.google.com/app/cid_batch_${call}`,
        };
      },
    );

    const driver = {
      connectionMode: "extension" as const,
      config: { appUrl: "https://gemini.google.com/app", quiescenceMs: 50 },
      fastGenerate,
      cancelFastGenerate,
      deleteConversations,
    } as unknown as GeminiDriver;

    const manager = new JobManager(driver, new SessionStore(path.join(tmpDir, "sessions.json")));

    // 1) Turn-1 cancelled sessionKey cleans up its early-captured remote cid
    const s1 = await manager.submitAsk({
      prompt: "Audit Turn 1",
      sessionKey: "new-turn1-cancel",
      wait: false,
    });
    await new Promise((r) => setTimeout(r, 15));
    const stopPromise = manager.stopJob(s1.job!.jobId);
    rejectCall1(new Error("FAST_CANCELLED: cancelled [MCP_ORPHAN_CID:cid_session_t1_leak] [MCP_ORPHAN_AUTH_USER:0]"));
    const stopped = await stopPromise;
    expect(stopped.status).toBe("stopped");
    expect(deleteConversations).toHaveBeenCalledWith(["cid_session_t1_leak"], expect.anything());

    // 2) timed_out freezes durationMs and is not overwritten to stopped by stopJob
    const tOut = await manager.submitAsk({ prompt: "Timeout test", wait: true, timeoutMs: 10_000 });
    expect(tOut.job?.status).toBe("timed_out");
    const frozenDuration = tOut.job!.durationMs;
    await new Promise((r) => setTimeout(r, 35));
    const polledAgain = await manager.pollJob(tOut.job!.jobId, { waitMs: 0 });
    expect(polledAgain.durationMs).toBe(frozenDuration);
    const afterCancel = await manager.stopJob(tOut.job!.jobId);
    expect(afterCancel.status).toBe("timed_out");

    // 3) Batch pollJobs races concurrent fast jobs in one call
    const b1 = await manager.submitAsk({ prompt: "B1", wait: false });
    const b2 = await manager.submitAsk({ prompt: "B2", wait: false });
    const batchSnap = await manager.pollJobs([b1.job!.jobId, b2.job!.jobId], { waitMs: 1_000 });
    expect(batchSnap).toHaveLength(2);
    expect(batchSnap.some((j) => j.status === "completed")).toBe(true);

    manager.dispose();
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

it("v2.9 blind-review fixes: serializes concurrent wait=false same-sessionKey asks, cleans Turn-1 cancel even on late RPC resolve, and protects user_bound chats from cleanup", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gemini-v29-p1-"));
  try {
    const deleteConversations = vi.fn(async (ids: string[]) => ({ deleted: ids, failed: [] }));
    const seenCursors: Array<{ prompt: string; cid?: string; rid?: string }> = [];
    let releaseTurn1!: () => void;
    let releaseCancelledTurn!: () => void;

    const fastGenerate = vi.fn(
      async (opts: { prompt: string; conversationId?: string; responseId?: string }) => {
        seenCursors.push({ prompt: opts.prompt, cid: opts.conversationId, rid: opts.responseId });
        if (opts.prompt === "S-Turn-1") {
          await new Promise<void>((r) => {
            releaseTurn1 = r;
          });
          return {
            text: "Turn 1 done",
            reportedModel: "4 Neon",
            conversationId: "cid_serial_1",
            remoteConversationId: "cid_serial_1",
            responseId: "r_serial_1",
            choiceId: "rc_serial_1",
            temporaryActive: false,
            url: "https://gemini.google.com/app/cid_serial_1",
          };
        }
        if (opts.prompt === "S-Turn-2") {
          return {
            text: "Turn 2 done",
            reportedModel: "4 Neon",
            conversationId: "cid_serial_1",
            remoteConversationId: "cid_serial_1",
            responseId: "r_serial_2",
            choiceId: "rc_serial_2",
            temporaryActive: false,
            url: "https://gemini.google.com/app/cid_serial_1",
          };
        }
        // Cancelled Turn-1 resolves late with a CID (no prior progress CID)
        await new Promise<void>((r) => {
          releaseCancelledTurn = r;
        });
        return {
          text: "Late result after cancel",
          reportedModel: "4 Neon",
          conversationId: "cid_late_cancel_orphan",
          remoteConversationId: "cid_late_cancel_orphan",
          responseId: "r_late",
          choiceId: "rc_late",
          temporaryActive: false,
          url: "https://gemini.google.com/app/cid_late_cancel_orphan",
        };
      },
    );

    const driver = {
      connectionMode: "extension" as const,
      config: { appUrl: "https://gemini.google.com/app", quiescenceMs: 50 },
      fastGenerate,
      cancelFastGenerate: vi.fn(async () => true),
      deleteConversations,
    } as unknown as GeminiDriver;

    const store = new SessionStore(path.join(tmpDir, "sessions.json"));
    const manager = new JobManager(driver, store);

    // 1) Two concurrent wait=false asks on the same new sessionKey must serialize (no fork)
    const a1 = await manager.submitAsk({ prompt: "S-Turn-1", sessionKey: "shared-async", wait: false });
    const a2 = await manager.submitAsk({ prompt: "S-Turn-2", sessionKey: "shared-async", wait: false });
    await new Promise((r) => setTimeout(r, 15));
    expect(seenCursors).toHaveLength(1);
    releaseTurn1();
    const [d1, d2] = await Promise.all([
      manager.pollJob(a1.job!.jobId, { waitMs: 2_000 }),
      manager.pollJob(a2.job!.jobId, { waitMs: 2_000 }),
    ]);
    expect(d1.status).toBe("completed");
    expect(d2.status).toBe("completed");
    expect(seenCursors[1]).toEqual({ prompt: "S-Turn-2", cid: "cid_serial_1", rid: "r_serial_1" });

    // 2) Turn-1 new sessionKey cancelled before progress CID, then RPC resolves with CID -> must delete!
    const c1 = await manager.submitAsk({ prompt: "Cancel-Me", sessionKey: "late-cancel-key", wait: false });
    await new Promise((r) => setTimeout(r, 15));
    const stopP = manager.stopJob(c1.job!.jobId);
    releaseCancelledTurn();
    const stopRes = await stopP;
    expect(stopRes.status).toBe("stopped");
    expect(deleteConversations).toHaveBeenCalledWith(["cid_late_cancel_orphan"], expect.anything());
    expect(await store.get("late-cancel-key")).toBeNull();

    // 3) bindUserSession immediately purges queued deletion for the bound conversation
    const bound = await manager.bindUserSession({
      sessionKey: "protected-key",
      conversationId: "cid_keep_me",
      url: "https://gemini.google.com/app/cid_keep_me",
    });
    expect(bound.origin).toBe("user_bound");

    manager.dispose();
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});
