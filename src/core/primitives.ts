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

export interface PriorityMutexOptions {
  /** Base priority: 1 for in-flight R2 convergence, 0 for new R1 / standard requests. */
  priority?: number;
  /** Aging promotion threshold in ms (default 90_000ms): promotes priority 0 -> 1 to prevent starvation. */
  agingMs?: number;
  nowFn?: () => number;
}

interface PriorityWaiter {
  basePriority: number;
  enqueuedAt: number;
  agingMs: number;
  grant: () => void;
  cancelled: boolean;
}

/**
 * Per-account Carbon fairness semaphore with R2 > R1 priority and aging anti-starvation.
 */
export class AgingPriorityMutex {
  private locked = false;
  private readonly queue: PriorityWaiter[] = [];

  isLocked(): boolean {
    return this.locked;
  }

  pendingCount(): number {
    return this.queue.filter((w) => !w.cancelled).length;
  }

  private pickNextIndex(now: number): number {
    let bestIdx = -1;
    let bestEffPriority = -1;
    let bestEnqueuedAt = Number.POSITIVE_INFINITY;

    for (let i = 0; i < this.queue.length; i++) {
      const w = this.queue[i];
      if (w.cancelled) continue;
      const aged = w.basePriority === 0 && now - w.enqueuedAt >= w.agingMs;
      const effPriority = w.basePriority > 0 || aged ? Math.max(1, w.basePriority) : 0;
      if (
        effPriority > bestEffPriority ||
        (effPriority === bestEffPriority && w.enqueuedAt < bestEnqueuedAt)
      ) {
        bestIdx = i;
        bestEffPriority = effPriority;
        bestEnqueuedAt = w.enqueuedAt;
      }
    }
    return bestIdx;
  }

  private unlockNext(nowFn: () => number): void {
    while (this.queue.length > 0 && this.queue[0]?.cancelled) {
      this.queue.shift();
    }
    const idx = this.pickNextIndex(nowFn());
    if (idx === -1) {
      this.queue.length = 0;
      this.locked = false;
      return;
    }
    const [next] = this.queue.splice(idx, 1);
    next.grant();
  }

  async runExclusive<T>(
    fn: () => Promise<T>,
    acquireTimeoutMs = 120_000,
    opts: PriorityMutexOptions = {},
  ): Promise<T> {
    const nowFn = opts.nowFn ?? Date.now;
    const basePriority = opts.priority ?? 0;
    const rawAgingMs = opts.agingMs ?? 30_000;
    // Guarantee aging promotion threshold is strictly smaller than wait timeout when using real wall-clock defaults
    const agingMs =
      opts.agingMs !== undefined || acquireTimeoutMs <= 0
        ? rawAgingMs
        : Math.min(rawAgingMs, Math.max(1_000, Math.floor(acquireTimeoutMs * 0.5)));

    if (!this.locked) {
      this.locked = true;
    } else {
      await new Promise<void>((resolve, reject) => {
        const waiter: PriorityWaiter = {
          basePriority,
          enqueuedAt: nowFn(),
          agingMs,
          cancelled: false,
          grant: () => {
            if (timer) clearTimeout(timer);
            resolve();
          },
        };
        const timer: NodeJS.Timeout | undefined =
          acquireTimeoutMs > 0
            ? setTimeout(() => {
                waiter.cancelled = true;
                reject(
                  new Error(
                    `Carbon slot mutex acquisition timed out after ${acquireTimeoutMs}ms.`,
                  ),
                );
              }, acquireTimeoutMs)
            : undefined;
        timer?.unref?.();
        this.queue.push(waiter);
      });
    }

    try {
      return await fn();
    } finally {
      this.unlockNext(nowFn);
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
