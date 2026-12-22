import type { PendingUploadRecord } from "../upload/types";
import type { KeyValueTable, TableBatchOps } from "./indexed-db";

function isSafeVaultPath(path: unknown): path is string {
  if (
    typeof path !== "string" ||
    !path ||
    path.startsWith("/") ||
    path.endsWith("/")
  ) {
    return false;
  }
  const segments = path.split("/");
  for (const seg of segments) {
    if (
      !seg ||
      seg === "." ||
      seg === ".." ||
      seg.includes("\\") ||
      seg.includes("\0")
    ) {
      return false;
    }
  }
  return true;
}

function sanitizeRecord(raw: unknown): PendingUploadRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (!isSafeVaultPath(r.path)) return null;
  if (typeof r.ruleId !== "string" || !r.ruleId.trim()) return null;

  const createdAt =
    typeof r.createdAt === "number" && Number.isFinite(r.createdAt)
      ? r.createdAt
      : Date.now();
  const size =
    typeof r.size === "number" && Number.isFinite(r.size) && r.size >= 0
      ? r.size
      : 0;
  const mtime =
    typeof r.mtime === "number" && Number.isFinite(r.mtime) && r.mtime >= 0
      ? r.mtime
      : 0;
  const attempts =
    typeof r.attempts === "number" &&
    Number.isFinite(r.attempts) &&
    r.attempts >= 0
      ? Math.floor(r.attempts)
      : 0;

  return {
    path: r.path,
    ruleId: r.ruleId.trim(),
    createdAt,
    size,
    mtime,
    inFlight: Boolean(r.inFlight),
    attempts,
    lastError: typeof r.lastError === "string" ? r.lastError : null,
    blocked: r.blocked === true ? true : undefined,
  };
}

export interface UploadQueueStoreOptions {
  onPersistError?: (error: Error) => void;
}

/**
 * Device-local persistent store for pending upload records backed by a per-key
 * IndexedDB table.
 * - Reads and protection checks (`isPathPending`) run synchronously against an
 *   in-memory Map preloaded during plugin startup.
 * - Mutations write only affected key(s) asynchronously in serialized O(1)
 *   transactions; callers can `await whenPersisted()` before dispatching PUT.
 * - Persistence failures never crash vault operations, remain observable via
 *   `hasPersistError()` / `getLastPersistError()` / `onPersistError`, and
 *   automatically resync once storage recovers.
 */
export class UploadQueueStore {
  private readonly table: KeyValueTable<PendingUploadRecord>;
  private readonly onPersistError?: (error: Error) => void;
  private readonly items = new Map<string, PendingUploadRecord>();
  private readonly dirtyPuts = new Map<string, PendingUploadRecord>();
  private readonly dirtyDeletes = new Set<string>();
  private dirtyClear = false;
  private needsFullResync = false;
  private lastPersistError: string | null = null;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    table: KeyValueTable<PendingUploadRecord>,
    options: UploadQueueStoreOptions = {},
  ) {
    this.table = table;
    this.onPersistError = options.onPersistError;
  }

  async load(): Promise<void> {
    try {
      const entries = await this.table.getAll();
      if (this.dirtyClear) return;
      for (const [, value] of entries) {
        const sanitized = sanitizeRecord(value);
        if (
          sanitized &&
          !this.dirtyPuts.has(sanitized.path) &&
          !this.dirtyDeletes.has(sanitized.path)
        ) {
          this.items.set(sanitized.path, sanitized);
        }
      }
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.lastPersistError = error.message || "Failed to load upload queue";
      this.onPersistError?.(error);
    }
  }

  isDirty(): boolean {
    return (
      this.needsFullResync ||
      this.dirtyClear ||
      this.dirtyPuts.size > 0 ||
      this.dirtyDeletes.size > 0
    );
  }

  hasPersistError(): boolean {
    return this.lastPersistError !== null;
  }

  getLastPersistError(): string | null {
    return this.lastPersistError;
  }

  /**
   * Flushes pending mutations to the underlying table in order.
   * Returns true if storage is up to date with no persistence errors.
   */
  flush(): Promise<boolean> {
    let ok = true;
    const run = this.writeChain.then(async () => {
      if (!this.isDirty()) {
        ok = this.lastPersistError === null;
        return;
      }

      let ops: TableBatchOps<PendingUploadRecord>;
      if (this.needsFullResync) {
        this.needsFullResync = false;
        this.dirtyClear = false;
        this.dirtyPuts.clear();
        this.dirtyDeletes.clear();
        const puts: Array<[string, PendingUploadRecord]> = [];
        for (const [path, rec] of this.items) {
          puts.push([path, { ...rec }]);
        }
        ops = { clear: true, puts: puts.length > 0 ? puts : undefined };
      } else {
        const clear = this.dirtyClear;
        const puts = Array.from(this.dirtyPuts.entries());
        const deletes = Array.from(this.dirtyDeletes);
        this.dirtyClear = false;
        this.dirtyPuts.clear();
        this.dirtyDeletes.clear();
        ops = {
          clear: clear || undefined,
          puts: puts.length > 0 ? puts : undefined,
          deletes: deletes.length > 0 ? deletes : undefined,
        };
      }

      try {
        await this.table.applyBatch(ops);
        this.lastPersistError = null;
        ok = true;
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        this.needsFullResync = true;
        this.lastPersistError = error.message || "Failed to save upload queue";
        this.onPersistError?.(error);
        ok = false;
      }
    });

    this.writeChain = run;
    return run.then(() => ok);
  }

  /** Waits until all already-scheduled persistence operations have settled. */
  async whenPersisted(): Promise<boolean> {
    await this.writeChain;
    return this.lastPersistError === null && !this.isDirty();
  }

  has(path: string): boolean {
    return this.items.has(path);
  }

  get(path: string): PendingUploadRecord | undefined {
    const rec = this.items.get(path);
    return rec ? { ...rec } : undefined;
  }

  size(): number {
    return this.items.size;
  }

  paths(): ReadonlySet<string> {
    return new Set(this.items.keys());
  }

  list(): PendingUploadRecord[] {
    return Array.from(this.items.values())
      .map((r) => ({ ...r }))
      .sort((a, b) => {
        if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
        return a.path.localeCompare(b.path);
      });
  }

  upsert(record: PendingUploadRecord): void {
    const sanitized = sanitizeRecord(record);
    if (!sanitized) return;
    this.items.set(sanitized.path, sanitized);
    this.dirtyDeletes.delete(sanitized.path);
    this.dirtyPuts.set(sanitized.path, { ...sanitized });
    void this.flush();
  }

  patch(
    path: string,
    updates: Partial<Omit<PendingUploadRecord, "path">>,
  ): PendingUploadRecord | undefined {
    const existing = this.items.get(path);
    if (!existing) return undefined;
    const next: PendingUploadRecord = {
      ...existing,
      ...updates,
      path: existing.path,
    };
    this.items.set(path, next);
    this.dirtyDeletes.delete(path);
    this.dirtyPuts.set(path, { ...next });
    void this.flush();
    return { ...next };
  }

  delete(path: string): boolean {
    if (!this.items.delete(path)) return false;
    this.dirtyPuts.delete(path);
    this.dirtyDeletes.add(path);
    void this.flush();
    return true;
  }

  rename(
    oldPath: string,
    newPath: string,
    newRuleId?: string,
  ): PendingUploadRecord | undefined {
    if (!isSafeVaultPath(newPath)) return undefined;
    const existing = this.items.get(oldPath);
    if (!existing) return undefined;
    if (oldPath === newPath) {
      if (newRuleId && newRuleId !== existing.ruleId) {
        return this.patch(oldPath, { ruleId: newRuleId });
      }
      return { ...existing };
    }
    this.items.delete(oldPath);
    const moved: PendingUploadRecord = {
      ...existing,
      path: newPath,
      ruleId: newRuleId ?? existing.ruleId,
    };
    this.items.set(newPath, moved);
    this.dirtyPuts.delete(oldPath);
    this.dirtyDeletes.add(oldPath);
    this.dirtyDeletes.delete(newPath);
    this.dirtyPuts.set(newPath, { ...moved });
    void this.flush();
    return { ...moved };
  }

  clear(): number {
    const count = this.items.size;
    if (count === 0) return 0;
    this.items.clear();
    this.dirtyPuts.clear();
    this.dirtyDeletes.clear();
    this.dirtyClear = true;
    void this.flush();
    return count;
  }
}
