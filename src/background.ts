import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { RequestListener } from "node:http";
import type { ExtensionDriver } from "./drivers/extension-driver.js";
import { createGeminiMcpServer, createGeminiMcpState } from "./server.js";

const MAX_POOLED_SERVERS = 6;

export function createBackgroundMcpHandler(driver: ExtensionDriver): RequestListener & { dispose?: () => void } {
  const state = createGeminiMcpState(driver);
  // Pre-warm 1 McpServer instance and reuse idle servers across stateless HTTP requests
  // to avoid reconstructing all 15 Zod tool schemas on every MCP call.
  const idlePool: McpServer[] = [createGeminiMcpServer(driver, state).server];

  const handler: RequestListener & { dispose?: () => void } = (req, res) => {
    const server = idlePool.pop() ?? createGeminiMcpServer(driver, state).server;
    const wantsStream = req.headers["x-gemini-stream-progress"] === "1";
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: !wantsStream });
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      void server
        .close()
        .then(() => {
          if (idlePool.length < MAX_POOLED_SERVERS) {
            idlePool.push(server);
          }
        })
        .catch(() => {});
    };
    res.once("close", release);
    res.once("finish", release);
    void server
      .connect(transport)
      .then(() => transport.handleRequest(req, res))
      .catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
        release();
      });
  };
  handler.dispose = () => state.jobManager.dispose();
  return handler;
}

