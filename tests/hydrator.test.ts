import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import type { App, Menu, RequestUrlParam, RequestUrlResponse } from "obsidian";
import { TFile, TFolder } from "./mocks/obsidian";
import { PluginActions } from "../src/commands";
import { createMapSecretResolver } from "../src/core/secrets";
import { InternalWriteSuppressor } from "../src/core/write-suppressor";
import {
  dehydrateFiles,
  getCacheUsage,
  PlaceholderHydrator,
  previewDehydrateFiles,
} from "../src/download";
import { syncPlaceholdersForRule } from "../src/download/placeholder-sync";
import { DEFAULT_SETTINGS } from "../src/core/settings";
import type { FolderRule } from "../src/core/types";

const sampleRule: FolderRule = {
  id: "r1",
  provider: "webdav",
  localFolder: "_ignore/assets",
  remoteBaseUrl: "https://example.com/dav/assets",
  enabled: true,
  useBasicAuth: false,
  customHeaders: {},
};

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((r) => setTimeout(r, 2));
  }
}

function createTestEnv(initialSizes: Record<string, number>) {
  const storage = new Map<string, Uint8Array>();
  const dirs = new Set<string>();
  const tfiles = new Map<string, TFile>();
  let mtime = 1000;

  for (const [p, size] of Object.entries(initialSizes)) {
    const bytes = new Uint8Array(size);
    storage.set(p, bytes);
    tfiles.set(p, new TFile(p, size, mtime++));
    const lastSlash = p.lastIndexOf("/");
    if (lastSlash > 0) {
      dirs.add(p.slice(0, lastSlash));
    }
  }

  const adapter = {
    async exists(p: string) {
      return storage.has(p) || dirs.has(p);
    },
    async mkdir(p: string) {
      dirs.add(p);
    },
    async rmdir(p: string) {
      dirs.delete(p);
    },
    async writeBinary(p: string, data: ArrayBuffer) {
      const bytes = new Uint8Array(data.slice(0));
      storage.set(p, bytes);
      const tf = tfiles.get(p);
      if (tf) {
        tf.stat.size = bytes.byteLength;
        tf.stat.mtime = mtime++;
      }
    },
    async appendBinary() {},
    async remove(p: string) {
      storage.delete(p);
    },
    async rename() {},
    async stat(p: string) {
      const b = storage.get(p);
      const tf = tfiles.get(p);
      return b
        ? {
            type: "file" as const,
            size: b.byteLength,
            mtime: tf ? tf.stat.mtime : mtime,
            ctime: 1000,
          }
        : null;
    },
    async list(dir: string) {
      const out: string[] = [];
      const prefix = `${dir}/`;
      for (const p of storage.keys()) {
        if (p.startsWith(prefix)) out.push(p);
      }
      return { files: out, folders: [] };
    },
  };

  const app = {
    vault: {
      adapter,
      getFiles() {
        return Array.from(tfiles.values());
      },
      async modifyBinary(file: TFile, buf: ArrayBuffer) {
        await adapter.writeBinary(file.path, buf);
      },
      async createFolder(p: string) {
        dirs.add(p);
      },
      async createBinary(p: string, buf: ArrayBuffer) {
        const bytes = new Uint8Array(buf.slice(0));
        storage.set(p, bytes);
        tfiles.set(p, new TFile(p, bytes.byteLength, mtime++));
      },
      async delete(file: TFile) {
        storage.delete(file.path);
        tfiles.delete(file.path);
      },
      getAbstractFileByPath(p: string) {
        return tfiles.get(p) ?? null;
      },
    },
    workspace: {
      iterateAllLeaves() {},
    },
    secretStorage: {
      getSecret: () => null,
      setSecret: () => {},
      listSecrets: () => [],
    },
  } as unknown as App;

  return { app, storage, tfiles };
}

describe("PlaceholderHydrator (0-byte rule mode)", () => {
  it("skips non-empty files synchronously, deduplicates concurrent 0-byte hydration, and re-enables after dehydration", async () => {
    const { app, tfiles } = createTestEnv({
      "_ignore/assets/small.svg": 64,
      "_ignore/assets/pics/pic.jpg": 0,
    });

    const requestedUrls: string[] = [];
    const requestFn = async (
      req: RequestUrlParam,
    ): Promise<RequestUrlResponse> => {
      requestedUrls.push(req.url);
      const jpg = new Uint8Array(1024);
      jpg[0] = 0xff;
      jpg[1] = 0xd8;
      return {
        status: 206,
        headers: {
          "content-type": "image/jpeg",
          "content-range": "bytes 0-1023/1024",
        },
        arrayBuffer: jpg.buffer,
        json: null,
        text: "",
      };
    };

    const hydrator = new PlaceholderHydrator(
      app,
      { ...DEFAULT_SETTINGS, rules: [sampleRule], showErrorNotices: false },
      requestFn,
    );

    const orig = (f: TFile) => `app://local/${f.path}?${f.stat.mtime}`;

    // Non-empty 64-byte SVG is skipped immediately without returning a sentinel!
    const svgFile = tfiles.get("_ignore/assets/small.svg")!;
    expect(hydrator.interceptGetResourcePath(svgFile, orig)).toBe(
      orig(svgFile),
    );

    // Concurrent calls for 0-byte pic.jpg share one download & one sentinel
    const jpgFile = tfiles.get("_ignore/assets/pics/pic.jpg")!;
    const s1 = hydrator.interceptGetResourcePath(jpgFile, orig);
    const s2 = hydrator.interceptGetResourcePath(jpgFile, orig);
    expect(s1.startsWith("blob:")).toBe(true);
    expect(s1).toBe(s2);

    await waitUntil(
      () => hydrator.getStats().pending === 0 && jpgFile.stat.size === 1024,
    );

    expect(requestedUrls).toEqual([
      "https://example.com/dav/assets/pics/pic.jpg",
    ]);
    expect(jpgFile.stat.size).toBe(1024);
    expect(hydrator.interceptGetResourcePath(jpgFile, orig)).toBe(
      orig(jpgFile),
    );

    // Dehydrate back to 0 bytes -> automatically becomes a candidate again!
    jpgFile.stat.size = 0;
    expect(hydrator.isCandidate(jpgFile)).toBe(true);

    await hydrator.destroy();
  });

  it("enforces failure cooldown and allows manual retryFailed()", async () => {
    const { app, tfiles } = createTestEnv({
      "_ignore/assets/missing.jpg": 0,
    });

    const requestFn = async (): Promise<RequestUrlResponse> => ({
      status: 404,
      headers: {},
      arrayBuffer: new ArrayBuffer(0),
      json: null,
      text: "Not Found",
    });

    const hydrator = new PlaceholderHydrator(
      app,
      {
        ...DEFAULT_SETTINGS,
        rules: [sampleRule],
        showErrorNotices: false,
        failureCooldownSeconds: 60,
      },
      requestFn,
    );

    const orig = (f: TFile) => `app://local/${f.path}?${f.stat.mtime}`;
    const file = tfiles.get("_ignore/assets/missing.jpg")!;
    const sentinel = hydrator.interceptGetResourcePath(file, orig);
    expect(sentinel.startsWith("blob:")).toBe(true);

    await waitUntil(
      () =>
        hydrator.getStats().pending === 0 && hydrator.getStats().failed === 1,
    );
    expect(file.stat.size).toBe(0);
    expect(hydrator.isCandidate(file)).toBe(false);

    expect(hydrator.retryFailed()).toBe(1);
    expect(hydrator.isCandidate(file)).toBe(true);

    await hydrator.destroy();
  });

  it("preserves URL hash fragments like #t=0.001 when replacing video src", async () => {
    const { app, tfiles } = createTestEnv({
      "_ignore/assets/media/clip.mp4": 0,
    });

    const mp4Bytes = new Uint8Array(1024);
    const requestFn = async (): Promise<RequestUrlResponse> => ({
      status: 206,
      headers: {
        "content-type": "video/mp4",
        "content-range": "bytes 0-1023/1024",
      },
      arrayBuffer: mp4Bytes.buffer,
      json: null,
      text: "",
    });

    let loaded = false;
    let currentSrc = "";
    const fakeVideo = {
      tagName: "VIDEO",
      getAttribute(name: string) {
        return name === "src" ? currentSrc : null;
      },
      setAttribute(name: string, val: string) {
        if (name === "src") currentSrc = val;
      },
      load() {
        loaded = true;
      },
    };
    const fakeDoc = {
      querySelectorAll() {
        return [fakeVideo];
      },
    };
    (
      app.workspace as unknown as {
        iterateAllLeaves: (cb: (l: unknown) => void) => void;
      }
    ).iterateAllLeaves = (cb) =>
      cb({ view: { containerEl: { ownerDocument: fakeDoc } } });

    const hydrator = new PlaceholderHydrator(
      app,
      { ...DEFAULT_SETTINGS, rules: [sampleRule], showErrorNotices: false },
      requestFn,
    );

    const orig = (f: TFile) =>
      `http://localhost/_capacitor_file_/${f.path}?${f.stat.mtime}`;
    const file = tfiles.get("_ignore/assets/media/clip.mp4")!;
    const sentinel = hydrator.interceptGetResourcePath(file, orig);
    currentSrc = `${sentinel}#t=0.001`;

    await waitUntil(() => hydrator.getStats().pending === 0 && loaded);

    expect(currentSrc).toBe(`${orig(file)}#t=0.001`);
    expect(loaded).toBe(true);

    await hydrator.destroy();
  });

  it("protects concurrently hydrated files from evicting each other via grace period, while manual trim still evicts", async () => {
    const size600K = 600 * 1024;
    const size700K = 700 * 1024;
    const { app, tfiles } = createTestEnv({
      "_ignore/assets/old.jpg": size600K,
      "_ignore/assets/a.jpg": 0,
      "_ignore/assets/b.jpg": 0,
    });

    let releaseB: () => void = () => {};
    const bPaused = new Promise<void>((resolve) => {
      releaseB = resolve;
    });

    const requestFn = async (
      req: RequestUrlParam,
    ): Promise<RequestUrlResponse> => {
      // Hold b.jpg until a.jpg has already left `pending`
      if (req.url.endsWith("/b.jpg")) {
        await bPaused;
      }
      const bytes = new Uint8Array(size700K);
      bytes[0] = 0xff;
      bytes[1] = 0xd8;
      return {
        status: 206,
        headers: {
          "content-type": "image/jpeg",
          "content-range": `bytes 0-${size700K - 1}/${size700K}`,
        },
        arrayBuffer: bytes.buffer,
        json: null,
        text: "",
      };
    };

    const hydrator = new PlaceholderHydrator(
      app,
      {
        ...DEFAULT_SETTINGS,
        rules: [sampleRule],
        maxLocalCacheMB: 1, // 1 MiB cap; a + b = 1.4 MiB > 1 MiB
        showErrorNotices: false,
      },
      requestFn,
    );

    const orig = (f: TFile) => `app://local/${f.path}?${f.stat.mtime}`;
    const fileA = tfiles.get("_ignore/assets/a.jpg")!;
    const fileB = tfiles.get("_ignore/assets/b.jpg")!;
    const oldFile = tfiles.get("_ignore/assets/old.jpg")!;

    // Mark pre-existing old.jpg as previously managed so it participates in LRU eviction.
    hydrator.markFileManaged(
      oldFile.path,
      {
        size: oldFile.stat.size,
        mtime: oldFile.stat.mtime,
        remoteUrl: "https://example.com/dav/assets/old.jpg",
      },
      100,
    );

    hydrator.interceptGetResourcePath(fileA, orig);
    hydrator.interceptGetResourcePath(fileB, orig);

    // Wait for a.jpg to finish hydrating and leave `pending`, then release b.jpg
    await waitUntil(() => !hydrator.isPathPending(fileA.path));
    releaseB();
    await waitUntil(() => hydrator.getStats().pending === 0);

    // Flush the FIFO evictionQueue with grace period enabled so b.jpg's async eviction completes
    await hydrator.enforceCacheLimit(undefined, { respectGracePeriod: true });

    // Old file was evicted, while BOTH concurrently hydrated files survived!
    expect(oldFile.stat.size).toBe(0);
    expect(fileA.stat.size).toBe(size700K);
    expect(fileB.stat.size).toBe(size700K);

    // Manual Trim now (default respectGracePeriod: false) DOES trim down to <= 1 MiB
    const trimmed = await hydrator.enforceCacheLimit();
    expect(trimmed.dehydratedFiles).toBe(1);
    expect(fileA.stat.size + fileB.stat.size).toBeLessThanOrEqual(1024 * 1024);

    await hydrator.destroy();
  });

  it("evaluates protection live inside evictionQueue when hydration starts after eviction is queued, and continues past per-file errors", async () => {
    const size700K = 700 * 1024;
    const { app, tfiles } = createTestEnv({
      "_ignore/assets/locked.jpg": size700K,
      "_ignore/assets/evictable.jpg": size700K,
      "_ignore/assets/new.jpg": 0,
    });

    const lockedFile = tfiles.get("_ignore/assets/locked.jpg")!;
    const evictableFile = tfiles.get("_ignore/assets/evictable.jpg")!;
    const newFile = tfiles.get("_ignore/assets/new.jpg")!;

    // Deterministic mtime order: locked (oldest) -> evictable
    lockedFile.stat.mtime = 100;
    evictableFile.stat.mtime = 200;

    let markEvictablePaused: () => void = () => {};
    const evictablePaused = new Promise<void>((r) => {
      markEvictablePaused = r;
    });
    let releaseSlowDehydrate: () => void = () => {};
    const slowDehydrateGate = new Promise<void>((r) => {
      releaseSlowDehydrate = r;
    });

    const origModifyBinary = app.vault.modifyBinary.bind(app.vault);
    app.vault.modifyBinary = async (file: TFile, buf: ArrayBuffer) => {
      if (file.path === lockedFile.path && buf.byteLength === 0) {
        throw new Error("EBUSY: file locked");
      }
      if (file.path === evictableFile.path && buf.byteLength === 0) {
        markEvictablePaused();
        await slowDehydrateGate;
      }
      await origModifyBinary(file, buf);
    };

    const requestFn = async (): Promise<RequestUrlResponse> => {
      const bytes = new Uint8Array(size700K);
      bytes[0] = 0xff;
      bytes[1] = 0xd8;
      return {
        status: 206,
        headers: {
          "content-type": "image/jpeg",
          "content-range": `bytes 0-${size700K - 1}/${size700K}`,
        },
        arrayBuffer: bytes.buffer,
        json: null,
        text: "",
      };
    };

    const hydrator = new PlaceholderHydrator(
      app,
      {
        ...DEFAULT_SETTINGS,
        rules: [sampleRule],
        maxLocalCacheMB: 1, // 1 MiB
        showErrorNotices: false,
      },
      requestFn,
    );

    const orig = (f: TFile) => `app://local/${f.path}?${f.stat.mtime}`;

    hydrator.markFileManaged(
      lockedFile.path,
      {
        size: lockedFile.stat.size,
        mtime: lockedFile.stat.mtime,
        remoteUrl: "https://example.com/dav/assets/locked.jpg",
      },
      100,
    );
    hydrator.markFileManaged(
      evictableFile.path,
      {
        size: evictableFile.stat.size,
        mtime: evictableFile.stat.mtime,
        remoteUrl: "https://example.com/dav/assets/evictable.jpg",
      },
      200,
    );

    // 1) eviction1 starts: locked.jpg throws (logged, loop continues), evictable.jpg pauses
    const eviction1 = hydrator.enforceCacheLimit();
    await evictablePaused;

    // 2) Queue eviction2 BEFORE new.jpg even starts hydrating (total will exceed 1 MiB once new.jpg hydrates)
    const eviction2 = hydrator.enforceCacheLimit(undefined, {
      respectGracePeriod: true,
    });

    // 3) While eviction1 is paused and eviction2 is queued, hydrate new.jpg via the public entry point
    hydrator.interceptGetResourcePath(newFile, orig);
    await waitUntil(
      () => hydrator.getStats().pending === 0 && newFile.stat.size === size700K,
    );

    // 4) Resume eviction1 and wait for both queued evictions to complete
    releaseSlowDehydrate();
    const [res1, res2] = await Promise.all([eviction1, eviction2]);

    // locked.jpg errored without breaking eviction; evictable.jpg was dehydrated;
    // new.jpg was protected when eviction2 actually executed (even though it started after eviction2 was queued!)
    expect(res1.dehydratedFiles).toBe(1);
    expect(res2.dehydratedFiles).toBe(0);
    expect(lockedFile.stat.size).toBe(size700K);
    expect(evictableFile.stat.size).toBe(0);
    expect(newFile.stat.size).toBe(size700K);

    await hydrator.destroy();
  });

  it("cleanupStaleTempFiles cleans stale .part files across all configured rule .aod-tmp dirs", async () => {
    const secondRule: FolderRule = {
      id: "r2",
      provider: "webdav",
      localFolder: "_ignore/docs",
      remoteBaseUrl: "https://example.com/dav/docs",
      enabled: false,
      useBasicAuth: false,
      customHeaders: {},
    };
    const staleA = "_ignore/assets/.aod-tmp/old.mp4.part";
    const staleB = "_ignore/docs/.aod-tmp/crash.pdf.part";
    const { app, storage } = createTestEnv({
      [staleA]: 1024,
      [staleB]: 2048,
    });

    const hydrator = new PlaceholderHydrator(app, {
      ...DEFAULT_SETTINGS,
      rules: [sampleRule, secondRule],
      showErrorNotices: false,
    });

    await hydrator.cleanupStaleTempFiles();
    expect(storage.has(staleA)).toBe(false);
    expect(storage.has(staleB)).toBe(false);

    await hydrator.destroy();
  });

  it("cleanupStaleTempFiles cleans ./ subfolder .aod-tmp dirs via getAllLoadedFiles (including empty TFolder) and via getFiles fallback", async () => {
    const subfolderRule: FolderRule = {
      id: "sub",
      provider: "webdav",
      localFolder: "./assets",
      remoteBaseUrl: "https://example.com/dav/vault",
      enabled: true,
      useBasicAuth: false,
      customHeaders: {},
    };
    const staleEmptyDir = "projects/empty-note/assets/.aod-tmp/orphan.mp4.part";
    const staleWithFile = "projects/alpha/assets/.aod-tmp/interrupted.mp4.part";
    const { app, storage, tfiles } = createTestEnv({
      [staleEmptyDir]: 512,
      [staleWithFile]: 1024,
      "projects/alpha/assets/photo.jpg": 100,
    });

    // Without getAllLoadedFiles (fallback to getFiles), file-backed matched folders are cleaned.
    const hydratorFallback = new PlaceholderHydrator(app, {
      ...DEFAULT_SETTINGS,
      rules: [subfolderRule],
      showErrorNotices: false,
    });
    await hydratorFallback.cleanupStaleTempFiles();
    expect(storage.has(staleWithFile)).toBe(false);
    expect(storage.has(staleEmptyDir)).toBe(true);
    await hydratorFallback.destroy();

    // With getAllLoadedFiles returning TFolder + TFile, empty matched folders are also cleaned in one pass.
    (
      app.vault as unknown as {
        getAllLoadedFiles: () => Array<TFile | TFolder>;
      }
    ).getAllLoadedFiles = () => [
      new TFolder("projects/empty-note/assets"),
      ...Array.from(tfiles.values()),
    ];
    const hydratorLoaded = new PlaceholderHydrator(app, {
      ...DEFAULT_SETTINGS,
      rules: [subfolderRule],
      showErrorNotices: false,
    });
    await hydratorLoaded.cleanupStaleTempFiles();
    expect(storage.has(staleEmptyDir)).toBe(false);
    await hydratorLoaded.destroy();
  });

  it("never marks offline local-only files as managed on open/render and never evicts them even when exceeding cache cap", async () => {
    const size800K = 800 * 1024;
    const size600K = 600 * 1024;
    const { app, tfiles } = createTestEnv({
      "_ignore/assets/offline-added.jpg": size800K,
      "_ignore/assets/old-managed.jpg": size600K,
      "_ignore/assets/fresh.jpg": 0,
    });

    const requestFn = async (): Promise<RequestUrlResponse> => {
      const bytes = new Uint8Array(size600K);
      bytes[0] = 0xff;
      bytes[1] = 0xd8;
      return {
        status: 206,
        headers: {
          "content-type": "image/jpeg",
          "content-range": `bytes 0-${size600K - 1}/${size600K}`,
        },
        arrayBuffer: bytes.buffer,
        json: null,
        text: "",
      };
    };

    const hydrator = new PlaceholderHydrator(
      app,
      {
        ...DEFAULT_SETTINGS,
        rules: [sampleRule],
        maxLocalCacheMB: 1, // 1 MiB cap; offline-added (800K) + old-managed (600K) + fresh (600K)
        showErrorNotices: false,
      },
      requestFn,
    );

    const orig = (f: TFile) => `app://local/${f.path}?${f.stat.mtime}`;
    const offlineFile = tfiles.get("_ignore/assets/offline-added.jpg")!;
    const oldManaged = tfiles.get("_ignore/assets/old-managed.jpg")!;
    const freshFile = tfiles.get("_ignore/assets/fresh.jpg")!;

    hydrator.markFileManaged(
      oldManaged.path,
      {
        size: oldManaged.stat.size,
        mtime: oldManaged.stat.mtime,
        remoteUrl: "https://example.com/dav/assets/old-managed.jpg",
      },
      100,
    );

    // Viewing/opening offline-added file must NOT mark it managed.
    hydrator.interceptGetResourcePath(offlineFile, orig);
    hydrator.onFileOpened(offlineFile);
    expect(hydrator.getManagedEntries().has(offlineFile.path)).toBe(false);

    // Hydrating fresh.jpg triggers async eviction (old-managed 600K + fresh 600K = 1.2 MiB > 1 MiB).
    hydrator.interceptGetResourcePath(freshFile, orig);
    await waitUntil(
      () =>
        hydrator.getStats().pending === 0 && freshFile.stat.size === size600K,
    );
    await hydrator.enforceCacheLimit(undefined, { respectGracePeriod: true });

    // old-managed was evicted; fresh survived; offline-added was NEVER evicted and did NOT crowd out fresh!
    expect(oldManaged.stat.size).toBe(0);
    expect(freshFile.stat.size).toBe(size600K);
    expect(offlineFile.stat.size).toBe(size800K);

    // Even manual trim never evicts unmanaged local-only file.
    const manualTrim = await hydrator.enforceCacheLimit();
    expect(manualTrim.dehydratedFiles).toBe(0);
    expect(offlineFile.stat.size).toBe(size800K);
    expect(freshFile.stat.size).toBe(size600K);

    await hydrator.destroy();
  });

  it("invalidates managed records on local rename, external modification, offline replacement, and rule remapping", async () => {
    const size700K = 700 * 1024;
    const { app, tfiles } = createTestEnv({
      "_ignore/assets/renamed-target.jpg": size700K,
      "_ignore/assets/edited.jpg": size700K,
      "_ignore/assets/replaced-offline.jpg": size700K,
      "_ignore/assets/deleted-offline.jpg": size700K,
      "_ignore/assets/remapped.jpg": size700K,
    });

    const hydrator = new PlaceholderHydrator(app, {
      ...DEFAULT_SETTINGS,
      rules: [sampleRule],
      maxLocalCacheMB: 1,
      showErrorNotices: false,
    });

    for (const file of tfiles.values()) {
      hydrator.markFileManaged(
        file.path,
        {
          size: file.stat.size,
          mtime: file.stat.mtime,
          remoteUrl: `https://example.com/dav/assets/${file.name}`,
        },
        100,
      );
    }

    // 1. Local rename must invalidate BOTH old and new paths (never migrate managed status).
    hydrator.onFileRenamed(
      "_ignore/assets/old-name.jpg",
      "_ignore/assets/renamed-target.jpg",
    );
    expect(
      hydrator.getManagedEntries().has("_ignore/assets/renamed-target.jpg"),
    ).toBe(false);

    // 2. External modification in place keeps remote baseline for conflict detection
    // while failing clean fingerprint checks so eviction/dehydration never touches it.
    const edited = tfiles.get("_ignore/assets/edited.jpg")!;
    edited.stat.mtime += 500;
    hydrator.onFileModified(edited);
    expect(hydrator.getManagedEntries().has(edited.path)).toBe(true);
    expect(hydrator.getBaseline(edited.path)?.mtime).not.toBe(
      edited.stat.mtime,
    );

    // 3. Offline deletion is pruned by startup reconcileManagedCache(); offline edit keeps baseline.
    tfiles.delete("_ignore/assets/deleted-offline.jpg");
    const replaced = tfiles.get("_ignore/assets/replaced-offline.jpg")!;
    replaced.stat.size = size700K + 123;
    replaced.stat.mtime += 999;

    const pruned = hydrator.reconcileManagedCache();
    expect(pruned).toBe(1);
    expect(
      hydrator.getManagedEntries().has("_ignore/assets/deleted-offline.jpg"),
    ).toBe(false);
    expect(hydrator.getManagedEntries().has(replaced.path)).toBe(true);
    expect(hydrator.getBaseline(replaced.path)?.size).toBe(size700K);
    expect(
      hydrator.getManagedEntries().has("_ignore/assets/remapped.jpg"),
    ).toBe(true);

    // 4. Changing the rule's remoteBaseUrl invalidates old managed entries on reconcile/eviction.
    hydrator.updateSettings({
      ...DEFAULT_SETTINGS,
      rules: [
        {
          ...sampleRule,
          remoteBaseUrl: "https://other-server.example.com/dav/assets",
        },
      ],
      maxLocalCacheMB: 1,
      showErrorNotices: false,
    });
    const evictAfterRemap = await hydrator.enforceCacheLimit();
    expect(evictAfterRemap.dehydratedFiles).toBe(0);
    expect(tfiles.get("_ignore/assets/remapped.jpg")!.stat.size).toBe(size700K);
    expect(hydrator.getManagedEntries().size).toBe(0);

    await hydrator.destroy();
  });

  it("preserves managed cache records while a rule is temporarily disabled and enforces cache cap on onFileUploaded", async () => {
    const size700K = 700 * 1024;
    const { app, tfiles } = createTestEnv({
      "_ignore/assets/old.jpg": size700K,
      "_ignore/assets/newly-uploaded.jpg": size700K,
    });

    const hydrator = new PlaceholderHydrator(app, {
      ...DEFAULT_SETTINGS,
      rules: [sampleRule],
      maxLocalCacheMB: 1,
      showErrorNotices: false,
    });

    const oldFile = tfiles.get("_ignore/assets/old.jpg")!;
    const uploadedFile = tfiles.get("_ignore/assets/newly-uploaded.jpg")!;
    hydrator.markFileManaged(
      oldFile.path,
      {
        size: oldFile.stat.size,
        mtime: oldFile.stat.mtime,
        remoteUrl: "https://example.com/dav/assets/old.jpg",
      },
      100,
    );

    // Temporarily disabling the rule must NOT purge managed entries on reconcile or open.
    hydrator.updateSettings({
      ...DEFAULT_SETTINGS,
      rules: [{ ...sampleRule, enabled: false }],
      maxLocalCacheMB: 1,
      showErrorNotices: false,
    });
    expect(hydrator.reconcileManagedCache()).toBe(0);
    hydrator.onFileOpened(oldFile);
    expect(hydrator.getManagedEntries().has(oldFile.path)).toBe(true);

    // Even when an earlier disabled overlapping rule points to a different remote URL,
    // the temporarily disabled rule's matching baseline must still be preserved.
    const earlierDisabledOverlap: FolderRule = {
      id: "r0",
      provider: "webdav",
      localFolder: "./assets",
      remoteBaseUrl: "https://other.example.com/vault",
      enabled: false,
      useBasicAuth: false,
      customHeaders: {},
    };
    hydrator.updateSettings({
      ...DEFAULT_SETTINGS,
      rules: [earlierDisabledOverlap, { ...sampleRule, enabled: false }],
      maxLocalCacheMB: 1,
      showErrorNotices: false,
    });
    expect(hydrator.reconcileManagedCache()).toBe(0);
    hydrator.onFileOpened(oldFile);
    expect(hydrator.getManagedEntries().has(oldFile.path)).toBe(true);

    // Re-enable rule -> uploading a new 700K file triggers async eviction of old 700K file while protecting the new upload.
    hydrator.updateSettings({
      ...DEFAULT_SETTINGS,
      rules: [sampleRule],
      maxLocalCacheMB: 1,
      showErrorNotices: false,
    });
    hydrator.onFileUploaded(uploadedFile.path, {
      size: uploadedFile.stat.size,
      mtime: uploadedFile.stat.mtime,
      remoteUrl: "https://example.com/dav/assets/newly-uploaded.jpg",
    });

    await waitUntil(() => oldFile.stat.size === 0);
    expect(oldFile.stat.size).toBe(0);
    expect(uploadedFile.stat.size).toBe(size700K);
    expect(hydrator.getManagedEntries().has(uploadedFile.path)).toBe(true);

    await hydrator.destroy();
  });

  it("unmarks managed cache entries when remote sync confirms absence so LRU eviction and default dehydrate never truncate local-only files", async () => {
    const size700K = 700 * 1024;
    const { app, tfiles } = createTestEnv({
      "_ignore/assets/removed-remotely.jpg": size700K,
      "_ignore/assets/still-remote.jpg": size700K,
      "_ignore/assets/stale-placeholder.png": 0,
    });

    const hydrator = new PlaceholderHydrator(app, {
      ...DEFAULT_SETTINGS,
      rules: [sampleRule],
      maxLocalCacheMB: 1,
      showErrorNotices: false,
    });

    const removedRemotely = tfiles.get("_ignore/assets/removed-remotely.jpg")!;
    const stillRemote = tfiles.get("_ignore/assets/still-remote.jpg")!;

    // Both files start as managed cache entries (removed-remotely has older LRU timestamp).
    hydrator.markFileManaged(
      removedRemotely.path,
      {
        size: removedRemotely.stat.size,
        mtime: removedRemotely.stat.mtime,
        remoteUrl: "https://example.com/dav/assets/removed-remotely.jpg",
      },
      100,
    );
    hydrator.markFileManaged(
      stillRemote.path,
      {
        size: stillRemote.stat.size,
        mtime: stillRemote.stat.mtime,
        remoteUrl: "https://example.com/dav/assets/still-remote.jpg",
      },
      200,
    );

    // Remote listing only contains still-remote.jpg.
    const summary = await syncPlaceholdersForRule(
      app.vault,
      sampleRule,
      ["jpg", "png"],
      {
        requestFn: async () => ({
          status: 207,
          headers: {},
          text: `
            <D:multistatus xmlns:D="DAV:">
              <D:response><D:href>/dav/assets/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
              <D:response><D:href>/dav/assets/still-remote.jpg</D:href><D:propstat><D:prop><D:resourcetype/></D:prop></D:propstat></D:response>
            </D:multistatus>`,
          arrayBuffer: new ArrayBuffer(0),
          json: null,
        }),
        onLocalOnlyFile: (path) => hydrator.unmarkManaged(path),
      },
    );

    expect(summary.errors).toEqual([]);
    expect(summary.removedPlaceholders).toBe(1);
    expect(summary.localOnlyFiles).toBe(1);
    expect(tfiles.has("_ignore/assets/stale-placeholder.png")).toBe(false);
    expect(removedRemotely.stat.size).toBe(size700K);
    expect(hydrator.getManagedEntries().has(removedRemotely.path)).toBe(false);
    expect(hydrator.getManagedEntries().has(stillRemote.path)).toBe(true);

    // LRU cache enforcement (cap = 1 MiB) sees only still-remote (700K <= 1 MiB) and never evicts removed-remotely!
    const trim = await hydrator.enforceCacheLimit();
    expect(trim.dehydratedFiles).toBe(0);
    expect(removedRemotely.stat.size).toBe(size700K);

    // Manual dehydrate with managedEntries dehydrates still-remote.jpg but keeps removed-remotely.jpg intact!
    const deh = await dehydrateFiles(
      app.vault,
      app.vault.getFiles(),
      [sampleRule],
      ["jpg", "png"],
      {
        managedEntries: hydrator.getManagedEntries(),
        onDehydrated: (p) => hydrator.unmarkManaged(p),
      },
    );
    expect(deh.dehydratedFiles).toBe(1);
    expect(stillRemote.stat.size).toBe(0);
    expect(removedRemotely.stat.size).toBe(size700K);

    await hydrator.destroy();
  });

  it("supports per-file/selection previewDehydrateFiles, dehydrateFiles, and single-path failure retry", async () => {
    const { app, tfiles } = createTestEnv({
      "_ignore/assets/managed.jpg": 4096,
      "_ignore/assets/unmanaged.jpg": 2048,
      "_ignore/assets/missing.jpg": 0,
    });

    const hydrator = new PlaceholderHydrator(
      app,
      {
        ...DEFAULT_SETTINGS,
        rules: [sampleRule],
        failureCooldownSeconds: 60,
        showErrorNotices: false,
      },
      async () => ({
        status: 404,
        headers: {},
        text: "Not Found",
        arrayBuffer: new ArrayBuffer(0),
        json: null,
      }),
    );

    const managed = tfiles.get("_ignore/assets/managed.jpg")!;
    const unmanaged = tfiles.get("_ignore/assets/unmanaged.jpg")!;
    const missing = tfiles.get("_ignore/assets/missing.jpg")!;

    hydrator.markFileManaged(managed.path, {
      size: managed.stat.size,
      mtime: managed.stat.mtime,
      remoteUrl: "https://example.com/dav/assets/managed.jpg",
    });

    const preview = previewDehydrateFiles(
      [managed, unmanaged],
      [sampleRule],
      ["jpg"],
      { managedEntries: hydrator.getManagedEntries() },
    );
    expect(preview).toEqual({
      managedFiles: 1,
      managedBytes: 4096,
      unmanagedFiles: 1,
      unmanagedBytes: 2048,
    });

    const res = await dehydrateFiles(
      app.vault,
      [managed, unmanaged],
      [sampleRule],
      ["jpg"],
      {
        managedEntries: hydrator.getManagedEntries(),
        onDehydrated: (p) => hydrator.unmarkManaged(p),
      },
    );
    expect(res).toEqual({ dehydratedFiles: 1, reclaimedBytes: 4096 });
    expect(managed.stat.size).toBe(0);
    expect(unmanaged.stat.size).toBe(2048);

    // Trigger failure cooldown on missing.jpg, verify isPathFailed + retryFailedPath
    hydrator.interceptGetResourcePath(missing, (f) => `local://${f.path}`);
    await waitUntil(() => hydrator.getStats().pending === 0);
    expect(hydrator.isPathFailed(missing.path)).toBe(true);
    expect(hydrator.retryFailedPath(missing.path)).toBe(true);
    expect(hydrator.isPathFailed(missing.path)).toBe(false);

    await hydrator.destroy();
  });

  it("computes managed cache usage via O(M) point lookups without scanning vault.getFiles() and observes popout window DOM mounts", async () => {
    const { app, tfiles } = createTestEnv({
      "_ignore/assets/cached.jpg": 2048,
      "_ignore/assets/popout.jpg": 0,
      "notes/unrelated.md": 500,
    });

    let getFilesCalls = 0;
    const origGetFiles = app.vault.getFiles;
    app.vault.getFiles = () => {
      getFilesCalls++;
      return origGetFiles();
    };

    const popoutDom = new JSDOM("<!doctype html><html><body></body></html>");
    const popoutDoc = popoutDom.window.document;
    (
      app as unknown as {
        workspace: {
          iterateAllLeaves: (cb: (leaf: unknown) => void) => void;
        };
      }
    ).workspace = {
      iterateAllLeaves: (cb) => cb({ view: { containerEl: popoutDoc.body } }),
    };

    const hydrator = new PlaceholderHydrator(
      app,
      { ...DEFAULT_SETTINGS, rules: [sampleRule], showErrorNotices: false },
      async () => {
        const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
        return {
          status: 206,
          headers: {
            "content-type": "image/jpeg",
            "content-range": "bytes 0-3/4",
          },
          arrayBuffer: bytes.buffer,
          json: null,
          text: "",
        };
      },
    );

    const cached = tfiles.get("_ignore/assets/cached.jpg")!;
    hydrator.markFileManaged(cached.path, {
      size: cached.stat.size,
      mtime: cached.stat.mtime,
      remoteUrl: "https://example.com/dav/assets/cached.jpg",
    });

    const usage = getCacheUsage(
      app.vault,
      [sampleRule],
      ["jpg"],
      undefined,
      hydrator.getManagedEntries(),
    );
    expect(usage).toEqual({ hydratedFiles: 1, totalBytes: 2048 });
    expect(getFilesCalls).toBe(0);

    // Hydrate popout.jpg BEFORE mounting <img> into popoutDoc.body, then mount it afterward
    const popoutFile = tfiles.get("_ignore/assets/popout.jpg")!;
    const sentinel = hydrator.interceptGetResourcePath(
      popoutFile,
      (f) => `app://local/${f.path}`,
    );
    await waitUntil(() => hydrator.getStats().pending === 0);

    const img = popoutDoc.createElement("img");
    img.setAttribute("src", sentinel);
    popoutDoc.body.appendChild(img);

    await waitUntil(
      () => img.getAttribute("src") === "app://local/_ignore/assets/popout.jpg",
    );
    expect(img.getAttribute("src")).toBe(
      "app://local/_ignore/assets/popout.jpg",
    );

    await hydrator.destroy();
  });

  it("streams anonymous WebDAV selected categories (even with customHeaders) and falls back to local download for Basic Auth", async () => {
    const { app, tfiles } = createTestEnv({
      "_ignore/assets/clip.mp4": 0,
      "_ignore/assets/pic.jpg": 0,
      "_ignore/priv/clip.mp4": 0,
      "_ignore/custom/clip.mp4": 0,
    });

    const requestedUrls: string[] = [];
    const requestFn = async (
      req: RequestUrlParam,
    ): Promise<RequestUrlResponse> => {
      requestedUrls.push(req.url);
      const bytes = new Uint8Array(64);
      return {
        status: 206,
        headers: {
          "content-type": "application/octet-stream",
          "content-range": "bytes 0-63/64",
        },
        arrayBuffer: bytes.buffer,
        json: null,
        text: "",
      };
    };

    const rules: FolderRule[] = [
      sampleRule,
      {
        id: "r-auth",
        provider: "webdav",
        localFolder: "_ignore/priv",
        remoteBaseUrl: "https://example.com/priv",
        enabled: true,
        useBasicAuth: true,
        username: "u",
        passwordSecretId: "pw",
        customHeaders: {},
      },
      {
        id: "r-hdr",
        provider: "webdav",
        localFolder: "_ignore/custom",
        remoteBaseUrl: "https://example.com/custom",
        enabled: true,
        useBasicAuth: false,
        customHeaders: { "X-Custom": "1" },
      },
    ];

    const hydrator = new PlaceholderHydrator(
      app,
      {
        ...DEFAULT_SETTINGS,
        rules,
        directLinkCategories: ["video"],
        showErrorNotices: false,
      },
      requestFn,
      createMapSecretResolver({ pw: "secret" }),
    );
    const orig = (f: TFile) => `app://local/${f.path}?${f.stat.mtime}`;

    // Anonymous WebDAV video (with or without customHeaders) resolves direct URL without downloading
    const anonVideo = tfiles.get("_ignore/assets/clip.mp4")!;
    const customVideo = tfiles.get("_ignore/custom/clip.mp4")!;
    expect(
      hydrator.interceptGetResourcePath(anonVideo, orig).startsWith("blob:"),
    ).toBe(true);
    expect(
      hydrator.interceptGetResourcePath(customVideo, orig).startsWith("blob:"),
    ).toBe(true);
    await waitUntil(() => hydrator.getStats().pending === 0);

    expect(hydrator.interceptGetResourcePath(anonVideo, orig)).toBe(
      "https://example.com/dav/assets/clip.mp4",
    );
    expect(hydrator.interceptGetResourcePath(customVideo, orig)).toBe(
      "https://example.com/custom/clip.mp4",
    );
    expect(anonVideo.stat.size).toBe(0);
    expect(customVideo.stat.size).toBe(0);
    expect(requestedUrls).toEqual([]);

    // Unselected category (image) still downloads locally
    const anonImg = tfiles.get("_ignore/assets/pic.jpg")!;
    expect(
      hydrator.interceptGetResourcePath(anonImg, orig).startsWith("blob:"),
    ).toBe(true);
    await waitUntil(() => anonImg.stat.size === 64);

    // Basic Auth WebDAV falls back to local download
    const privVideo = tfiles.get("_ignore/priv/clip.mp4")!;
    expect(
      hydrator.interceptGetResourcePath(privVideo, orig).startsWith("blob:"),
    ).toBe(true);
    await waitUntil(() => privVideo.stat.size === 64);

    expect(requestedUrls).toEqual([
      "https://example.com/dav/assets/pic.jpg",
      "https://example.com/priv/clip.mp4",
    ]);

    await hydrator.destroy();
  });

  it("resolves OpenList signed direct URLs, caches them, preserves fragments, and switches live DOM to local file on manual download", async () => {
    const { app, tfiles } = createTestEnv({
      "_ignore/assets/media/demo.mp4": 0,
    });

    let apiGetCalls = 0;
    const requestFn = async (
      req: RequestUrlParam,
    ): Promise<RequestUrlResponse> => {
      if (req.url.endsWith("/api/fs/get")) {
        apiGetCalls++;
        const json = {
          code: 200,
          message: "success",
          data: {
            name: "demo.mp4",
            size: 512,
            is_dir: false,
            sign: "sig-abc:0",
          },
        };
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          arrayBuffer: new ArrayBuffer(0),
          json,
          text: JSON.stringify(json),
        };
      }
      const bytes = new Uint8Array(512);
      return {
        status: 206,
        headers: {
          "content-type": "video/mp4",
          "content-range": "bytes 0-511/512",
        },
        arrayBuffer: bytes.buffer,
        json: null,
        text: "",
      };
    };

    let currentSrc = "";
    let loadCount = 0;
    const fakeVideo = {
      tagName: "VIDEO",
      getAttribute(name: string) {
        return name === "src" ? currentSrc : null;
      },
      setAttribute(name: string, val: string) {
        if (name === "src") currentSrc = val;
      },
      load() {
        loadCount++;
      },
    };
    const fakeDoc = {
      querySelectorAll() {
        return [fakeVideo];
      },
    };
    (
      app.workspace as unknown as {
        iterateAllLeaves: (cb: (l: unknown) => void) => void;
      }
    ).iterateAllLeaves = (cb) =>
      cb({ view: { containerEl: { ownerDocument: fakeDoc } } });

    const orig = (f: TFile) => `app://local/${f.path}?${f.stat.mtime}`;
    (
      app.vault as unknown as { getResourcePath: (f: TFile) => string }
    ).getResourcePath = orig;

    const openListRule: FolderRule = {
      id: "ol-1",
      provider: "openlist",
      localFolder: "_ignore/assets",
      baseUrl: "https://ol.example.com",
      remotePath: "/vault/assets",
      tokenSecretId: "ol-tok",
      passwordSecretId: "",
      enabled: true,
      customHeaders: {},
    };

    const hydrator = new PlaceholderHydrator(
      app,
      {
        ...DEFAULT_SETTINGS,
        rules: [openListRule],
        directLinkCategories: ["video"],
        showErrorNotices: false,
      },
      requestFn,
      createMapSecretResolver({ "ol-tok": "raw-token" }),
    );

    const videoFile = tfiles.get("_ignore/assets/media/demo.mp4")!;
    const sentinel = hydrator.interceptGetResourcePath(videoFile, orig);
    expect(sentinel.startsWith("blob:")).toBe(true);
    currentSrc = `${sentinel}#t=12`;

    const expectedDirect =
      "https://ol.example.com/d/vault/assets/media/demo.mp4?sign=sig-abc%3A0";
    await waitUntil(() => hydrator.getStats().pending === 0 && loadCount === 1);
    expect(currentSrc).toBe(`${expectedDirect}#t=12`);
    expect(videoFile.stat.size).toBe(0);
    expect(apiGetCalls).toBe(1);

    // Cached lookup returns synchronously without calling /api/fs/get again
    expect(hydrator.interceptGetResourcePath(videoFile, orig)).toBe(
      expectedDirect,
    );
    expect(apiGetCalls).toBe(1);

    // Manual download hydrates file to disk, invalidates direct URL cache, and updates live DOM
    const dl = await hydrator.overwriteLocalFromRemote(videoFile);
    expect(dl.ok).toBe(true);
    expect(videoFile.stat.size).toBe(512);
    expect(currentSrc).toBe(`${orig(videoFile)}#t=12`);
    expect(hydrator.interceptGetResourcePath(videoFile, orig)).toBe(
      orig(videoFile),
    );

    await hydrator.destroy();
  });

  it("generates and caches S3 SigV4 presigned GET URLs for direct video and PDF streaming", async () => {
    const { app, tfiles } = createTestEnv({
      "_ignore/s3/movie.mp4": 0,
      "_ignore/s3/manual.pdf": 0,
    });

    let pdfReloads = 0;
    const pdfFile = tfiles.get("_ignore/s3/manual.pdf")!;
    (
      app.workspace as unknown as {
        iterateAllLeaves: (cb: (l: unknown) => void) => void;
      }
    ).iterateAllLeaves = (cb) =>
      cb({
        view: {
          getViewType: () => "pdf",
          file: pdfFile,
          onLoadFile: async () => {
            pdfReloads++;
          },
        },
      });

    const s3Rule: FolderRule = {
      id: "s3-1",
      provider: "s3",
      localFolder: "_ignore/s3",
      endpoint: "https://s3.us-east-1.amazonaws.com",
      region: "us-east-1",
      bucket: "media-bkt",
      prefix: "vault",
      accessKeyId: "AKIAEXAMPLE",
      secretAccessKeySecretId: "s3-sec",
      sessionTokenSecretId: "",
      pathStyle: true,
      enabled: true,
      customHeaders: {},
    };

    const hydrator = new PlaceholderHydrator(
      app,
      {
        ...DEFAULT_SETTINGS,
        rules: [s3Rule],
        directLinkCategories: ["video", "pdf"],
        showErrorNotices: false,
      },
      async () => {
        throw new Error("Should not make HTTP requests for S3 presigned URLs");
      },
      createMapSecretResolver({ "s3-sec": "super-secret-key" }),
    );
    const orig = (f: TFile) => `app://local/${f.path}`;

    const videoFile = tfiles.get("_ignore/s3/movie.mp4")!;
    expect(
      hydrator.interceptGetResourcePath(videoFile, orig).startsWith("blob:"),
    ).toBe(true);
    await waitUntil(() => hydrator.getStats().pending === 0);

    const presignedVideo = hydrator.interceptGetResourcePath(videoFile, orig);
    const parsedVideo = new URL(presignedVideo);
    expect(parsedVideo.pathname).toBe("/media-bkt/vault/movie.mp4");
    expect(parsedVideo.searchParams.get("X-Amz-Algorithm")).toBe(
      "AWS4-HMAC-SHA256",
    );
    expect(parsedVideo.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    expect(parsedVideo.searchParams.get("X-Amz-Expires")).toBe("86400");
    expect(parsedVideo.searchParams.get("X-Amz-Signature")).toMatch(
      /^[0-9a-f]{64}$/,
    );
    expect(videoFile.stat.size).toBe(0);

    // PDF direct link caches URL and triggers one PDF view refresh
    expect(
      hydrator.interceptGetResourcePath(pdfFile, orig).startsWith("blob:"),
    ).toBe(true);
    await waitUntil(
      () => hydrator.getStats().pending === 0 && pdfReloads === 1,
    );
    expect(hydrator.interceptGetResourcePath(pdfFile, orig)).toContain(
      "X-Amz-Signature=",
    );

    await hydrator.destroy();
  });

  it("exposes unified Download context menu for 0-byte placeholders (including failed ones) without Retry download", async () => {
    const { app, tfiles } = createTestEnv({
      "_ignore/assets/missing.mp4": 0,
      "_ignore/assets/ready.mp4": 0,
      "_ignore/assets/local.jpg": 256,
    });

    let failMissing = true;
    const requestFn = async (
      req: RequestUrlParam,
    ): Promise<RequestUrlResponse> => {
      if (req.url.endsWith("/missing.mp4") && failMissing) {
        return {
          status: 404,
          headers: {},
          arrayBuffer: new ArrayBuffer(0),
          json: null,
          text: "Not Found",
        };
      }
      const bytes = new Uint8Array(128);
      return {
        status: 206,
        headers: {
          "content-type": "video/mp4",
          "content-range": "bytes 0-127/128",
        },
        arrayBuffer: bytes.buffer,
        json: null,
        text: "",
      };
    };

    const settings = {
      ...DEFAULT_SETTINGS,
      rules: [sampleRule],
      showErrorNotices: false,
    };
    const hydrator = new PlaceholderHydrator(app, settings, requestFn);
    const missingFile = tfiles.get("_ignore/assets/missing.mp4")!;
    const readyFile = tfiles.get("_ignore/assets/ready.mp4")!;

    // Trigger failure on missing.mp4
    hydrator.interceptGetResourcePath(missingFile, (f) => `app://${f.path}`);
    await waitUntil(() => hydrator.getStats().pending === 0);
    expect(hydrator.isPathFailed(missingFile.path)).toBe(true);

    const actions = new PluginActions({
      app,
      getSettings: () => settings,
      hydrator,
      uploader: { isPathPending: () => false } as never,
      secrets: createMapSecretResolver({}),
      suppressor: new InternalWriteSuppressor(),
      isUnloading: () => false,
    });

    const collectMenu = (items: Array<TFile | TFolder>) => {
      const entries: Array<{ title: string; onClick?: () => void }> = [];
      const fakeMenu = {
        addItem(cb: (item: unknown) => void) {
          const entry: { title: string; onClick?: () => void } = { title: "" };
          const item = {
            setTitle(title: string) {
              entry.title = title;
              return item;
            },
            setIcon() {
              return item;
            },
            setSection() {
              return item;
            },
            setWarning() {
              return item;
            },
            onClick(fn: () => void) {
              entry.onClick = fn;
              return item;
            },
          };
          cb(item);
          entries.push(entry);
        },
      } as unknown as Menu;
      actions.populateContextMenu(fakeMenu, items);
      return entries;
    };

    // Single failed 0-byte file shows unified "AOD: Download" (never "Retry download")
    const failedMenu = collectMenu([missingFile]);
    expect(failedMenu.some((e) => /retry/i.test(e.title))).toBe(false);
    const downloadEntry = failedMenu.find((e) => e.title === "AOD: Download");
    expect(downloadEntry).toBeDefined();

    // Clicking unified Download clears failure cooldown and downloads file
    failMissing = false;
    downloadEntry!.onClick?.();
    await waitUntil(() => missingFile.stat.size === 128);
    expect(hydrator.isPathFailed(missingFile.path)).toBe(false);

    // Multi-file and folder menus show matching Download labels
    missingFile.stat.size = 0;
    const multiMenu = collectMenu([missingFile, readyFile]);
    expect(multiMenu.some((e) => e.title === "AOD: Download 2 files")).toBe(
      true,
    );

    const folderMenu = collectMenu([new TFolder("_ignore/assets")]);
    expect(folderMenu.some((e) => e.title === "AOD: Download folder")).toBe(
      true,
    );

    await hydrator.destroy();
  });
});
