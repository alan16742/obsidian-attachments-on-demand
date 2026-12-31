import { isSafeRelativePath } from "../core/rules";
import type { PendingUploadRecord } from "../upload/types";
import { BufferedKeyValueStore, type KeyValueTable } from "./indexed-db";

function sanitizeRecord(raw: unknown): PendingUploadRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (!isSafeRelativePath(r.path)) return null;
  if (typeof r.ruleId !== "string" || !r.ruleId.trim()) return null;

  const nonNeg = (val: unknown, fallback: number): number =>
    typeof val === "number" && Number.isFinite(val) && val >= 0
      ? val
      : fallback;

  return {
    path: r.path,
    ruleId: r.ruleId.trim(),
    createdAt:
      typeof r.createdAt === "number" && Number.isFinite(r.createdAt)
        ? r.createdAt
        : Date.now(),
    size: nonNeg(r.size, 0),
    mtime: nonNeg(r.mtime, 0),
    inFlight: Boolean(r.inFlight),
    attempts: Math.floor(nonNeg(r.attempts, 0)),
    lastError: typeof r.lastError === "string" ? r.lastError : null,
    blocked: r.blocked === true ? true : undefined,
  };
}

export interface UploadQueueStoreOptions {
  onPersistError?: (error: Error) => void;
}

/**
 * Device-local persistent store for pending upload records backed by a per-key
 * IndexedDB table. Reads run synchronously against an in-memory Map; mutations
 * persist in serialized O(1) transactions with full-resync recovery on failure.
 */
export class UploadQueueStore {
  private readonly store: BufferedKeyValueStore<PendingUploadRecord>;

  constructor(
    table: KeyValueTable<PendingUploadRecord>,
    options: UploadQueueStoreOptions = {},
  ) {
    this.store = new BufferedKeyValueStore(table, {
      debounceMs: 0,
      resyncOnError: true,
      cloneValue: (r) => ({ ...r }),
      onError: options.onPersistError,
      fallbackErrorMessage: "Failed to save upload queue",
    });
  }

  async load(): Promise<void> {
    await this.store.loadEntries((_, value) => {
      const sanitized = sanitizeRecord(value);
      if (sanitized) this.store.items.set(sanitized.path, sanitized);
    }, "Failed to load upload queue");
  }

  isDirty(): boolean {
    return this.store.isDirty();
  }

  hasPersistError(): boolean {
    return this.store.getLastError() !== null;
  }

  getLastPersistError(): string | null {
    return this.store.getLastError();
  }

  flush(): Promise<boolean> {
    return this.store.flush();
  }

  whenPersisted(): Promise<boolean> {
    return this.store.whenPersisted();
  }

  has(path: string): boolean {
    return this.store.items.has(path);
  }

  get(path: string): PendingUploadRecord | undefined {
    const rec = this.store.items.get(path);
    return rec ? { ...rec } : undefined;
  }

  size(): number {
    return this.store.items.size;
  }

  /** Zero-copy readonly iteration over queued records without cloning or sorting. */
  values(): IterableIterator<Readonly<PendingUploadRecord>> {
    return this.store.items.values();
  }

  list(): PendingUploadRecord[] {
    return Array.from(this.store.items.values())
      .map((r) => ({ ...r }))
      .sort((a, b) => a.createdAt - b.createdAt || a.path.localeCompare(b.path));
  }

  upsert(record: PendingUploadRecord): void {
    const sanitized = sanitizeRecord(record);
    if (!sanitized) return;
    this.store.items.set(sanitized.path, sanitized);
    this.store.stagePut(sanitized.path, sanitized);
    this.store.scheduleFlush();
  }

  patch(
    path: string,
    updates: Partial<Omit<PendingUploadRecord, "path">>,
  ): PendingUploadRecord | undefined {
    const existing = this.store.items.get(path);
    if (!existing) return undefined;
    const next: PendingUploadRecord = {
      ...existing,
      ...updates,
      path: existing.path,
    };
    this.store.items.set(path, next);
    this.store.stagePut(path, next);
    this.store.scheduleFlush();
    return { ...next };
  }

  delete(path: string): boolean {
    if (!this.store.items.delete(path)) return false;
    this.store.stageDelete(path);
    this.store.scheduleFlush();
    return true;
  }

  rename(
    oldPath: string,
    newPath: string,
    newRuleId?: string,
  ): PendingUploadRecord | undefined {
    if (!isSafeRelativePath(newPath)) return undefined;
    const existing = this.store.items.get(oldPath);
    if (!existing) return undefined;
    if (oldPath === newPath) {
      return newRuleId && newRuleId !== existing.ruleId
        ? this.patch(oldPath, { ruleId: newRuleId })
        : { ...existing };
    }
    this.store.items.delete(oldPath);
    const moved: PendingUploadRecord = {
      ...existing,
      path: newPath,
      ruleId: newRuleId ?? existing.ruleId,
    };
    this.store.items.set(newPath, moved);
    this.store.stageDelete(oldPath);
    this.store.stagePut(newPath, moved);
    this.store.scheduleFlush();
    return { ...moved };
  }

  clear(): number {
    const count = this.store.items.size;
    if (count === 0) return 0;
    this.store.items.clear();
    this.store.stageClear();
    this.store.scheduleFlush();
    return count;
  }
}
