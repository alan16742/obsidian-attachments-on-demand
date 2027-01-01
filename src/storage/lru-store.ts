import { isSameFileStat } from "../core/rules";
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
      isSameFileStat(entry, stat) &&
      remoteUrl &&
      entry.remoteUrl === remoteUrl,
  );
}

const isFiniteNum = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);
const isNonEmptyStr = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0;

function sanitizeEntry(raw: unknown): LruManagedEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const e = raw as Record<string, unknown>;
  if (
    !isFiniteNum(e.accessedAt) ||
    e.accessedAt <= 0 ||
    !isFiniteNum(e.size) ||
    e.size <= 0 ||
    !isFiniteNum(e.mtime) ||
    e.mtime < 0 ||
    !isNonEmptyStr(e.remoteUrl) ||
    !isNonEmptyStr(e.remoteVersion)
  ) {
    return null;
  }
  return {
    accessedAt: e.accessedAt,
    size: e.size,
    mtime: e.mtime,
    remoteUrl: e.remoteUrl,
    remoteVersion: e.remoteVersion,
  };
}

interface LruAccessStoreOptions {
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
      const entry = sanitizeEntry(raw);
      if (entry) {
        this.store.items.set(path, entry);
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
    if (
      prev &&
      prev.accessedAt === next.accessedAt &&
      prev.size === next.size &&
      prev.mtime === next.mtime &&
      prev.remoteUrl === next.remoteUrl &&
      prev.remoteVersion === next.remoteVersion
    ) {
      return;
    }
    this.store.put(path, next);
  }

  /** Updates `accessedAt` ONLY if `path` is already tracked as managed. */
  touch(path: string, now = Date.now()): boolean {
    const prev = this.store.items.get(path);
    if (!prev) return false;
    if (prev.accessedAt === now) return true;
    this.store.put(path, { ...prev, accessedAt: now });
    return true;
  }

  delete(path: string): boolean {
    return this.store.delete(path);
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
}
