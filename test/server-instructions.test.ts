import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import { createGeminiMcpServer, SERVER_INSTRUCTIONS } from "../src/server.js";
import type { GeminiDriver } from "../src/drivers/types.js";
import type { AppConfig } from "../src/types.js";

function makeStubExtensionDriver(): GeminiDriver {
  const config: AppConfig = {
    driver: "extension",
    legacyDomTools: false,
    userDataDir: "C:\\tmp\\gemini-test-profile",
    sessionsPath: "C:\\tmp\\gemini-test-sessions.json",
    cleanupQueuePath: "C:\\tmp\\gemini-test-cleanup.json",
    channel: "chrome",
    headless: false,
    authUser: "0",
    authUserPool: ["0"],
    extensionPort: 17321,
    extensionToken: "test-token",
    cdpUrl: undefined,
    timeoutMs: 180_000,
    keepInHistory: false,
    defaultModel: undefined,
    includeSources: false,
  } as unknown as AppConfig;

  return {
    connectionMode: "extension",
    config,
    inspectSession: vi.fn(),
    submitPrompt: vi.fn(),
    stopGeneration: vi.fn(),
    listModels: vi.fn(),
    selectModel: vi.fn(),
    newChat: vi.fn(),
    getConversation: vi.fn(),
    listConversations: vi.fn(),
    openConversation: vi.fn(),
    deleteConversations: vi.fn(),
    close: vi.fn(),
  } as unknown as GeminiDriver;
}

describe("SERVER_INSTRUCTIONS & MCP tool schema hygiene", () => {
  it("keeps SERVER_INSTRUCTIONS compact, portable, and free of private local paths or strategy conflicts", () => {
    const bytes = Buffer.byteLength(SERVER_INSTRUCTIONS, "utf8");
    expect(bytes).toBeLessThanOrEqual(1400);
    expect(SERVER_INSTRUCTIONS).not.toMatch(/~\/\.agents|gemini-cli\.mjs|\bgask\b/i);
    expect(SERVER_INSTRUCTIONS).not.toMatch(/Do NOT manually split/i);
    expect(SERVER_INSTRUCTIONS).not.toMatch(/outline\+preview/i);
    expect(SERVER_INSTRUCTIONS).toMatch(/hdl_\*/);
    expect(SERVER_INSTRUCTIONS).toMatch(/Prism receipt/i);
    expect(SERVER_INSTRUCTIONS).toMatch(/isolation='temporary'/);
  });

  it("keeps extension-mode tool schemas compact and free of private CLIs or drifted rules", async () => {
    const driver = makeStubExtensionDriver();
    const { server } = createGeminiMcpServer(driver);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "schema-hygiene-test", version: "1.0.0" });

    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const { tools } = await client.listTools();
      const serialized = JSON.stringify(tools);
      const totalBytes = Buffer.byteLength(serialized, "utf8") + Buffer.byteLength(SERVER_INSTRUCTIONS, "utf8");

      const askTool = tools.find((t) => t.name === "gemini_ask");
      expect(askTool).toBeDefined();
      expect(Buffer.byteLength(JSON.stringify(askTool), "utf8")).toBeLessThanOrEqual(4500);

      // Full MCP listTools() payload (including JSON Schema metadata + annotations) + SERVER_INSTRUCTIONS.
      expect(tools.length).toBe(11);
      expect(totalBytes).toBeLessThanOrEqual(15_000);
      expect(serialized).not.toMatch(/~\/\.agents|gemini-cli\.mjs|\bgask\b/i);
      expect(serialized).not.toMatch(/<=140-char/i);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
