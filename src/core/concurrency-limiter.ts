import { baseName } from "./rules";
import type { ActiveTransferInfo } from "./types";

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
  }

  release(): void {
    if (this.waitQueue.length > 0 && this.active <= this.getLimit()) {
      const next = this.waitQueue.shift();
      next?.();
      return;
    }
    this.active = Math.max(0, this.active - 1);
  }

  drain(): void {
    while (this.waitQueue.length > 0) {
      const next = this.waitQueue.shift();
      this.active++;
      next?.();
    }
  }
}

/**
 * Tracks active file transfers (downloads or uploads) and throttles byte-progress
 * notifications while emitting immediate notifications when the active list changes.
 */
export class TransferProgressTracker {
  private readonly active = new Map<string, ActiveTransferInfo>();
  private readonly lastEmitAt = new Map<string, number>();

  constructor(
    private readonly onChange?: (listChanged: boolean) => void,
    private readonly throttleMs = 150,
  ) {}

  list(): ActiveTransferInfo[] {
    return Array.from(this.active.values()).sort((a, b) =>
      a.path.localeCompare(b.path),
    );
  }

  start(path: string, totalBytes = 0): void {
    const isNew = !this.active.has(path);
    this.active.set(path, {
      path,
      name: baseName(path),
      transferredBytes: 0,
      totalBytes,
    });
    this.lastEmitAt.set(path, Date.now());
    this.onChange?.(isNew);
  }

  update(path: string, transferredBytes: number, totalBytes: number): void {
    const entry = this.active.get(path);
    if (!entry) return;
    entry.transferredBytes = transferredBytes;
    entry.totalBytes = totalBytes;
    const now = Date.now();
    const last = this.lastEmitAt.get(path) ?? 0;
    if (
      (totalBytes > 0 && transferredBytes >= totalBytes) ||
      now - last >= this.throttleMs
    ) {
      this.lastEmitAt.set(path, now);
      this.onChange?.(false);
    }
  }

  finish(path: string): void {
    this.lastEmitAt.delete(path);
    if (this.active.delete(path)) {
      this.onChange?.(true);
    }
  }
}
