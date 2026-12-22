import type { KeyValueTable } from "./indexed-db";

const DEFAULT_DEBOUNCE_MS = 3_000;

export interface LruAccessStoreOptions {
  debounceMs?: number;
  log?: (msg: string, ...args: unknown[]) => void;
}

/**
 * Persists per-file LRU access timestamps in an IndexedDB object store via
 * incremental per-key delta writes.
 * Hot-path `touch()` updates an in-memory Map synchronously and flushes only
 * changed/deleted keys in a single async transaction after a short debounce.
 * Best-effort cache: persistence failures are logged and never block vault ops.
 */
export class LruAccessStore {
  private readonly table: KeyValueTable<number>;
  private readonly debounceMs: number;
  private readonly log?: (msg: string, ...args: unknown[]) => void;
  private readonly map = new Map<string, number>();
  private readonly dirtyPuts = new Map<string, number>();
  private readonly dirtyDeletes = new Set<string>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    table: KeyValueTable<number>,
    options: LruAccessStoreOptions = {},
  ) {
    this.table = table;
    this.debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
    this.log = options.log;
  }

  async load(): Promise<void> {
    try {
      const entries = await this.table.getAll();
      for (const [path, ts] of entries) {
        if (
          typeof path === "string" &&
          path.length > 0 &&
          typeof ts === "number" &&
          Number.isFinite(ts) &&
          ts > 0 &&
          !this.dirtyPuts.has(path) &&
          !this.dirtyDeletes.has(path)
        ) {
          this.map.set(path, ts);
        }
      }
    } catch (err) {
      this.log?.(
        "Failed to load LRU access state (best-effort cache):",
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  private scheduleFlush(): void {
    if (this.debounceMs === 0) {
      void this.flush();
      return;
    }
    if (this.flushTimer !== null) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, this.debounceMs);
  }

  get(path: string): number | undefined {
    return this.map.get(path);
  }

  size(): number {
    return this.map.size;
  }

  touch(path: string, now = Date.now()): void {
    if (!path) return;
    const prev = this.map.get(path);
    this.map.set(path, now);
    if (prev !== now) {
      this.dirtyDeletes.delete(path);
      this.dirtyPuts.set(path, now);
      this.scheduleFlush();
    }
  }

  delete(path: string): void {
    if (this.map.delete(path)) {
      this.dirtyPuts.delete(path);
      this.dirtyDeletes.add(path);
      this.scheduleFlush();
    }
  }

  rename(oldPath: string, newPath: string): void {
    if (oldPath === newPath) return;
    const ts = this.map.get(oldPath);
    if (ts !== undefined) {
      this.map.delete(oldPath);
      this.map.set(newPath, ts);
      this.dirtyPuts.delete(oldPath);
      this.dirtyDeletes.add(oldPath);
      this.dirtyDeletes.delete(newPath);
      this.dirtyPuts.set(newPath, ts);
      this.scheduleFlush();
    } else if (this.map.delete(newPath)) {
      this.dirtyPuts.delete(newPath);
      this.dirtyDeletes.add(newPath);
      this.scheduleFlush();
    }
  }

  /**
   * Removes entries whose paths are no longer present in `validPaths`.
   */
  prune(validPaths: ReadonlySet<string>): number {
    let removed = 0;
    for (const path of Array.from(this.map.keys())) {
      if (!validPaths.has(path)) {
        this.map.delete(path);
        this.dirtyPuts.delete(path);
        this.dirtyDeletes.add(path);
        removed++;
      }
    }
    if (removed > 0) {
      this.scheduleFlush();
    }
    return removed;
  }

  asReadonlyMap(): ReadonlyMap<string, number> {
    return this.map;
  }

  flush(): Promise<void> {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }

    const run = this.writeChain.then(async () => {
      if (this.dirtyPuts.size === 0 && this.dirtyDeletes.size === 0) {
        return;
      }
      const puts = Array.from(this.dirtyPuts.entries());
      const deletes = Array.from(this.dirtyDeletes);
      this.dirtyPuts.clear();
      this.dirtyDeletes.clear();

      try {
        await this.table.applyBatch({
          puts: puts.length > 0 ? puts : undefined,
          deletes: deletes.length > 0 ? deletes : undefined,
        });
      } catch (err) {
        this.log?.(
          "Failed to persist LRU access state (best-effort cache):",
          err instanceof Error ? err.message : String(err),
        );
      }
    });

    this.writeChain = run;
    return run;
  }

  destroy(): Promise<void> {
    return this.flush();
  }
}
