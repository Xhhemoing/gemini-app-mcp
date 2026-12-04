/**
 * Stdout-safe logger for stdio MCP servers.
 * MCP JSON-RPC frames travel over stdout; ALL diagnostics MUST go to stderr.
 */
export interface Logger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

function formatLine(
  level: string,
  message: string,
  meta?: Record<string, unknown>,
): string {
  const ts = new Date().toISOString();
  const suffix = meta && Object.keys(meta).length > 0 ? ` ${JSON.stringify(meta)}` : "";
  return `[${ts}] [gemini-app-mcp] [${level}] ${message}${suffix}\n`;
}

export function createLogger(debugEnabled: boolean): Logger {
  const write = (level: string, message: string, meta?: Record<string, unknown>) => {
    process.stderr.write(formatLine(level, message, meta));
  };

  return {
    debug(message, meta) {
      if (debugEnabled) write("DEBUG", message, meta);
    },
    info(message, meta) {
      write("INFO", message, meta);
    },
    warn(message, meta) {
      write("WARN", message, meta);
    },
    error(message, meta) {
      write("ERROR", message, meta);
    },
  };
}
