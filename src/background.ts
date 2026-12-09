import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { RequestListener } from "node:http";
import type { ExtensionDriver } from "./drivers/extension-driver.js";
import { createOpenAiCompatHandler } from "./openai-compat.js";
import { createGeminiMcpServer, createGeminiMcpState } from "./server.js";

export function createBackgroundMcpHandler(driver: ExtensionDriver): RequestListener & { dispose?: () => Promise<void> | void } {
  const state = createGeminiMcpState(driver);
  const openAiHandler = createOpenAiCompatHandler(driver, state.jobManager);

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

