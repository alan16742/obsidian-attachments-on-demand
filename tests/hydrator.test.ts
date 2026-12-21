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
  const tfiles = new Map<string, TFile>();
  let mtime = 1000;

  for (const [p, size] of Object.entries(initialSizes)) {
    const bytes = new Uint8Array(size);
    storage.set(p, bytes);
    tfiles.set(p, new TFile(p, size, mtime++));
  }

  const adapter = {
    async exists(p: string) {
      return storage.has(p);
    },
    async mkdir() {},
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
    async list() {
      return { files: [], folders: [] };
    },
  };

  const app = {
    vault: {
      adapter,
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
      ".obsidian/plugins/attachments-on-demand/tmp",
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
      ".obsidian/plugins/attachments-on-demand/tmp",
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
      ".obsidian/plugins/attachments-on-demand/tmp",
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
});
