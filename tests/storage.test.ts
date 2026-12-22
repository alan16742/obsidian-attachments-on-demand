import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import {
  createFailingTable,
  createMemoryTable,
  getObsidianAppId,
  getObsidianDbName,
  LruAccessStore,
  UploadQueueStore,
  type KeyValueTable,
  type TableBatchOps,
} from "../src/storage";
import type { PendingUploadRecord } from "../src/upload/types";

describe("getObsidianAppId / getObsidianDbName", () => {
  it("reads Obsidian's internal app.appId and throws explicitly when unavailable", () => {
    const appWithId = { appId: "abc123def456" } as unknown as App;
    expect(getObsidianAppId(appWithId)).toBe("abc123def456");
    expect(getObsidianDbName(appWithId)).toBe(
      "abc123def456-attachments-on-demand",
    );

    expect(() => getObsidianAppId({} as unknown as App)).toThrow(
      "Obsidian vault appId is unavailable",
    );
    expect(() =>
      getObsidianAppId({ appId: "   " } as unknown as App),
    ).toThrow("Obsidian vault appId is unavailable");
  });
});

describe("LruAccessStore", () => {
  it("flushes only dirty delta keys per transaction (O(delta), not O(N)) and restores across restarts", async () => {
    const initial: Record<string, number> = {};
    for (let i = 0; i < 100; i++) {
      initial[`_ignore/assets/existing-${i}.png`] = 1000 + i;
    }

    const base = createMemoryTable<number>(initial);
    const batches: Array<TableBatchOps<number>> = [];
    const tracked: KeyValueTable<number> = {
      getAll: () => base.getAll(),
      applyBatch: async (ops) => {
        batches.push(ops);
        await base.applyBatch(ops);
      },
    };

    const store1 = new LruAccessStore(tracked, { debounceMs: 50 });
    await store1.load();
    expect(store1.size()).toBe(100);

    store1.touch("_ignore/assets/a.png", 5000);
    store1.touch("_ignore/assets/b.png", 6000);
    store1.touch("_ignore/assets/a.png", 7000);

    // Hot-path touches are debounced rather than hitting storage every call.
    expect(batches).toHaveLength(0);

    // Flushing writes ONLY the 2 changed keys, not all 102 entries.
    await store1.destroy();
    expect(batches).toHaveLength(1);
    expect(batches[0].puts?.sort(([a], [b]) => a.localeCompare(b))).toEqual([
      ["_ignore/assets/a.png", 7000],
      ["_ignore/assets/b.png", 6000],
    ]);
    expect(batches[0].deletes).toBeUndefined();

    // Reload cleanly in a new instance.
    const store2 = new LruAccessStore(tracked, { debounceMs: 0 });
    await store2.load();
    expect(store2.size()).toBe(102);
    expect(store2.get("_ignore/assets/a.png")).toBe(7000);
    expect(store2.get("_ignore/assets/b.png")).toBe(6000);

    // Rename writes only 1 delete + 1 put.
    store2.rename("_ignore/assets/b.png", "_ignore/assets/b-renamed.png");
    await store2.flush();
    expect(store2.get("_ignore/assets/b.png")).toBeUndefined();
    expect(store2.get("_ignore/assets/b-renamed.png")).toBe(6000);
    expect(batches[1]).toEqual({
      puts: [["_ignore/assets/b-renamed.png", 6000]],
      deletes: ["_ignore/assets/b.png"],
    });

    // Prune emits only the deleted keys.
    const pruned = store2.prune(new Set(["_ignore/assets/b-renamed.png"]));
    await store2.flush();
    expect(pruned).toBe(101);
    expect(store2.size()).toBe(1);
    expect(batches[2].puts).toBeUndefined();
    expect(batches[2].deletes?.length).toBe(101);
  });

  it("logs and absorbs persistence errors without throwing (best-effort cache)", async () => {
    const lruLogs: string[] = [];
    const lru = new LruAccessStore(createFailingTable<number>("IDB quota"), {
      debounceMs: 0,
      log: (m, ...a) => lruLogs.push([m, ...a].join(" ")),
    });
    lru.touch("_ignore/assets/a.png", 1234);
    await lru.flush();
    expect(lru.get("_ignore/assets/a.png")).toBe(1234);
    expect(lruLogs.some((m) => m.includes("IDB quota"))).toBe(true);
  });
});

describe("UploadQueueStore", () => {
  it("persists per-key O(1) batches, atomically migrates on rename, and rejects unsafe paths", async () => {
    const base = createMemoryTable<PendingUploadRecord>();
    const batches: Array<TableBatchOps<PendingUploadRecord>> = [];
    const tracked: KeyValueTable<PendingUploadRecord> = {
      getAll: () => base.getAll(),
      applyBatch: async (ops) => {
        batches.push(ops);
        await base.applyBatch(ops);
      },
    };

    const store1 = new UploadQueueStore(tracked);
    await store1.load();

    store1.upsert({
      path: "_ignore/assets/pic.png",
      ruleId: "rule-1",
      createdAt: 100,
      size: 512,
      mtime: 100,
      inFlight: false,
      attempts: 0,
      lastError: null,
    });
    store1.upsert({
      path: "_ignore/assets/other.png",
      ruleId: "rule-1",
      createdAt: 101,
      size: 256,
      mtime: 101,
      inFlight: false,
      attempts: 0,
      lastError: null,
    });
    store1.upsert({
      path: "../escape.png",
      ruleId: "rule-1",
      createdAt: 102,
      size: 10,
      mtime: 102,
      inFlight: false,
      attempts: 0,
      lastError: null,
    });
    await store1.whenPersisted();

    expect(store1.size()).toBe(2);
    expect(store1.has("_ignore/assets/pic.png")).toBe(true);
    expect(store1.has("../escape.png")).toBe(false);

    // Reload from backing table.
    const store2 = new UploadQueueStore(tracked);
    await store2.load();
    expect(store2.get("_ignore/assets/pic.png")?.size).toBe(512);

    // Patching 1 record writes ONLY that 1 key (not the unchanged other.png).
    batches.length = 0;
    store2.patch("_ignore/assets/pic.png", { inFlight: true, attempts: 1 });
    await store2.whenPersisted();
    expect(batches).toHaveLength(1);
    expect(batches[0].puts?.map(([k]) => k)).toEqual(["_ignore/assets/pic.png"]);

    // Rename writes 1 delete + 1 put in a single atomic batch.
    batches.length = 0;
    store2.rename("_ignore/assets/pic.png", "_ignore/assets/pic_1.png", "rule-2");
    await store2.whenPersisted();
    expect(batches).toHaveLength(1);
    expect(batches[0].deletes).toEqual(["_ignore/assets/pic.png"]);
    expect(batches[0].puts?.map(([k]) => k)).toEqual(["_ignore/assets/pic_1.png"]);

    const store3 = new UploadQueueStore(tracked);
    await store3.load();
    expect(store3.has("_ignore/assets/pic.png")).toBe(false);
    expect(store3.get("_ignore/assets/pic_1.png")).toMatchObject({
      path: "_ignore/assets/pic_1.png",
      ruleId: "rule-2",
      inFlight: true,
      attempts: 1,
    });

    expect(store3.clear()).toBe(2);
    await store3.whenPersisted();

    const store4 = new UploadQueueStore(tracked);
    await store4.load();
    expect(store4.size()).toBe(0);
  });

  it("surfaces persistence errors without losing in-memory state and resyncs cleanly on recovery", async () => {
    let failSaves = true;
    const backing = createMemoryTable<PendingUploadRecord>();
    const flakyTable: KeyValueTable<PendingUploadRecord> = {
      getAll: () => backing.getAll(),
      applyBatch: async (ops) => {
        if (failSaves) {
          throw new Error("IndexedDB write failed");
        }
        await backing.applyBatch(ops);
      },
    };

    const reportedErrors: string[] = [];
    const queue = new UploadQueueStore(flakyTable, {
      onPersistError: (err) => reportedErrors.push(err.message),
    });

    queue.upsert({
      path: "_ignore/assets/important.png",
      ruleId: "rule-1",
      createdAt: 100,
      size: 2048,
      mtime: 100,
      inFlight: false,
      attempts: 0,
      lastError: null,
    });

    expect(await queue.whenPersisted()).toBe(false);
    expect(queue.has("_ignore/assets/important.png")).toBe(true);
    expect(queue.isDirty()).toBe(true);
    expect(queue.hasPersistError()).toBe(true);
    expect(queue.getLastPersistError()).toBe("IndexedDB write failed");
    expect(reportedErrors).toEqual(["IndexedDB write failed"]);

    // Once storage recovers, flush() performs a full resync and clears error state.
    failSaves = false;
    expect(await queue.flush()).toBe(true);
    expect(queue.isDirty()).toBe(false);
    expect(queue.hasPersistError()).toBe(false);
    expect(queue.getLastPersistError()).toBeNull();

    const reloaded = new UploadQueueStore(backing);
    await reloaded.load();
    expect(reloaded.get("_ignore/assets/important.png")?.size).toBe(2048);
  });
});
