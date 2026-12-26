import { BufferedKeyValueStore, type KeyValueTable } from "./indexed-db";

const DEFAULT_DEBOUNCE_MS = 3_000;

/**
 * Per-file LRU access record for locally cached files known to exist on remote.
 * Only written on confirmed hydration or upload; local-only files are never stored.
 */
export interface LruManagedEntry {
  accessedAt: number;
  size: number;
  mtime: number;
  remoteUrl: string;
  /** Opaque remote version token (`etag:...`, `lm:<size>:<lastModified>`, or `size:<size>`). */
  remoteVersion: string;
}

export interface ManagedFileFingerprint {
  size: number;
  mtime: number;
  remoteUrl: string;
  remoteVersion?: string;
}

export function isLruManagedMatch(
  entry: LruManagedEntry | undefined,
  stat: { size: number; mtime: number },
  remoteUrl: string,
): boolean {
  return Boolean(
    entry &&
      stat.size > 0 &&
      entry.size === stat.size &&
      Math.round(entry.mtime) === Math.round(stat.mtime) &&
      remoteUrl &&
      entry.remoteUrl === remoteUrl,
  );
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
    e.remoteUrl.length > 0 &&
    typeof e.remoteVersion === "string" &&
    e.remoteVersion.length > 0
  );
}

export interface LruAccessStoreOptions {
  debounceMs?: number;
  log?: (msg: string, ...args: unknown[]) => void;
}

/**
 * Persists per-file LRU access timestamps and managed-file fingerprints in IndexedDB
 * via debounced incremental delta writes. Best-effort cache: losing entries fails safe
 * by excluding those files from automatic cache eviction.
 */
export class LruAccessStore {
  private readonly store: BufferedKeyValueStore<LruManagedEntry>;

  constructor(
    table: KeyValueTable<LruManagedEntry>,
    options: LruAccessStoreOptions = {},
  ) {
    this.store = new BufferedKeyValueStore(table, {
      debounceMs: options.debounceMs ?? DEFAULT_DEBOUNCE_MS,
      onError: (err) =>
        options.log?.(
          "Failed to persist LRU access state (best-effort cache):",
          err.message,
        ),
    });
  }

  async load(): Promise<void> {
    let droppedInvalid = 0;
    await this.store.loadEntries((path, raw) => {
      if (typeof path !== "string" || !path) return;
      if (isValidEntry(raw)) {
        this.store.items.set(path, {
          accessedAt: raw.accessedAt,
          size: raw.size,
          mtime: raw.mtime,
          remoteUrl: raw.remoteUrl,
          remoteVersion: raw.remoteVersion,
        });
      } else {
        this.store.stageDelete(path);
        droppedInvalid++;
      }
    }, "Failed to load LRU access state");
    if (droppedInvalid > 0) this.store.scheduleFlush();
  }

  get(path: string): LruManagedEntry | undefined {
    return this.store.items.get(path);
  }

  size(): number {
    return this.store.items.size;
  }

  markManaged(
    path: string,
    meta: ManagedFileFingerprint,
    now = Date.now(),
  ): void {
    if (!path || meta.size <= 0 || !meta.remoteUrl) return;
    const next: LruManagedEntry = {
      accessedAt: now,
      size: meta.size,
      mtime: meta.mtime,
      remoteUrl: meta.remoteUrl,
      remoteVersion: meta.remoteVersion || `size:${meta.size}`,
    };
    const prev = this.store.items.get(path);
    this.store.items.set(path, next);
    if (
      !prev ||
      prev.accessedAt !== next.accessedAt ||
      prev.size !== next.size ||
      prev.mtime !== next.mtime ||
      prev.remoteUrl !== next.remoteUrl ||
      prev.remoteVersion !== next.remoteVersion
    ) {
      this.store.stagePut(path, next);
      this.store.scheduleFlush();
    }
  }

  /** Updates `accessedAt` ONLY if `path` is already tracked as managed. */
  touch(path: string, now = Date.now()): boolean {
    const prev = this.store.items.get(path);
    if (!prev) return false;
    if (prev.accessedAt === now) return true;
    const next: LruManagedEntry = { ...prev, accessedAt: now };
    this.store.items.set(path, next);
    this.store.stagePut(path, next);
    this.store.scheduleFlush();
    return true;
  }

  delete(path: string): boolean {
    if (!this.store.items.delete(path)) return false;
    this.store.stageDelete(path);
    this.store.scheduleFlush();
    return true;
  }

  prune(shouldKeep: (path: string, entry: LruManagedEntry) => boolean): number {
    let removed = 0;
    for (const [path, entry] of Array.from(this.store.items.entries())) {
      if (!shouldKeep(path, entry)) {
        this.store.items.delete(path);
        this.store.stageDelete(path);
        removed++;
      }
    }
    if (removed > 0) this.store.scheduleFlush();
    return removed;
  }

  asReadonlyMap(): ReadonlyMap<string, LruManagedEntry> {
    return this.store.items;
  }

  async flush(): Promise<void> {
    await this.store.flush();
  }

  destroy(): Promise<void> {
    return this.flush();
  }
}
