import type { App } from "obsidian";
import type { PendingUploadRecord } from "../upload/types";
import type { LruManagedEntry } from "./lru-store";

export const UPLOAD_QUEUE_STORE_NAME = "upload_queue";
export const LRU_ACCESS_STORE_NAME = "lru_access";

const DB_NAME_SUFFIX = "-attachments-on-demand";
const DB_VERSION = 1;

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
    const req = globalThis.indexedDB.open(dbName, DB_VERSION);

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

function createIndexedDbTable<T>(
  db: IDBDatabase,
  storeName: string,
): KeyValueTable<T> {
  return {
    getAll(): Promise<Array<[string, T]>> {
      return new Promise((resolve, reject) => {
        let tx: IDBTransaction;
        try {
          tx = db.transaction(storeName, "readonly");
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        const store = tx.objectStore(storeName);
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

        tx.oncomplete = () => resolve(entries);
        tx.onerror = () =>
          reject(
            tx.error ??
              new Error(`IndexedDB read transaction failed on "${storeName}"`),
          );
        tx.onabort = () =>
          reject(
            tx.error ??
              new Error(`IndexedDB read transaction aborted on "${storeName}"`),
          );
      });
    },

    applyBatch(ops: TableBatchOps<T>): Promise<void> {
      const hasPuts = Boolean(ops.puts && ops.puts.length > 0);
      const hasDeletes = Boolean(ops.deletes && ops.deletes.length > 0);
      if (!ops.clear && !hasPuts && !hasDeletes) {
        return Promise.resolve();
      }

      return new Promise((resolve, reject) => {
        let tx: IDBTransaction;
        try {
          tx = db.transaction(storeName, "readwrite");
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        const store = tx.objectStore(storeName);

        try {
          if (ops.clear) {
            store.clear();
          }
          if (ops.deletes) {
            for (const key of ops.deletes) {
              store.delete(key);
            }
          }
          if (ops.puts) {
            for (const [key, value] of ops.puts) {
              store.put(value, key);
            }
          }
        } catch (err) {
          try {
            tx.abort();
          } catch {
            // Ignore abort error.
          }
          reject(err instanceof Error ? err : new Error(String(err)));
          return;
        }

        tx.oncomplete = () => resolve();
        tx.onerror = () =>
          reject(
            tx.error ??
              new Error(`IndexedDB write transaction failed on "${storeName}"`),
          );
        tx.onabort = () =>
          reject(
            tx.error ??
              new Error(`IndexedDB write transaction aborted on "${storeName}"`),
          );
      });
    },
  };
}

export interface OpenLocalDbOptions {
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
  if (typeof globalThis.indexedDB === "undefined") {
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
      close: () => {
        try {
          db.close();
        } catch {
          // Ignore close errors during unload.
        }
      },
    };
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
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
