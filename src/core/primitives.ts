/**
 * Zero-dependency runtime primitives shared by ExtensionDriver, JobManager, DOM helpers,
 * and Playwright SessionManager so extension-only mode never imports `playwright` at top level.
 */

export class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();

  async runExclusive<T>(fn: () => Promise<T>, acquireTimeoutMs = 25_000): Promise<T> {
    let release!: () => void;
    const prev = this.tail;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });

    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        prev,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new Error(
                  `DOM mutex acquisition timed out after ${acquireTimeoutMs}ms (previous frontend operation stalled).`,
                ),
              ),
            acquireTimeoutMs,
          );
        }),
      ]);
      if (timer) clearTimeout(timer);
      return await fn();
    } finally {
      if (timer) clearTimeout(timer);
      release();
    }
  }
}

export interface ActiveGenerationStopResult {
  wasGenerating: boolean;
  partialMarkdown: string | null;
}

export interface ActiveGenerationController {
  readonly signal: AbortSignal;
  /**
   * Executes Stop click + partial readback while the owning `gemini_send_message`
   * still holds the chat mutex, then aborts the waiter so no queued send can slip in.
   */
  requestStop: () => Promise<ActiveGenerationStopResult>;
}

export function extractConversationIdFromUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    const appMatch = parsed.pathname.match(/(?:\/u\/\d+)?\/app\/([a-zA-Z0-9_-]{3,})/);
    if (appMatch) return appMatch[1];
    const gemMatch = parsed.pathname.match(/(?:\/u\/\d+)?\/gem\/[^/]+\/([a-zA-Z0-9_-]{3,})/);
    if (gemMatch) return gemMatch[1];
    return null;
  } catch {
    return null;
  }
}

export function isConfiguredOrigin(rawUrl: string, appUrl: string): boolean {
  try {
    return new URL(rawUrl).origin === new URL(appUrl).origin;
  } catch {
    return false;
  }
}
