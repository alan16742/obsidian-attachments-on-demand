import { describe, expect, it } from "vitest";
import type { RequestUrlParam, RequestUrlResponse, Vault } from "obsidian";
import { TFile } from "./mocks/obsidian";
import { downloadAndHydrateFile } from "../src/downloader";
import { DEFAULT_SETTINGS } from "../src/settings";
import type { AttachmentsOnDemandSettings, FolderRule } from "../src/types";

const testRule: FolderRule = {
  id: "r1",
  localFolder: "_ignore/assets",
  remoteBaseUrl: "https://example.com/dav/assets",
  enabled: true,
  useBasicAuth: true,
  username: "test",
  password: "secret",
  customHeaders: {},
};

function createFakeVault(initialFiles: Record<string, Uint8Array>) {
  const files = new Map<string, Uint8Array>(Object.entries(initialFiles));
  const dirs = new Set<string>();
  const tfiles = new Map<string, TFile>();
  let mtimeCounter = 2000;

  for (const [p, data] of files.entries()) {
    tfiles.set(p, new TFile(p, data.byteLength, mtimeCounter++));
  }

  const adapter = {
    async exists(path: string): Promise<boolean> {
      return files.has(path) || dirs.has(path);
    },
    async mkdir(path: string): Promise<void> {
      dirs.add(path);
    },
    async writeBinary(path: string, data: ArrayBuffer): Promise<void> {
      const bytes = new Uint8Array(data.slice(0));
      files.set(path, bytes);
      const tf = tfiles.get(path);
      if (tf) {
        tf.stat.size = bytes.byteLength;
        tf.stat.mtime = mtimeCounter++;
      }
    },
    async appendBinary(path: string, data: ArrayBuffer): Promise<void> {
      const prev = files.get(path) ?? new Uint8Array(0);
      const next = new Uint8Array(prev.byteLength + data.byteLength);
      next.set(prev, 0);
      next.set(new Uint8Array(data), prev.byteLength);
      files.set(path, next);
    },
    async remove(path: string): Promise<void> {
      files.delete(path);
      tfiles.delete(path);
    },
    async rename(oldPath: string, newPath: string): Promise<void> {
      if (files.has(newPath)) {
        throw new Error("Destination file already exists!");
      }
      const data = files.get(oldPath);
      if (!data) throw new Error("Source missing");
      files.delete(oldPath);
      files.set(newPath, data);
      tfiles.set(newPath, new TFile(newPath, data.byteLength, mtimeCounter++));
    },
    async stat(path: string) {
      const data = files.get(path);
      if (!data) return null;
      return {
        type: "file" as const,
        size: data.byteLength,
        mtime: mtimeCounter,
        ctime: 1000,
      };
    },
    async list(dir: string) {
      const out: string[] = [];
      for (const p of files.keys()) {
        if (p.startsWith(dir + "/")) out.push(p);
      }
      return { files: out, folders: [] };
    },
  };

  const vault = {
    adapter,
    async modifyBinary(file: TFile, data: ArrayBuffer): Promise<void> {
      await adapter.writeBinary(file.path, data);
    },
  } as unknown as Vault;

  return { vault, files, tfiles };
}

function makeRangeServer(payload: Uint8Array, supportRange = true) {
  let requests = 0;
  let lastAuthHeader: string | undefined;
  const fn = async (req: RequestUrlParam): Promise<RequestUrlResponse> => {
    requests++;
    lastAuthHeader = req.headers?.Authorization;
    const rangeHeader = req.headers?.Range ?? req.headers?.range;
    if (supportRange && rangeHeader) {
      const m = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
      if (m) {
        const start = Number(m[1]);
        const end = Math.min(Number(m[2]), payload.byteLength - 1);
        const slice = payload.slice(start, end + 1);
        return {
          status: 206,
          headers: {
            "content-type": "application/octet-stream",
            "content-range": `bytes ${start}-${end}/${payload.byteLength}`,
          },
          arrayBuffer: slice.buffer,
          json: null,
          text: "",
        };
      }
    }
    return {
      status: 200,
      headers: { "content-type": "application/octet-stream" },
      arrayBuffer: payload.slice(0).buffer,
      json: null,
      text: "",
    };
  };
  return { fn, getRequests: () => requests, getLastAuth: () => lastAuthHeader };
}

describe("downloadAndHydrateFile", () => {
  it("hydrates 0-byte placeholder in a single 206 request with rule auth", async () => {
    const { vault, files, tfiles } = createFakeVault({
      "_ignore/assets/test.jpg": new Uint8Array(0),
    });
    const payload = new Uint8Array(2048);
    payload.fill(0xab);
    const server = makeRangeServer(payload, true);

    const res = await downloadAndHydrateFile(
      tfiles.get("_ignore/assets/test.jpg")!,
      "https://example.com/dav/assets/test.jpg",
      testRule,
      {
        vault,
        pluginTmpDir: ".obsidian/plugins/attachments-on-demand/tmp",
        settings: { ...DEFAULT_SETTINGS, chunkSizeMB: 1 },
        isCancelled: () => false,
        log: () => {},
        requestFn: server.fn,
      },
    );

    expect(res).toEqual({ bytesWritten: 2048, streamed: false });
    expect(server.getRequests()).toBe(1);
    expect(server.getLastAuth()).toBe(
      `Basic ${Buffer.from("test:secret").toString("base64")}`,
    );
    expect(files.get("_ignore/assets/test.jpg")?.byteLength).toBe(2048);
  });

  it("streams multi-chunk files in strict order and cleans up .part files", async () => {
    const { vault, files, tfiles } = createFakeVault({
      "_ignore/assets/big.mp4": new Uint8Array(0),
    });

    const total = 1_300_000;
    const payload = new Uint8Array(total);
    for (let i = 0; i < total; i++) {
      payload[i] = i % 251;
    }

    const server = makeRangeServer(payload, true);
    const settings: AttachmentsOnDemandSettings = {
      ...DEFAULT_SETTINGS,
      chunkSizeMB: 0.25,
      chunkConcurrency: 3,
    };

    const res = await downloadAndHydrateFile(
      tfiles.get("_ignore/assets/big.mp4")!,
      "https://example.com/dav/assets/big.mp4",
      testRule,
      {
        vault,
        pluginTmpDir: ".obsidian/plugins/attachments-on-demand/tmp",
        settings,
        isCancelled: () => false,
        log: () => {},
        requestFn: server.fn,
      },
    );

    expect(res).toEqual({ bytesWritten: total, streamed: true });
    const written = files.get("_ignore/assets/big.mp4")!;
    expect(written.byteLength).toBe(total);
    for (let i = 0; i < total; i += 997) {
      expect(written[i]).toBe(payload[i]);
    }
    const leftovers = Array.from(files.keys()).filter((k) =>
      k.endsWith(".part"),
    );
    expect(leftovers).toEqual([]);
  });

  it("keeps 0-byte placeholder intact when chunk fails mid-stream", async () => {
    const { vault, files, tfiles } = createFakeVault({
      "_ignore/assets/broken.mp4": new Uint8Array(0),
    });

    let call = 0;
    const failingServer = async (): Promise<RequestUrlResponse> => {
      call++;
      if (call === 1) {
        const chunk = new Uint8Array(256 * 1024);
        return {
          status: 206,
          headers: {
            "content-type": "video/mp4",
            "content-range": `bytes 0-${chunk.byteLength - 1}/${chunk.byteLength * 3}`,
          },
          arrayBuffer: chunk.buffer,
          json: null,
          text: "",
        };
      }
      return {
        status: 503,
        headers: {},
        arrayBuffer: new ArrayBuffer(0),
        json: null,
        text: "Service Unavailable",
      };
    };

    await expect(
      downloadAndHydrateFile(
        tfiles.get("_ignore/assets/broken.mp4")!,
        "https://example.com/dav/assets/broken.mp4",
        testRule,
        {
          vault,
          pluginTmpDir: ".obsidian/plugins/attachments-on-demand/tmp",
          settings: {
            ...DEFAULT_SETTINGS,
            chunkSizeMB: 0.25,
            chunkConcurrency: 2,
          },
          isCancelled: () => false,
          log: () => {},
          requestFn: failingServer,
        },
      ),
    ).rejects.toThrow(/HTTP 503/);

    expect(files.get("_ignore/assets/broken.mp4")?.byteLength).toBe(0);
    const leftovers = Array.from(files.keys()).filter((k) =>
      k.endsWith(".part"),
    );
    expect(leftovers).toEqual([]);
  });

  it("retries transient 503 errors on individual chunks and reports progress", async () => {
    const { vault, files, tfiles } = createFakeVault({
      "_ignore/assets/flaky.mp4": new Uint8Array(0),
    });

    const chunkLen = 256 * 1024;
    const total = chunkLen * 2;
    const payload = new Uint8Array(total);
    for (let i = 0; i < total; i++) payload[i] = i % 251;

    let chunk1Calls = 0;
    const progressEvents: number[] = [];

    const flakyServer = async (
      req: RequestUrlParam,
    ): Promise<RequestUrlResponse> => {
      const range = req.headers?.Range ?? "";
      if (range.startsWith(`bytes=${chunkLen}-`)) {
        chunk1Calls++;
        if (chunk1Calls === 1) {
          return {
            status: 503,
            headers: {},
            arrayBuffer: new ArrayBuffer(0),
            json: null,
            text: "Transient 503",
          };
        }
        return {
          status: 206,
          headers: {
            "content-type": "video/mp4",
            "content-range": `bytes ${chunkLen}-${total - 1}/${total}`,
          },
          arrayBuffer: payload.slice(chunkLen, total).buffer,
          json: null,
          text: "",
        };
      }
      return {
        status: 206,
        headers: {
          "content-type": "video/mp4",
          "content-range": `bytes 0-${chunkLen - 1}/${total}`,
        },
        arrayBuffer: payload.slice(0, chunkLen).buffer,
        json: null,
        text: "",
      };
    };

    const res = await downloadAndHydrateFile(
      tfiles.get("_ignore/assets/flaky.mp4")!,
      "https://example.com/dav/assets/flaky.mp4",
      testRule,
      {
        vault,
        pluginTmpDir: ".obsidian/plugins/attachments-on-demand/tmp",
        settings: { ...DEFAULT_SETTINGS, chunkSizeMB: 0.25, chunkConcurrency: 2 },
        isCancelled: () => false,
        log: () => {},
        onProgress: (p) => progressEvents.push(p.downloadedBytes),
        requestFn: flakyServer,
      },
    );

    expect(res).toEqual({ bytesWritten: total, streamed: true });
    expect(chunk1Calls).toBe(2);
    expect(progressEvents).toEqual([chunkLen, total]);
    expect(files.get("_ignore/assets/flaky.mp4")?.byteLength).toBe(total);
  });

  it("rejects non-Range 200 responses that exceed maxNonRangeFallbackMB", async () => {
    const { vault, files, tfiles } = createFakeVault({
      "_ignore/assets/huge.mp4": new Uint8Array(0),
    });
    const payload = new Uint8Array(2 * 1024 * 1024);
    const server = makeRangeServer(payload, false);

    await expect(
      downloadAndHydrateFile(
        tfiles.get("_ignore/assets/huge.mp4")!,
        "https://example.com/dav/assets/huge.mp4",
        testRule,
        {
          vault,
          pluginTmpDir: ".obsidian/plugins/attachments-on-demand/tmp",
          settings: { ...DEFAULT_SETTINGS, maxNonRangeFallbackMB: 1 },
          isCancelled: () => false,
          log: () => {},
          requestFn: server.fn,
        },
      ),
    ).rejects.toThrow(/exceeds maxNonRangeFallbackMB/);

    expect(files.get("_ignore/assets/huge.mp4")?.byteLength).toBe(0);
  });
});
