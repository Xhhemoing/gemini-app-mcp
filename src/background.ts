import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { RequestListener } from "node:http";
import type { ExtensionDriver } from "./drivers/extension-driver.js";
import { createOpenAiCompatHandler } from "./openai-compat.js";
import { createGeminiMcpServer, createGeminiMcpState } from "./server.js";

export function createBackgroundMcpHandler(driver: ExtensionDriver): RequestListener & { dispose?: () => Promise<void> | void } {
  const state = createGeminiMcpState(driver);
  const openAiHandler = createOpenAiCompatHandler(driver, state.jobManager);

  const tryHandleSep2663TasksRpc = (req: Parameters<RequestListener>[0], res: Parameters<RequestListener>[1]): boolean => {
    const mcpMethod = String(req.headers["mcp-method"] || "").trim();
    if (req.method !== "POST" || (mcpMethod && mcpMethod !== "tasks/get" && mcpMethod !== "tasks/cancel")) {
      return false;
    }
    if (!mcpMethod) return false;

    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total <= 256 * 1024) chunks.push(chunk);
    });
    req.on("end", () => {
      void (async () => {
        let rpc: { id?: unknown; method?: string; params?: Record<string, unknown> } = {};
        try {
          rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
          return;
        }
        const id = rpc.id ?? null;
        const method = rpc.method || mcpMethod;
        const taskId = String(rpc.params?.taskId || req.headers["mcp-name"] || "").trim();
        if (!taskId) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              error: { code: -32020, message: "SEP-2663 tasks/* requires non-empty taskId (and Mcp-Name header)." },
            }),
          );
          return;
        }
        try {
          if (method === "tasks/cancel") {
            await state.jobManager.stopJob(taskId);
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ jsonrpc: "2.0", id, result: {} }));
            return;
          }
          const snap = await state.jobManager.pollJob(taskId, { action: "poll", waitMs: 0 });
          const sepStatus =
            snap.status === "running" || snap.status === "awaiting_research_plan"
              ? "working"
              : snap.status === "completed"
                ? "completed"
                : snap.status === "stopped"
                  ? "cancelled"
                  : "failed";
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              result: {
                taskId: snap.jobId,
                ...(snap.recoveryHandle ? { recoveryHandle: snap.recoveryHandle } : {}),
                status: sepStatus,
                snapshot: snap,
              },
            }),
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32602, message: msg } }));
        }
      })();
    });
    return true;
  };

  const handler: RequestListener & { dispose?: () => Promise<void> | void } = (req, res) => {
    const urlPath = (req.url || "").split("?")[0];
    if (
      urlPath === "/v1/models" ||
      urlPath === "/v1/chat/completions" ||
      urlPath === "/v1/images/generations" ||
      urlPath === "/v1/jobs/wait"
    ) {
      void openAiHandler(req, res).catch(() => {
        if (!res.destroyed) {
          if (!res.headersSent) res.writeHead(500);
          res.end();
        }
      });
      return;
    }
    if (urlPath === "/mcp" && tryHandleSep2663TasksRpc(req, res)) {
      return;
    }
    const { server } = createGeminiMcpServer(driver, state);
    const wantsStream = req.headers["x-gemini-stream-progress"] === "1";
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: !wantsStream });
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      void server.close().catch(() => {});
    };
    res.once("close", close);
    void server
      .connect(transport)
      .then(() => {
        if (!closed) return transport.handleRequest(req, res);
      })
      .catch(() => {
        if (!res.destroyed) {
          if (!res.headersSent) res.writeHead(500);
          res.end();
        }
        close();
      });
  };
  handler.dispose = () => {
    state.jobManager.dispose();
    return state.jobManager.flushCleanup();
  };
  return handler;
}

