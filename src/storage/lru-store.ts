import type { KeyValueTable } from "./indexed-db";

const DEFAULT_DEBOUNCE_MS = 3_000;

/**
 * Per-file LRU access record for locally cached files known to exist on remote.
 * Only written on confirmed hydration or upload; local-only files are never stored.
 */
export interface LruManagedEntry {
  /** Last access timestamp (ms), updated on hydration, upload, or file open/render. */
  accessedAt: number;
  /** Local file byte size at the time remote existence was confirmed. */
  size: number;
  /** Local file mtime (ms) at the time remote existence was confirmed. */
  mtime: number;
  /** Resolved remote URL for which this local file version is known to exist remotely. */
  remoteUrl: string;
}

export interface ManagedFileFingerprint {
  size: number;
  mtime: number;
  remoteUrl: string;
}

export function isLruManagedMatch(
  entry: LruManagedEntry | undefined,
  stat: { size: number; mtime: number },
  remoteUrl: string,
): boolean {
  if (!entry) return false;
  if (stat.size <= 0 || entry.size !== stat.size) return false;
  if (Math.round(entry.mtime) !== Math.round(stat.mtime)) return false;
  if (!remoteUrl || entry.remoteUrl !== remoteUrl) return false;
  return true;
}

function isValidEntry(raw: unknown): raw is LruManagedEntry {
  if (!raw || typeof raw !== "object") return false;
  const e = raw as Record<string, unknown>;
  return (
    typeof e.accessedAt === "number" &&
    Number.isFinite(e.accessedAt) &&
    e.accessedAt > 0 &&
    typeof e.size === "number" &&
    Number.isFinite(e.size) &&
    e.size > 0 &&
    typeof e.mtime === "number" &&
    Number.isFinite(e.mtime) &&
    e.mtime >= 0 &&
    typeof e.remoteUrl === "string" &&
    e.remoteUrl.length > 0
  );
}

export interface LruAccessStoreOptions {
  debounceMs?: number;
  log?: (msg: string, ...args: unknown[]) => void;
}

/**
 * Persists per-file LRU access timestamps and managed-file fingerprints in an
 * IndexedDB object store via incremental per-key delta writes.
 * Hot-path `touch()` updates an in-memory Map synchronously (only for already-managed
 * paths) and flushes only changed/deleted keys in a single async transaction after a
 * short debounce.
 * Best-effort cache: persistence failures are logged and never block vault ops; losing
 * entries fails safe by excluding those files from automatic cache eviction.
 */
export class LruAccessStore {
  private readonly table: KeyValueTable<LruManagedEntry>;
  private readonly debounceMs: number;
  private readonly log?: (msg: string, ...args: unknown[]) => void;
  private readonly map = new Map<string, LruManagedEntry>();
  private readonly dirtyPuts = new Map<string, LruManagedEntry>();
  private readonly dirtyDeletes = new Set<string>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    table: KeyValueTable<LruManagedEntry>,
    options: LruAccessStoreOptions = {},
  ) {
    this.table = table;
    this.debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
    this.log = options.log;
  }

  async load(): Promise<void> {
    try {
      const entries = await this.table.getAll();
      let droppedInvalid = 0;
      for (const [path, raw] of entries) {
        if (this.dirtyPuts.has(path) || this.dirtyDeletes.has(path)) {
          continue;
        }
        if (typeof path === "string" && path.length > 0 && isValidEntry(raw)) {
          this.map.set(path, {
            accessedAt: raw.accessedAt,
            size: raw.size,
            mtime: raw.mtime,
            remoteUrl: raw.remoteUrl,
          });
        } else if (typeof path === "string" && path.length > 0) {
          this.dirtyDeletes.add(path);
          droppedInvalid++;
        }
      }
      if (droppedInvalid > 0) {
        this.scheduleFlush();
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

  get(path: string): LruManagedEntry | undefined {
    return this.map.get(path);
  }

  size(): number {
    return this.map.size;
  }

  /**
   * Records or updates a managed cache entry after confirmed hydration or upload.
   */
  markManaged(
    path: string,
    meta: ManagedFileFingerprint,
    now = Date.now(),
  ): void {
    if (
      !path ||
      !Number.isFinite(now) ||
      now <= 0 ||
      !Number.isFinite(meta.size) ||
      meta.size <= 0 ||
      !Number.isFinite(meta.mtime) ||
      meta.mtime < 0 ||
      !meta.remoteUrl
    ) {
      return;
    }
    const next: LruManagedEntry = {
      accessedAt: now,
      size: meta.size,
      mtime: meta.mtime,
      remoteUrl: meta.remoteUrl,
    };
    const prev = this.map.get(path);
    this.map.set(path, next);
    if (
      !prev ||
      prev.accessedAt !== next.accessedAt ||
      prev.size !== next.size ||
      prev.mtime !== next.mtime ||
      prev.remoteUrl !== next.remoteUrl
    ) {
      this.dirtyDeletes.delete(path);
      this.dirtyPuts.set(path, next);
      this.scheduleFlush();
    }
  }

  /**
   * Updates `accessedAt` ONLY if `path` is already tracked as managed.
   * Never creates a new entry, so viewing a local-only file never makes it evictable.
   */
  touch(path: string, now = Date.now()): boolean {
    if (!path || !Number.isFinite(now) || now <= 0) return false;
    const prev = this.map.get(path);
    if (!prev) return false;
    if (prev.accessedAt === now) return true;
    const next: LruManagedEntry = { ...prev, accessedAt: now };
    this.map.set(path, next);
    this.dirtyDeletes.delete(path);
    this.dirtyPuts.set(path, next);
    this.scheduleFlush();
    return true;
  }

  delete(path: string): boolean {
    if (this.map.delete(path)) {
      this.dirtyPuts.delete(path);
      this.dirtyDeletes.add(path);
      this.scheduleFlush();
      return true;
    }
    return false;
  }

  /**
   * Removes entries for which `shouldKeep(path, entry)` returns false.
   */
  prune(shouldKeep: (path: string, entry: LruManagedEntry) => boolean): number {
    let removed = 0;
    for (const [path, entry] of Array.from(this.map.entries())) {
      if (!shouldKeep(path, entry)) {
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

  asReadonlyMap(): ReadonlyMap<string, LruManagedEntry> {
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
