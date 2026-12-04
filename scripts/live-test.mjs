import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const distEntry = path.join(rootDir, "dist", "index.js");
const useBackground = process.argv.includes("--background");

const waitConnectSec = Number.parseInt(process.env.LIVE_WAIT_SECONDS || "25", 10);
const customPrompt = process.env.LIVE_TEST_PROMPT;
const isolationMode = process.env.LIVE_ISOLATION || "temporary";
const testCases = customPrompt
  ? [{ prompt: customPrompt }]
  : ["GEMINI-TEST-ONE", "GEMINI-TEST-TWO"].map((expected) => ({
    prompt: `Reply with exactly this line: ${expected}`,
    expected,
  }));

function parseResult(res) {
  if (res.structuredContent) return res.structuredContent;
  const textBlock = (res.content || []).find((c) => c.type === "text" && c.text);
  return textBlock ? JSON.parse(textBlock.text) : res;
}

async function main() {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: useBackground ? [distEntry, "--connect"] : [distEntry],
    env: {
      ...process.env,
      GEMINI_DRIVER: "extension",
      GEMINI_EXTENSION_PORT: process.env.GEMINI_EXTENSION_PORT || "17321",
      GEMINI_DEBUG: "true",
    },
    stderr: "pipe",
  });

  if (transport.stderr) {
    transport.stderr.on("data", (chunk) => {
      process.stderr.write(`[server] ${chunk.toString("utf8")}`);
    });
  }

  const client = new Client({ name: "gemini-live-tester", version: "2.0.0" });
  await client.connect(transport);

  try {
    console.log("1) Waiting for Chrome extension to connect on ws://127.0.0.1:17321/gemini-mcp ...");
    const deadline = Date.now() + waitConnectSec * 1000;
    let status = null;
    while (Date.now() < deadline) {
      status = parseResult(
        await client.callTool({
          name: "gemini_status",
          arguments: { ensureOpen: false, bringToFront: false },
        }),
      );
      if (status?.diagnostics?.extensionConnected) {
        break;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }

    if (!status?.diagnostics?.extensionConnected) {
      console.log(
        JSON.stringify(
          {
            step: "wait_for_extension",
            connected: false,
            diagnostics: status?.diagnostics,
            session: status?.session,
          },
          null,
          2,
        ),
      );
      process.exitCode = 2;
      return;
    }

    console.log("2) Extension connected! Opening/inspecting isolated Gemini tab...");
    const openStatus = parseResult(
      await client.callTool({
        name: "gemini_status",
        arguments: { ensureOpen: true, bringToFront: false },
      }),
    );
    console.log("STATUS:", JSON.stringify(openStatus, null, 2));

    if (!openStatus.ok) {
      console.log("Stopped before mutation because session is not ready:", openStatus.session?.status);
      process.exitCode = 3;
      return;
    }

    console.log("3) Listing live models from Gemini App UI...");
    const modelsRes = parseResult(
      await client.callTool({ name: "gemini_list_models", arguments: {} }),
    );
    console.log("MODELS:", JSON.stringify(modelsRes, null, 2));

    for (const { prompt, expected } of testCases) {
      console.log(`4) Running live gemini_ask (isolation=${isolationMode})...`);
      const askRes = parseResult(
        await client.callTool({
          name: "gemini_ask",
          arguments: { prompt, isolation: isolationMode, wait: true, timeoutMs: 90_000 },
        }, undefined, { timeout: 100_000 }),
      );
      console.log("ASK:", JSON.stringify(askRes, null, 2));
      const reply = askRes.job?.response?.markdown?.trim();
      if (!askRes.ok || !reply || (expected && reply !== expected)) {
        process.exitCode = 4;
        return;
      }
      if (isolationMode === "temporary" && (!askRes.job.temporaryActive || askRes.job.turnIndex !== 0)) {
        process.exitCode = 5;
        return;
      }
    }
    if (!modelsRes.ok || !modelsRes.models?.length) {
      process.exitCode = 6;
      return;
    }
    if (isolationMode === "temporary") {
      await new Promise((r) => setTimeout(r, 2500));
      const afterClose = parseResult(
        await client.callTool({
          name: "gemini_status",
          arguments: { ensureOpen: false, bringToFront: false },
        }),
      );
      console.log("POST_CLEANUP_STATUS:", JSON.stringify(afterClose, null, 2));
      if (afterClose.session?.status !== "disconnected") {
        process.exitCode = 7;
      }
    }
  } finally {
    await client.close().catch(() => {});
  }
}

main().catch((err) => {
  console.error("Live test error:", err);
  process.exit(1);
});
