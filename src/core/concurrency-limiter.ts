/**
 * Simple async concurrency gate (FIFO) supporting dynamic concurrency limits
 * and clean shutdown wakeup via `drain()`.
 */
export class ConcurrencyLimiter {
  private readonly getLimit: () => number;
  private active = 0;
  private readonly waitQueue: Array<() => void> = [];

  constructor(getLimit: () => number) {
    this.getLimit = getLimit;
  }

  async acquire(): Promise<void> {
    if (this.active < this.getLimit()) {
      this.active++;
      return;
    }
    await new Promise<void>((resolve) => {
      this.waitQueue.push(resolve);
    });
    this.active++;
  }

  release(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.waitQueue.shift();
    if (next) {
      next();
    }
  }

  drain(): void {
    while (this.waitQueue.length > 0) {
      const next = this.waitQueue.shift();
      next?.();
    }
  }
}
