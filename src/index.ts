#!/usr/bin/env node
import type { GeminiDriver } from "./drivers/types.js";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const serve = args[0] === "--serve";
  const connect = args[0] === "--connect";
  const { loadConfig } = await import("./config.js");
  const config = loadConfig(serve || connect ? ["--driver", "extension", ...args.slice(1)] : args);
  if (connect) {
    const { connectToBackground } = await import("./connect.js");
    await connectToBackground(config);
    return;
  }
  const { createLogger } = await import("./logger.js");
  const logger = createLogger(config.debug);

  if (serve) {
    if (config.driver !== "extension") throw new Error("--serve requires the extension driver.");
    const [{ ExtensionDriver }, { createBackgroundMcpHandler }] = await Promise.all([
      import("./drivers/extension-driver.js"),
      import("./background.js"),
    ]);
    const driver = new ExtensionDriver(config, logger);
    const handler = createBackgroundMcpHandler(driver);
    await driver.getBridge().start(handler);
    let shuttingDown = false;
    const shutdown = async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      const timeout = setTimeout(() => process.exit(0), 3_000);
      try {
        await handler.dispose?.();
        await driver.shutdown();
      } finally {
        clearTimeout(timeout);
        process.exit(0);
      }
    };
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      process.on(signal, () => { void shutdown(); });
    }
    return;
  }

  let driver: GeminiDriver;
  if (config.driver === "extension") {
    const { ExtensionDriver } = await import("./drivers/extension-driver.js");
    driver = new ExtensionDriver(config, logger);
  } else {
    try {
      const { PlaywrightDriver } = await import("./drivers/playwright-driver.js");
      driver = new PlaywrightDriver(config, logger);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/cannot find package 'playwright'|err_module_not_found/i.test(msg)) {
        throw new Error(
          "Playwright driver requires the optional 'playwright' package (`npm install playwright`). " +
            "For zero-tab Chrome extension mode, use `--connect`.",
        );
      }
      throw err;
    }
  }

  await driver.start();

  const [{ StdioServerTransport }, { createGeminiMcpServer, SERVER_NAME, SERVER_VERSION }] =
    await Promise.all([import("@modelcontextprotocol/sdk/server/stdio.js"), import("./server.js")]);
  const { server, jobManager } = createGeminiMcpServer(driver);
  const transport = new StdioServerTransport();

  let shuttingDown = false;
  const shutdown = async (reason: string, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`Shutting down ${SERVER_NAME}`, { reason });
    try {
      jobManager.dispose();
      await jobManager.flushCleanup();
      await server.close().catch(() => {});
      await driver.shutdown();
    } finally {
      process.exit(exitCode);
    }
  };

  process.on("SIGINT", () => {
    void shutdown("SIGINT", 0);
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM", 0);
  });
  process.stdin.on("close", () => {
    void shutdown("stdin_close", 0);
  });

  logger.info(`Starting ${SERVER_NAME} v${SERVER_VERSION}`, {
    driver: config.driver,
    connectionMode: driver.connectionMode,
    appUrl: config.appUrl,
    ...(config.driver === "extension"
      ? {
          extensionPort: config.extensionPort,
          bridgeConfigPath: config.bridgeConfigPath,
        }
      : {
          browserChannel: config.cdpUrl ? undefined : config.browserChannel,
          headless: config.cdpUrl ? undefined : config.headless,
        }),
  });

  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(
    `[gemini-app-mcp] Fatal startup error: ${err instanceof Error ? err.stack || err.message : String(err)}\n`,
  );
  process.exit(1);
});
