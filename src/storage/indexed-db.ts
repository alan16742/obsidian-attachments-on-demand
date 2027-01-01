import type { App } from "obsidian";
import { errorMessage } from "../core/rules";
import type { PendingUploadRecord } from "../upload/types";
import type { LruManagedEntry } from "./lru-store";

const UPLOAD_QUEUE_STORE_NAME = "upload_queue";
const LRU_ACCESS_STORE_NAME = "lru_access";

const DB_NAME_SUFFIX = "-attachments-on-demand";
const DB_VERSION = 1;

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(errorMessage(err));
}

export interface TableBatchOps<T> {
  puts?: Array<[string, T]>;
  deletes?: string[];
  clear?: boolean;
}

/**
 * Minimal per-key persistent table abstraction.
 * Implementations execute each batch in a single atomic O(k) transaction
 * (where k is the number of changed keys), never re-serializing unchanged entries.
 */
export interface KeyValueTable<T> {
  getAll(): Promise<Array<[string, T]>>;
  applyBatch(ops: TableBatchOps<T>): Promise<void>;
}

export interface LocalDatabase {
  readonly uploadQueueTable: KeyValueTable<PendingUploadRecord>;
  readonly lruTable: KeyValueTable<LruManagedEntry>;
  close(): void;
}

export function createMemoryTable<T>(
  initial: Record<string, T> = {},
): KeyValueTable<T> {
  const map = new Map<string, T>(Object.entries(initial));
  return {
    async getAll(): Promise<Array<[string, T]>> {
      return Array.from(map.entries());
    },
    async applyBatch(ops: TableBatchOps<T>): Promise<void> {
      if (ops.clear) {
        map.clear();
      }
      if (ops.deletes) {
        for (const key of ops.deletes) {
          map.delete(key);
        }
      }
      if (ops.puts) {
        for (const [key, value] of ops.puts) {
          map.set(key, value);
        }
      }
    },
  };
}

export function createFailingTable<T>(reason: string): KeyValueTable<T> {
  return {
    async getAll(): Promise<Array<[string, T]>> {
      return [];
    },
    async applyBatch(): Promise<void> {
      throw new Error(reason);
    },
  };
}

/**
 * Reads Obsidian's undocumented internal `app.appId` (the same per-vault ID
 * Obsidian's built-in File Recovery uses for `<appId>-backup` IndexedDB).
 * Intentionally fails loud if unavailable instead of generating a localStorage
 * UUID fallback, which would orphan existing IndexedDB state if localStorage
 * is cleared.
 */
export function getObsidianAppId(app: App): string {
  const raw = (app as { appId?: unknown }).appId;
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new Error("Obsidian vault appId is unavailable");
  }
  return raw.trim();
}

export function getObsidianDbName(app: App): string {
  return `${getObsidianAppId(app)}${DB_NAME_SUFFIX}`;
}

function openIndexedDb(dbName: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = window.indexedDB.open(dbName, DB_VERSION);

    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(UPLOAD_QUEUE_STORE_NAME)) {
        db.createObjectStore(UPLOAD_QUEUE_STORE_NAME);
      }
      if (!db.objectStoreNames.contains(LRU_ACCESS_STORE_NAME)) {
        db.createObjectStore(LRU_ACCESS_STORE_NAME);
      }
    };

    req.onsuccess = () => {
      resolve(req.result);
    };

    req.onerror = () => {
      reject(req.error ?? new Error(`Failed to open IndexedDB "${dbName}"`));
    };

    req.onblocked = () => {
      reject(new Error(`IndexedDB "${dbName}" open was blocked`));
    };
  });
}

function runIdbTransaction<TResult>(
  db: IDBDatabase,
  storeName: string,
  mode: IDBTransactionMode,
  opLabel: string,
  work: (store: IDBObjectStore, reject: (err: Error) => void) => TResult,
): Promise<TResult> {
  return new Promise((resolve, reject) => {
    let tx: IDBTransaction;
    try {
      tx = db.transaction(storeName, mode);
    } catch (err) {
      reject(toError(err));
      return;
    }

    let result: TResult;
    try {
      result = work(tx.objectStore(storeName), reject);
    } catch (err) {
      try {
        tx.abort();
      } catch {
        // Ignore abort error.
      }
      reject(toError(err));
      return;
    }

    tx.oncomplete = () => resolve(result);
    tx.onerror = () =>
      reject(
        tx.error ??
          new Error(
            `IndexedDB ${opLabel} transaction failed on "${storeName}"`,
          ),
      );
    tx.onabort = () =>
      reject(
        tx.error ??
          new Error(
            `IndexedDB ${opLabel} transaction aborted on "${storeName}"`,
          ),
      );
  });
}

function createIndexedDbTable<T>(
  db: IDBDatabase,
  storeName: string,
): KeyValueTable<T> {
  return {
    getAll(): Promise<Array<[string, T]>> {
      return runIdbTransaction(
        db,
        storeName,
        "readonly",
        "read",
        (store, reject) => {
          const entries: Array<[string, T]> = [];
          const cursorReq = store.openCursor();
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if (!cursor) return;
            if (typeof cursor.key === "string") {
              entries.push([cursor.key, cursor.value as T]);
            }
            cursor.continue();
          };
          cursorReq.onerror = () => {
            reject(
              cursorReq.error ??
                new Error(`Failed to read IndexedDB store "${storeName}"`),
            );
          };
          return entries;
        },
      );
    },

    applyBatch(ops: TableBatchOps<T>): Promise<void> {
      const hasPuts = Boolean(ops.puts && ops.puts.length > 0);
      const hasDeletes = Boolean(ops.deletes && ops.deletes.length > 0);
      if (!ops.clear && !hasPuts && !hasDeletes) return Promise.resolve();

      return runIdbTransaction(db, storeName, "readwrite", "write", (store) => {
        if (ops.clear) store.clear();
        if (ops.deletes) {
          for (const key of ops.deletes) store.delete(key);
        }
        if (ops.puts) {
          for (const [key, value] of ops.puts) store.put(value, key);
        }
      });
    },
  };
}

interface BufferedStoreOptions<T> {
  debounceMs?: number;
  resyncOnError?: boolean;
  cloneValue?: (value: T) => T;
  onError?: (error: Error) => void;
  fallbackErrorMessage?: string;
}

/**
 * Shared in-memory Map + incremental per-key IndexedDB delta writer used by
 * both `UploadQueueStore` (immediate flush + full-resync recovery) and
 * `LruAccessStore` (debounced best-effort flush).
 */
export class BufferedKeyValueStore<T> {
  readonly items = new Map<string, T>();
  private readonly table: KeyValueTable<T>;
  private readonly debounceMs: number;
  private readonly resyncOnError: boolean;
  private readonly cloneValue: (value: T) => T;
  private readonly onError?: (error: Error) => void;
  private readonly fallbackErrorMessage: string;
  private readonly dirtyPuts = new Map<string, T>();
  private readonly dirtyDeletes = new Set<string>();
  private dirtyClear = false;
  private needsFullResync = false;
  private lastError: string | null = null;
  private flushTimer: number | null = null;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(table: KeyValueTable<T>, options: BufferedStoreOptions<T> = {}) {
    this.table = table;
    this.debounceMs = Math.max(0, options.debounceMs ?? 0);
    this.resyncOnError = Boolean(options.resyncOnError);
    this.cloneValue = options.cloneValue ?? ((v) => v);
    this.onError = options.onError;
    this.fallbackErrorMessage =
      options.fallbackErrorMessage ?? "Failed to persist store";
  }

  async loadEntries(
    onEntry: (key: string, raw: unknown) => void,
    fallbackLoadError: string,
  ): Promise<void> {
    try {
      const entries = await this.table.getAll();
      for (const [key, value] of entries) {
        onEntry(key, value);
      }
    } catch (err) {
      const error = toError(err);
      this.lastError = error.message || fallbackLoadError;
      this.onError?.(error);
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

  getLastError(): string | null {
    return this.lastError;
  }

  put(key: string, value: T): void {
    this.items.set(key, value);
    this.stagePut(key, value);
    this.scheduleFlush();
  }

  delete(key: string): boolean {
    if (!this.items.delete(key)) return false;
    this.stageDelete(key);
    this.scheduleFlush();
    return true;
  }

  clear(): number {
    const count = this.items.size;
    if (count === 0) return 0;
    this.items.clear();
    this.dirtyPuts.clear();
    this.dirtyDeletes.clear();
    this.dirtyClear = true;
    this.scheduleFlush();
    return count;
  }

  stagePut(key: string, value: T): void {
    this.dirtyDeletes.delete(key);
    this.dirtyPuts.set(key, this.cloneValue(value));
  }

  stageDelete(key: string): void {
    this.dirtyPuts.delete(key);
    this.dirtyDeletes.add(key);
  }

  scheduleFlush(): void {
    if (this.debounceMs === 0) {
      void this.flush();
      return;
    }
    if (this.flushTimer !== null) return;
    this.flushTimer = window.setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, this.debounceMs);
  }

  async flush(): Promise<boolean> {
    if (this.flushTimer !== null) {
      window.clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }

    const run = this.writeChain.then(async (): Promise<boolean> => {
      if (!this.isDirty()) {
        return this.lastError === null;
      }

      let ops: TableBatchOps<T>;
      if (this.needsFullResync) {
        this.needsFullResync = false;
        const puts = Array.from(this.items, ([key, val]): [string, T] => [
          key,
          this.cloneValue(val),
        ]);
        ops = { clear: true, puts: puts.length > 0 ? puts : undefined };
      } else {
        ops = {
          clear: this.dirtyClear || undefined,
          puts:
            this.dirtyPuts.size > 0
              ? Array.from(this.dirtyPuts.entries())
              : undefined,
          deletes:
            this.dirtyDeletes.size > 0
              ? Array.from(this.dirtyDeletes)
              : undefined,
        };
      }
      this.dirtyClear = false;
      this.dirtyPuts.clear();
      this.dirtyDeletes.clear();

      try {
        await this.table.applyBatch(ops);
        this.lastError = null;
        return true;
      } catch (err) {
        const error = toError(err);
        if (this.resyncOnError) this.needsFullResync = true;
        this.lastError = error.message || this.fallbackErrorMessage;
        this.onError?.(error);
        return false;
      }
    });

    this.writeChain = run.then(() => undefined);
    return await run;
  }

  async whenPersisted(): Promise<boolean> {
    await this.writeChain;
    return this.lastError === null && !this.isDirty();
  }
}

interface OpenLocalDbOptions {
  onOpenError?: (error: Error) => void;
}

/**
 * Opens the device-local, vault-scoped IndexedDB database for upload queue
 * and LRU access timestamps. Falls back to in-memory tables in non-browser
 * test environments where `indexedDB` is absent; if `indexedDB` exists but
 * fails to open, keeps LRU best-effort in memory and surfaces durability
 * errors on the upload queue table.
 */
export async function openObsidianLocalDb(
  app: App,
  options: OpenLocalDbOptions = {},
): Promise<LocalDatabase> {
  if (typeof window.indexedDB === "undefined") {
    return {
      uploadQueueTable: createMemoryTable<PendingUploadRecord>(),
      lruTable: createMemoryTable<LruManagedEntry>(),
      close: () => {},
    };
  }

  try {
    const dbName = getObsidianDbName(app);
    const db = await openIndexedDb(dbName);
    return {
      uploadQueueTable: createIndexedDbTable<PendingUploadRecord>(
        db,
        UPLOAD_QUEUE_STORE_NAME,
      ),
      lruTable: createIndexedDbTable<LruManagedEntry>(
        db,
        LRU_ACCESS_STORE_NAME,
      ),
      close: () => db.close(),
    };
  } catch (err) {
    const error = toError(err);
    options.onOpenError?.(error);
    return {
      uploadQueueTable: createFailingTable<PendingUploadRecord>(
        `IndexedDB unavailable: ${error.message}`,
      ),
      lruTable: createMemoryTable<LruManagedEntry>(),
      close: () => {},
    };
  }
}
