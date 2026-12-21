import { describe, expect, it } from "vitest";
import type { App, RequestUrlParam, RequestUrlResponse } from "obsidian";
import { TFile } from "./mocks/obsidian";
import { PlaceholderHydrator } from "../src/hydrator";
import { DEFAULT_SETTINGS } from "../src/settings";
import type { FolderRule } from "../src/types";

const sampleRule: FolderRule = {
  id: "r1",
  localFolder: "_ignore/assets",
  remoteBaseUrl: "https://example.com/dav/assets",
  enabled: true,
  useBasicAuth: false,
  customHeaders: {},
};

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
      return b
        ? { type: "file" as const, size: b.byteLength, mtime, ctime: 1000 }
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
      getAbstractFileByPath(p: string) {
        return tfiles.get(p) ?? null;
      },
    },
    workspace: {
      iterateAllLeaves() {},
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

    await new Promise((r) => setTimeout(r, 40));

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
    const res = await hydrator.hydrateFileNow(file, orig);
    expect(res.status).toBe("failed");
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

    await new Promise((r) => setTimeout(r, 40));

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

    const requestFn = async (
      req: RequestUrlParam,
    ): Promise<RequestUrlResponse> => {
      // Make b.jpg finish slightly after a.jpg so a.jpg has already left `pending`
      // when b.jpg triggers async cache eviction.
      if (req.url.endsWith("/b.jpg")) {
        await new Promise((r) => setTimeout(r, 25));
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

    await Promise.all([
      hydrator.hydrateFileNow(fileA, orig),
      hydrator.hydrateFileNow(fileB, orig),
    ]);
    // Flush queued async evictions triggered by a.jpg and b.jpg
    await new Promise((r) => setTimeout(r, 40));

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

  it("reads live pending set when queued eviction runs and continues past per-file dehydration errors", async () => {
    const size700K = 700 * 1024;
    const { app, tfiles } = createTestEnv({
      "_ignore/assets/locked.jpg": size700K,
      "_ignore/assets/evictable.jpg": size700K,
      "_ignore/assets/queued-target.jpg": size700K,
      "_ignore/assets/new.jpg": 0,
    });

    const lockedFile = tfiles.get("_ignore/assets/locked.jpg")!;
    const evictableFile = tfiles.get("_ignore/assets/evictable.jpg")!;
    const queuedTarget = tfiles.get("_ignore/assets/queued-target.jpg")!;
    const newFile = tfiles.get("_ignore/assets/new.jpg")!;

    // Deterministic mtime order: locked (oldest) -> evictable -> queued-target
    lockedFile.stat.mtime = 100;
    evictableFile.stat.mtime = 200;
    queuedTarget.stat.mtime = 300;

    let releaseSlowDehydrate: () => void = () => {};
    const origModifyBinary = app.vault.modifyBinary.bind(app.vault);
    app.vault.modifyBinary = async (file: TFile, buf: ArrayBuffer) => {
      if (file.path === lockedFile.path && buf.byteLength === 0) {
        throw new Error("EBUSY: file locked");
      }
      if (file.path === evictableFile.path && buf.byteLength === 0) {
        await new Promise<void>((resolve) => {
          releaseSlowDehydrate = resolve;
        });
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
    // First eviction starts: locked.jpg fails (logged, loop continues), evictable.jpg pauses
    const eviction1 = hydrator.enforceCacheLimit();
    await new Promise((r) => setTimeout(r, 15));

    // While eviction1 is mid-flight, queue eviction2 AND mark queuedTarget as pending
    const eviction2 = hydrator.enforceCacheLimit();
    (
      hydrator as unknown as { pending: Map<string, Promise<unknown>> }
    ).pending.set(queuedTarget.path, Promise.resolve({ status: "hydrated" }));

    releaseSlowDehydrate();
    const [res1, res2] = await Promise.all([eviction1, eviction2]);

    // locked.jpg errored without breaking eviction; evictable.jpg was dehydrated;
    // queuedTarget was protected live before eviction1/eviction2 reached it!
    expect(res1.dehydratedFiles).toBe(1);
    expect(res2.dehydratedFiles).toBe(0);
    expect(lockedFile.stat.size).toBe(size700K);
    expect(evictableFile.stat.size).toBe(0);
    expect(queuedTarget.stat.size).toBe(size700K);

    // Clear simulated pending and verify hydration with failing eviction causes no unhandled error
    (
      hydrator as unknown as { pending: Map<string, Promise<unknown>> }
    ).pending.delete(queuedTarget.path);
    const outcome = await hydrator.hydrateFileNow(newFile, orig);
    expect(outcome.status).toBe("hydrated");
    await new Promise((r) => setTimeout(r, 30));

    await hydrator.destroy();
  });

  it("cleanupStaleTempFiles cleans stale .part files under rule .aod-tmp dirs", async () => {
    const ruleStale = "_ignore/assets/.aod-tmp/old.mp4.part";
    const { app, storage } = createTestEnv({
      [ruleStale]: 1024,
    });

    const hydrator = new PlaceholderHydrator(app, {
      ...DEFAULT_SETTINGS,
      rules: [sampleRule],
      showErrorNotices: false,
    });

    await hydrator.cleanupStaleTempFiles();
    expect(storage.has(ruleStale)).toBe(false);

    await hydrator.destroy();
  });
});
