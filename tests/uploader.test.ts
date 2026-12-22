import { describe, expect, it } from "vitest";
import type {
  App,
  RequestUrlParam,
  RequestUrlResponse,
  Vault,
} from "obsidian";
import { TFile } from "./mocks/obsidian";
import {
  dehydrateRuleFolder,
  enforceLocalCacheLimit,
  PlaceholderHydrator,
} from "../src/download";
import { computePayloadSha256Hex, EMPTY_PAYLOAD_SHA256, signS3Request } from "../src/providers";
import { createMapSecretResolver } from "../src/secrets";
import { DEFAULT_SETTINGS } from "../src/ui/settings";
import {
  createMemoryTable,
  LruAccessStore,
  UploadQueueStore,
} from "../src/storage";
import type { PendingUploadRecord } from "../src/upload/types";
import { syncPlaceholdersForRule } from "../src/sync/placeholder-sync";
import type { FolderRule, S3Rule, WebDavRule } from "../src/types";
import {
  AttachmentUploader,
  buildTimestampCandidatePath,
  formatCollisionTimestamp,
} from "../src/upload";
import { InternalWriteSuppressor } from "../src/write-suppressor";

function makeBytes(size: number, seed = 42): Uint8Array {
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    out[i] = (seed + i) & 0xff;
  }
  return out;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buf = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buf).set(bytes);
  return buf;
}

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

function createMockEnv(initialFiles: Record<string, Uint8Array> = {}) {
  const storage = new Map<string, Uint8Array>();
  const tfiles = new Map<string, TFile>();
  const renamedViaFileManager: Array<{ from: string; to: string }> = [];
  let mtime = 1000;

  const setFile = (path: string, bytes: Uint8Array): TFile => {
    const copy = new Uint8Array(bytes);
    storage.set(path, copy);
    const existing = tfiles.get(path);
    if (existing) {
      existing.stat.size = copy.byteLength;
      existing.stat.mtime = ++mtime;
      return existing;
    }
    const tf = new TFile(path, copy.byteLength, ++mtime);
    tfiles.set(path, tf);
    return tf;
  };

  for (const [p, b] of Object.entries(initialFiles)) {
    setFile(p, b);
  }

  const adapter = {
    exists: async (p: string) => storage.has(p),
    mkdir: async () => {},
    writeBinary: async (p: string, data: ArrayBuffer) => {
      setFile(p, new Uint8Array(data));
    },
    remove: async (p: string) => {
      storage.delete(p);
      tfiles.delete(p);
    },
    rename: async (oldP: string, newP: string) => {
      const data = storage.get(oldP);
      if (!data) throw new Error(`Missing ${oldP}`);
      storage.delete(oldP);
      const tf = tfiles.get(oldP);
      tfiles.delete(oldP);
      storage.set(newP, data);
      if (tf) {
        tf.path = newP;
        tf.name = newP.split("/").pop() ?? newP;
        tfiles.set(newP, tf);
      } else {
        setFile(newP, data);
      }
    },
    list: async () => ({ files: [], folders: [] }),
    stat: async (p: string) => {
      const tf = tfiles.get(p);
      return tf ? { size: tf.stat.size, mtime: tf.stat.mtime } : null;
    },
  };

  const vault = {
    adapter,
    getFiles: () => Array.from(tfiles.values()),
    getAbstractFileByPath: (p: string) => tfiles.get(p) ?? null,
    readBinary: async (file: TFile) => {
      const data = storage.get(file.path);
      if (!data) throw new Error(`File not found: ${file.path}`);
      return toArrayBuffer(data);
    },
    createBinary: async (p: string, data: ArrayBuffer) =>
      setFile(p, new Uint8Array(data)),
    modifyBinary: async (file: TFile, data: ArrayBuffer) => {
      setFile(file.path, new Uint8Array(data));
    },
    createFolder: async () => {},
    delete: async (file: TFile) => {
      storage.delete(file.path);
      tfiles.delete(file.path);
    },
    rename: async (file: TFile, newPath: string) => {
      await adapter.rename(file.path, newPath);
    },
    getResourcePath: (file: TFile) =>
      `app://local/${file.path}?t=${file.stat.mtime}`,
  } as unknown as Vault;

  const fileManager = {
    renameFile: async (file: TFile, newPath: string) => {
      const from = file.path;
      renamedViaFileManager.push({ from, to: newPath });
      await adapter.rename(from, newPath);
    },
    trashFile: async (file: TFile) => {
      storage.delete(file.path);
      tfiles.delete(file.path);
    },
  };

  const app = {
    vault,
    fileManager,
    workspace: { iterateAllLeaves: () => {} },
  } as unknown as App;

  return { app, vault, storage, tfiles, setFile, renamedViaFileManager };
}

const webDavRule: WebDavRule = {
  id: "dav-1",
  provider: "webdav",
  localFolder: "_ignore/assets",
  remoteBaseUrl: "https://dav.example.com/root",
  enabled: true,
  autoUpload: true,
  useBasicAuth: false,
  customHeaders: {},
};

const s3Rule: S3Rule = {
  id: "s3-1",
  provider: "s3",
  localFolder: "_ignore/s3",
  enabled: true,
  autoUpload: true,
  endpoint: "https://s3.us-east-1.amazonaws.com",
  region: "us-east-1",
  bucket: "my-bucket",
  prefix: "vault",
  accessKeyId: "AKIAEXAMPLE",
  secretAccessKeySecretId: "s3-secret",
  pathStyle: true,
  customHeaders: {},
};

describe("S3 body payload signing", () => {
  it("signs PUT requests with real payload SHA-256 and leaves Content-Type unsigned", async () => {
    const secrets = createMapSecretResolver({ "s3-secret": "wJalrXUtnFEMI" });
    const body = toArrayBuffer(new TextEncoder().encode("hello s3 upload"));
    const expectedHash = await computePayloadSha256Hex(body);
    expect(expectedHash).not.toBe(EMPTY_PAYLOAD_SHA256);

    const prepared = await signS3Request(
      s3Rule,
      {
        url: "https://s3.us-east-1.amazonaws.com/my-bucket/vault/pic.png",
        method: "PUT",
        headers: {},
        body,
      },
      secrets,
      { datetime: "20260401T120000Z" },
    );

    expect(prepared.headers["X-Amz-Content-Sha256"]).toBe(expectedHash);
    expect(prepared.headers["Authorization"]).toContain(
      "SignedHeaders=host;x-amz-content-sha256;x-amz-date",
    );
    expect(prepared.headers["Authorization"]).not.toContain("content-type");
  });
});

describe("AttachmentUploader", () => {
  it("builds deterministic millisecond-timestamp candidate paths cleanly", () => {
    const ts = new Date(2026, 11, 22, 17, 55, 37, 123).getTime();
    expect(formatCollisionTimestamp(ts)).toBe("20261222175537123");
    expect(buildTimestampCandidatePath("_ignore/assets/sub/pic.PNG", ts)).toBe(
      "_ignore/assets/sub/pic_20261222175537123.PNG",
    );
    expect(buildTimestampCandidatePath("_ignore/assets/readme", ts)).toBe(
      "_ignore/assets/readme_20261222175537123",
    );
  });

  it("uses optimistic PUT for small WebDAV nested files (0 MKCOL RTTs when folder exists) and bottom-up MKCOL on 409", async () => {
    const payload = makeBytes(256, 7);
    const env = createMockEnv({
      "_ignore/assets/2026/04/photo.png": payload,
      "_ignore/assets/2026/05/second.png": payload,
    });
    const kv = createMemoryTable<PendingUploadRecord>();
    const queueStore = new UploadQueueStore(kv);

    const existingDirs = new Set<string>(["https://dav.example.com/root/2026/"]);
    const calls: Array<{ method: string; url: string; contentType?: string; bodyLen?: number }> = [];
    const requestFn = async (
      req: RequestUrlParam,
    ): Promise<RequestUrlResponse> => {
      const bodyLen =
        req.body instanceof ArrayBuffer ? req.body.byteLength : undefined;
      calls.push({
        method: req.method ?? "GET",
        url: req.url,
        contentType: req.contentType,
        bodyLen,
      });
      if (req.method === "HEAD") {
        return { status: 404, headers: {}, text: "", json: null, arrayBuffer: new ArrayBuffer(0) };
      }
      if (req.method === "MKCOL") {
        if (existingDirs.has(req.url)) {
          return { status: 405, headers: {}, text: "", json: null, arrayBuffer: new ArrayBuffer(0) };
        }
        // Check immediate parent exists (e.g. /root/2026/04/ requires /root/2026/).
        const parentUrl = req.url.replace(/[^/]+\/$/, "");
        if (parentUrl !== "https://dav.example.com/root/" && !existingDirs.has(parentUrl)) {
          return { status: 409, headers: {}, text: "", json: null, arrayBuffer: new ArrayBuffer(0) };
        }
        existingDirs.add(req.url);
        return { status: 201, headers: {}, text: "", json: null, arrayBuffer: new ArrayBuffer(0) };
      }
      if (req.method === "PUT") {
        const parentUrl = req.url.replace(/[^/]+$/, "");
        if (!existingDirs.has(parentUrl)) {
          return { status: 409, headers: {}, text: "", json: null, arrayBuffer: new ArrayBuffer(0) };
        }
        return { status: 201, headers: {}, text: "", json: null, arrayBuffer: new ArrayBuffer(0) };
      }
      return { status: 500, headers: {}, text: "", json: null, arrayBuffer: new ArrayBuffer(0) };
    };

    const uploader = new AttachmentUploader(
      env.app,
      { ...DEFAULT_SETTINGS, rules: [webDavRule] },
      queueStore,
      { requestFn, settleDelayMs: 0, retryDelayBaseMs: 0 },
    );

    // Case 1: /root/2026/ exists, /root/2026/04/ is missing -> optimistic PUT hits 409 ->
    // bottom-up MKCOL creates ONLY /root/2026/04/ (does NOT waste RTT on /root/2026/) -> retry PUT succeeds!
    uploader.onFileCreated(env.tfiles.get("_ignore/assets/2026/04/photo.png")!);
    await waitUntil(() => !uploader.isPathPending("_ignore/assets/2026/04/photo.png"));

    expect(calls).toEqual([
      {
        method: "HEAD",
        url: "https://dav.example.com/root/2026/04/photo.png",
        contentType: undefined,
        bodyLen: undefined,
      },
      {
        method: "PUT",
        url: "https://dav.example.com/root/2026/04/photo.png",
        contentType: "application/octet-stream",
        bodyLen: 256,
      },
      {
        method: "MKCOL",
        url: "https://dav.example.com/root/2026/04/",
        contentType: undefined,
        bodyLen: undefined,
      },
      {
        method: "PUT",
        url: "https://dav.example.com/root/2026/04/photo.png",
        contentType: "application/octet-stream",
        bodyLen: 256,
      },
    ]);

    // Case 2: /root/2026/05/ already exists -> optimistic PUT succeeds with ZERO MKCOL requests!
    existingDirs.add("https://dav.example.com/root/2026/05/");
    calls.length = 0;
    uploader.onFileCreated(env.tfiles.get("_ignore/assets/2026/05/second.png")!);
    await waitUntil(() => !uploader.isPathPending("_ignore/assets/2026/05/second.png"));

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "HEAD https://dav.example.com/root/2026/05/second.png",
      "PUT https://dav.example.com/root/2026/05/second.png",
    ]);

    // Local file remains intact as hydrated cache and queue is empty.
    expect(env.storage.get("_ignore/assets/2026/04/photo.png")?.byteLength).toBe(256);
    expect(queueStore.size()).toBe(0);
  });

  it("resolves remote name collision using millisecond timestamp with 0 extra HEAD RTTs and restores 0-byte placeholder", async () => {
    const payload = makeBytes(300, 11);
    const env = createMockEnv({
      "_ignore/assets/photo.png": payload,
    });
    const kv = createMemoryTable<PendingUploadRecord>();
    const queueStore = new UploadQueueStore(kv);

    const fixedNow = new Date(2026, 11, 22, 17, 55, 37, 123).getTime();
    const ts0 = formatCollisionTimestamp(fixedNow);

    const remoteFiles = new Map<string, Uint8Array>([
      ["https://dav.example.com/root/photo.png", makeBytes(999, 1)],
    ]);
    const calls: string[] = [];

    const requestFn = async (
      req: RequestUrlParam,
    ): Promise<RequestUrlResponse> => {
      calls.push(`${req.method ?? "GET"} ${req.url}`);
      if (req.method === "HEAD") {
        const existing = remoteFiles.get(req.url);
        return existing
          ? {
              status: 200,
              headers: { "content-length": String(existing.byteLength) },
              text: "",
              json: null,
              arrayBuffer: new ArrayBuffer(0),
            }
          : { status: 404, headers: {}, text: "", json: null, arrayBuffer: new ArrayBuffer(0) };
      }
      if (req.method === "PUT" && req.body instanceof ArrayBuffer) {
        remoteFiles.set(req.url, new Uint8Array(req.body));
        return { status: 201, headers: {}, text: "", json: null, arrayBuffer: new ArrayBuffer(0) };
      }
      return { status: 500, headers: {}, text: "", json: null, arrayBuffer: new ArrayBuffer(0) };
    };

    const uploader = new AttachmentUploader(
      env.app,
      { ...DEFAULT_SETTINGS, rules: [webDavRule] },
      queueStore,
      { requestFn, settleDelayMs: 0, retryDelayBaseMs: 0, now: () => fixedNow },
    );

    uploader.onFileCreated(env.tfiles.get("_ignore/assets/photo.png")!);

    await waitUntil(() => queueStore.size() === 0 && uploader.getStats().active === 0);

    // Only 1 HEAD (on original path) + 1 PUT (on timestamped path) — zero extra candidate HEADs!
    expect(calls).toEqual([
      "HEAD https://dav.example.com/root/photo.png",
      `PUT https://dav.example.com/root/photo_${ts0}.png`,
    ]);
    // Local file was renamed to timestamped name via fileManager (so Obsidian updates note links).
    expect(env.renamedViaFileManager).toEqual([
      {
        from: "_ignore/assets/photo.png",
        to: `_ignore/assets/photo_${ts0}.png`,
      },
    ]);
    // Original path restored as 0-byte placeholder representing existing remote photo.png.
    expect(env.storage.get("_ignore/assets/photo.png")?.byteLength).toBe(0);
    // New renamed file uploaded cleanly and kept locally.
    expect(env.storage.get(`_ignore/assets/photo_${ts0}.png`)?.byteLength).toBe(300);
    expect(
      remoteFiles.get(`https://dav.example.com/root/photo_${ts0}.png`)?.byteLength,
    ).toBe(300);
    // Original remote object untouched.
    expect(
      remoteFiles.get("https://dav.example.com/root/photo.png")?.byteLength,
    ).toBe(999);
  });

  it("handles crash recovery when inFlight PUT already succeeded on remote without renaming", async () => {
    const payload = makeBytes(412, 5);
    const env = createMockEnv({
      "_ignore/assets/crashed.png": payload,
    });
    const kv = createMemoryTable<PendingUploadRecord>();
    const queueStore = new UploadQueueStore(kv);
    queueStore.upsert({
      path: "_ignore/assets/crashed.png",
      ruleId: webDavRule.id,
      createdAt: 100,
      size: 412,
      mtime: 100,
      inFlight: true,
      attempts: 0,
      lastError: null,
    });

    const methods: string[] = [];
    const requestFn = async (
      req: RequestUrlParam,
    ): Promise<RequestUrlResponse> => {
      methods.push(req.method ?? "GET");
      if (req.method === "HEAD") {
        return {
          status: 200,
          headers: { "content-length": "412" },
          text: "",
          json: null,
          arrayBuffer: new ArrayBuffer(0),
        };
      }
      throw new Error("Should not PUT or rename during crash recovery match");
    };

    const uploader = new AttachmentUploader(
      env.app,
      { ...DEFAULT_SETTINGS, rules: [webDavRule] },
      queueStore,
      { requestFn, settleDelayMs: 0, retryDelayBaseMs: 0 },
    );

    const res = await uploader.retryAllPending();
    expect(res).toEqual({ attempted: 1, uploaded: 1, failed: 0 });
    expect(methods).toEqual(["HEAD"]);
    expect(env.renamedViaFileManager).toHaveLength(0);
    expect(queueStore.size()).toBe(0);
    expect(env.storage.get("_ignore/assets/crashed.png")?.byteLength).toBe(412);
  });

  it("overwrites directly when global overwriteExisting is enabled and keeps local file hydrated", async () => {
    const payload = makeBytes(180, 9);
    const env = createMockEnv({
      "_ignore/assets/over.png": payload,
    });
    const kv = createMemoryTable<PendingUploadRecord>();
    const queueStore = new UploadQueueStore(kv);

    const methods: string[] = [];
    const requestFn = async (
      req: RequestUrlParam,
    ): Promise<RequestUrlResponse> => {
      methods.push(req.method ?? "GET");
      return { status: 200, headers: {}, text: "", json: null, arrayBuffer: new ArrayBuffer(0) };
    };

    const uploader = new AttachmentUploader(
      env.app,
      { ...DEFAULT_SETTINGS, overwriteExisting: true, rules: [webDavRule] },
      queueStore,
      {
        requestFn,
        settleDelayMs: 0,
        retryDelayBaseMs: 0,
      },
    );

    uploader.onFileCreated(env.tfiles.get("_ignore/assets/over.png")!);
    await waitUntil(() => queueStore.size() === 0 && uploader.getStats().active === 0);

    // Skipped HEAD, went straight to PUT.
    expect(methods).toEqual(["PUT"]);
    // Local file stays intact as a hydrated cache file.
    expect(env.storage.get("_ignore/assets/over.png")?.byteLength).toBe(180);
  });

  it("blocks files exceeding maxUploadSizeMB and keeps them protected without issuing PUT", async () => {
    const payload = makeBytes(2 * 1024 * 1024, 3); // 2 MiB
    const env = createMockEnv({
      "_ignore/assets/huge.mp4": payload,
    });
    const kv = createMemoryTable<PendingUploadRecord>();
    const queueStore = new UploadQueueStore(kv);
    let requestCount = 0;

    const uploader = new AttachmentUploader(
      env.app,
      { ...DEFAULT_SETTINGS, maxUploadSizeMB: 1, rules: [webDavRule] },
      queueStore,
      {
        requestFn: async () => {
          requestCount++;
          return { status: 200, headers: {}, text: "", json: null, arrayBuffer: new ArrayBuffer(0) };
        },
        settleDelayMs: 0,
        retryDelayBaseMs: 0,
      },
    );

    uploader.onFileCreated(env.tfiles.get("_ignore/assets/huge.mp4")!);
    await waitUntil(() => uploader.getStats().blocked === 1 && uploader.getStats().active === 0);

    expect(requestCount).toBe(0);
    expect(uploader.isPathPending("_ignore/assets/huge.mp4")).toBe(true);
    expect(env.storage.get("_ignore/assets/huge.mp4")?.byteLength).toBe(
      2 * 1024 * 1024,
    );
  });

  it("handles external 0-byte create followed by modify, internal write suppression, and rename into/out of rule folder", async () => {
    const env = createMockEnv({
      "_ignore/assets/zero.png": new Uint8Array(0),
      "_ignore/assets/hydrated.png": makeBytes(120, 4),
      "inbox/moved.png": makeBytes(150, 6),
    });
    const kv = createMemoryTable<PendingUploadRecord>();
    const queueStore = new UploadQueueStore(kv);
    const suppressor = new InternalWriteSuppressor(500);
    const uploadedUrls: string[] = [];

    const requestFn = async (
      req: RequestUrlParam,
    ): Promise<RequestUrlResponse> => {
      if (req.method === "HEAD") {
        return { status: 404, headers: {}, text: "", json: null, arrayBuffer: new ArrayBuffer(0) };
      }
      if (req.method === "PUT") {
        uploadedUrls.push(req.url);
        return { status: 201, headers: {}, text: "", json: null, arrayBuffer: new ArrayBuffer(0) };
      }
      return { status: 500, headers: {}, text: "", json: null, arrayBuffer: new ArrayBuffer(0) };
    };

    const uploader = new AttachmentUploader(
      env.app,
      { ...DEFAULT_SETTINGS, rules: [webDavRule] },
      queueStore,
      { requestFn, suppressor, settleDelayMs: 0, retryDelayBaseMs: 0 },
    );

    // Suppressed internal hydration write must NOT enqueue upload.
    suppressor.suppress("_ignore/assets/hydrated.png", 500);
    uploader.onFileCreated(env.tfiles.get("_ignore/assets/hydrated.png")!);
    expect(uploader.isPathPending("_ignore/assets/hydrated.png")).toBe(false);

    // External 0-byte create followed by modify with actual bytes DOES upload.
    uploader.onFileCreated(env.tfiles.get("_ignore/assets/zero.png")!);
    expect(uploader.isPathPending("_ignore/assets/zero.png")).toBe(false);
    env.setFile("_ignore/assets/zero.png", makeBytes(90, 2));
    uploader.onFileModified(env.tfiles.get("_ignore/assets/zero.png")!);

    // Rename from outside rule folder into rule folder DOES upload.
    await env.vault.rename(
      env.tfiles.get("inbox/moved.png")!,
      "_ignore/assets/moved.png",
    );
    uploader.onFileRenamed(
      env.tfiles.get("_ignore/assets/moved.png")!,
      "inbox/moved.png",
    );

    await waitUntil(() => uploadedUrls.length === 2 && queueStore.size() === 0);
    expect(uploadedUrls.sort()).toEqual([
      "https://dav.example.com/root/moved.png",
      "https://dav.example.com/root/zero.png",
    ]);
  });

  it("scans and uploads only local-only files without redundant HEAD or renaming already-remote hydrated cache files", async () => {
    const env = createMockEnv({
      "_ignore/assets/already-remote.png": makeBytes(100, 1),
      "_ignore/assets/local-new.png": makeBytes(200, 2),
      "_ignore/assets/placeholder.png": new Uint8Array(0),
    });
    const kv = createMemoryTable<PendingUploadRecord>();
    const queueStore = new UploadQueueStore(kv);
    const methods: string[] = [];
    const putUrls: string[] = [];

    const propfindXml = `<?xml version="1.0" encoding="utf-8"?>
      <D:multistatus xmlns:D="DAV:">
        <D:response>
          <D:href>/root/</D:href>
          <D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat>
        </D:response>
        <D:response>
          <D:href>/root/already-remote.png</D:href>
          <D:propstat><D:prop><D:resourcetype/><D:getcontentlength>100</D:getcontentlength></D:prop></D:propstat>
        </D:response>
      </D:multistatus>`;

    const requestFn = async (
      req: RequestUrlParam,
    ): Promise<RequestUrlResponse> => {
      methods.push(req.method ?? "GET");
      if (req.method === "PROPFIND") {
        return { status: 207, headers: {}, text: propfindXml, json: null, arrayBuffer: new ArrayBuffer(0) };
      }
      if (req.method === "PUT") {
        putUrls.push(req.url);
        return { status: 201, headers: {}, text: "", json: null, arrayBuffer: new ArrayBuffer(0) };
      }
      return { status: 500, headers: {}, text: "", json: null, arrayBuffer: new ArrayBuffer(0) };
    };

    const uploader = new AttachmentUploader(
      env.app,
      { ...DEFAULT_SETTINGS, rules: [webDavRule] },
      queueStore,
      { requestFn, settleDelayMs: 0, retryDelayBaseMs: 0 },
    );

    const result = await uploader.scanAndEnqueueLocalOnlyFiles();
    expect(result).toEqual({
      enqueued: 1,
      skippedRemoteExisting: 1,
      errors: [],
    });
    // Zero redundant HEAD requests after complete PROPFIND listing!
    expect(methods).toEqual(["PROPFIND", "PUT"]);
    expect(putUrls).toEqual(["https://dav.example.com/root/local-new.png"]);
    expect(env.renamedViaFileManager).toHaveLength(0);
  });
});

describe("Protection & persistent LRU integration", () => {
  it("protects files newly queued WHILE remote listing is running via live isProtected callback", async () => {
    const env = createMockEnv({
      "_ignore/assets/stale.png": makeBytes(100, 1),
    });
    const pendingSet = new Set<string>();

    const propfindXml = `<?xml version="1.0" encoding="utf-8"?>
      <D:multistatus xmlns:D="DAV:">
        <D:response>
          <D:href>/root/</D:href>
          <D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat>
        </D:response>
      </D:multistatus>`;

    const summary = await syncPlaceholdersForRule(
      env.vault,
      webDavRule,
      DEFAULT_SETTINGS.extensions,
      {
        requestFn: async () => {
          // Simulate user pasting a brand-new image WHILE remote PROPFIND is in flight!
          env.setFile("_ignore/assets/just-pasted.png", makeBytes(500, 9));
          pendingSet.add("_ignore/assets/just-pasted.png");
          return {
            status: 207,
            headers: {},
            text: propfindXml,
            json: null,
            arrayBuffer: new ArrayBuffer(0),
          };
        },
        isProtected: (p) => pendingSet.has(p),
        deletePolicy: {
          deletePlaceholder: (f) => env.vault.delete(f),
          removeLocalFile: (f) => env.vault.delete(f),
        },
      },
    );

    expect(summary.removedLocalFiles).toBe(1);
    expect(summary.protectedSkipped).toBe(1);
    expect(env.storage.has("_ignore/assets/stale.png")).toBe(false);
    expect(env.storage.get("_ignore/assets/just-pasted.png")?.byteLength).toBe(500);
  });

  it("protects pending upload files from dehydrate and excludes them from LRU cache cap accounting", async () => {
    const env = createMockEnv({
      "_ignore/assets/pending-upload.png": makeBytes(900, 1),
      "_ignore/assets/cached-old.png": makeBytes(400, 2),
      "_ignore/assets/cached-new.png": makeBytes(400, 3),
    });
    const pending = new Set(["_ignore/assets/pending-upload.png"]);

    // 1. Dehydrate skips pending upload.
    const dSummary = await dehydrateRuleFolder(
      env.vault,
      webDavRule,
      DEFAULT_SETTINGS.extensions,
      { isProtected: (p) => pending.has(p) },
    );
    expect(dSummary.dehydratedFiles).toBe(2);
    expect(env.storage.get("_ignore/assets/pending-upload.png")?.byteLength).toBe(900);

    // 2. Restore cached files and test LRU cap = 800 bytes:
    // pending-upload (900 B) is excluded from usage accounting, so cached-old (400) + cached-new (400) = 800 <= 800 -> zero evictions!
    env.setFile("_ignore/assets/cached-old.png", makeBytes(400, 2));
    env.setFile("_ignore/assets/cached-new.png", makeBytes(400, 3));

    const noEvict = await enforceLocalCacheLimit(
      env.vault,
      [webDavRule],
      DEFAULT_SETTINGS.extensions,
      800,
      new Map(),
      (p) => pending.has(p),
      undefined,
      undefined,
      { isExcludedFromUsage: (p) => pending.has(p) },
    );
    expect(noEvict.dehydratedFiles).toBe(0);

    // 3. Lower cap to 500 bytes: evicts only cached-old, never pending-upload!
    const evictOne = await enforceLocalCacheLimit(
      env.vault,
      [webDavRule],
      DEFAULT_SETTINGS.extensions,
      500,
      new Map([
        ["_ignore/assets/cached-old.png", 100],
        ["_ignore/assets/cached-new.png", 200],
      ]),
      (p) => pending.has(p),
      undefined,
      undefined,
      { isExcludedFromUsage: (p) => pending.has(p) },
    );
    expect(evictOne.dehydratedFiles).toBe(1);
    expect(env.storage.get("_ignore/assets/cached-old.png")?.byteLength).toBe(0);
    expect(env.storage.get("_ignore/assets/cached-new.png")?.byteLength).toBe(400);
    expect(env.storage.get("_ignore/assets/pending-upload.png")?.byteLength).toBe(900);
  });

  it("persists true LRU access timestamps across PlaceholderHydrator restarts", async () => {
    const env = createMockEnv({
      "_ignore/assets/old-mtime-frequent.png": makeBytes(600 * 1024, 1),
      "_ignore/assets/new-mtime-rare.png": makeBytes(600 * 1024, 2),
    });
    // old-mtime-frequent has MUCH older mtime than new-mtime-rare.
    env.tfiles.get("_ignore/assets/old-mtime-frequent.png")!.stat.mtime = 100;
    env.tfiles.get("_ignore/assets/new-mtime-rare.png")!.stat.mtime = 999_999;

    const lruTable = createMemoryTable<number>();
    const rules: FolderRule[] = [webDavRule];

    // Session 1: user opens old-mtime-frequent recently, then Obsidian closes.
    const lruStore1 = new LruAccessStore(lruTable, { debounceMs: 5000 });
    await lruStore1.load();
    const hydrator1 = new PlaceholderHydrator(
      env.app,
      { ...DEFAULT_SETTINGS, rules, maxLocalCacheMB: 1 },
      undefined,
      undefined,
      { lruStore: lruStore1 },
    );
    hydrator1.onFileOpened(
      env.tfiles.get("_ignore/assets/old-mtime-frequent.png")!,
    );
    await hydrator1.destroy(); // flushes dirty LRU keys to IndexedDB table

    // Session 2 (after restart): new PlaceholderHydrator loads persisted LRU timestamps.
    const lruStore2 = new LruAccessStore(lruTable, { debounceMs: 0 });
    await lruStore2.load();
    const hydrator2 = new PlaceholderHydrator(
      env.app,
      { ...DEFAULT_SETTINGS, rules, maxLocalCacheMB: 1 },
      undefined,
      undefined,
      { lruStore: lruStore2 },
    );

    const res = await hydrator2.enforceCacheLimit();
    expect(res.dehydratedFiles).toBe(1);
    // True LRU: evicted new-mtime-rare (never accessed), KEPT old-mtime-frequent (accessed in previous session)!
    expect(
      env.storage.get("_ignore/assets/old-mtime-frequent.png")?.byteLength,
    ).toBe(600 * 1024);
    expect(env.storage.get("_ignore/assets/new-mtime-rare.png")?.byteLength).toBe(
      0,
    );
    await hydrator2.destroy();
  });

  it("preserves and uploads newer local version modified mid-flight under default overwriteExisting: false (even with settleDelayMs: 0)", async () => {
    const v1 = makeBytes(100, 1);
    const v2 = makeBytes(250, 2);
    const env = createMockEnv({
      "_ignore/assets/photo.png": v1,
    });
    const kv = createMemoryTable<PendingUploadRecord>();
    const queueStore = new UploadQueueStore(kv);

    const remoteObjects = new Map<string, Uint8Array>();
    const putLog: Array<{ url: string; size: number }> = [];
    let releaseFirstPut!: () => void;
    let markFirstPutStarted!: () => void;
    const firstPutEntered = new Promise<void>((resolve) => {
      markFirstPutStarted = resolve;
    });
    const firstPutGate = new Promise<void>((resolve) => {
      releaseFirstPut = resolve;
    });

    const requestFn = async (
      req: RequestUrlParam,
    ): Promise<RequestUrlResponse> => {
      if (req.method === "HEAD") {
        const existing = remoteObjects.get(req.url);
        if (existing) {
          return {
            status: 200,
            headers: { "content-length": String(existing.byteLength) },
            text: "",
            json: null,
            arrayBuffer: new ArrayBuffer(0),
          };
        }
        return {
          status: 404,
          headers: {},
          text: "",
          json: null,
          arrayBuffer: new ArrayBuffer(0),
        };
      }
      if (req.method === "PUT") {
        const body = new Uint8Array(req.body as ArrayBuffer).slice();
        if (putLog.length === 0) {
          markFirstPutStarted();
          await firstPutGate;
        }
        remoteObjects.set(req.url, body);
        putLog.push({ url: req.url, size: body.byteLength });
        return {
          status: 201,
          headers: {},
          text: "",
          json: null,
          arrayBuffer: new ArrayBuffer(0),
        };
      }
      return {
        status: 500,
        headers: {},
        text: "",
        json: null,
        arrayBuffer: new ArrayBuffer(0),
      };
    };

    const fixedNow = new Date(2026, 11, 22, 18, 4, 16, 123).getTime();
    const uploader = new AttachmentUploader(
      env.app,
      { ...DEFAULT_SETTINGS, rules: [webDavRule], overwriteExisting: false },
      queueStore,
      {
        requestFn,
        settleDelayMs: 0,
        retryDelayBaseMs: 0,
        now: () => fixedNow,
      },
    );

    uploader.onFileCreated(env.tfiles.get("_ignore/assets/photo.png")!);
    await firstPutEntered;

    // Modify local file while first PUT is still in flight.
    env.setFile("_ignore/assets/photo.png", v2);
    env.tfiles.get("_ignore/assets/photo.png")!.stat.mtime += 5000;
    uploader.onFileModified(env.tfiles.get("_ignore/assets/photo.png")!);

    // Finish first PUT -> old task must NOT drop queue record; follow-up must run automatically.
    releaseFirstPut();

    await waitUntil(() => putLog.length === 2 && queueStore.size() === 0);

    expect(putLog).toEqual([
      { url: "https://dav.example.com/root/photo.png", size: 100 },
      {
        url: "https://dav.example.com/root/photo_20261222180416123.png",
        size: 250,
      },
    ]);
    expect(env.storage.get("_ignore/assets/photo.png")?.byteLength).toBe(0);
    expect(
      env.storage.get("_ignore/assets/photo_20261222180416123.png")?.byteLength,
    ).toBe(250);
  });

  it("re-uploads newer version modified mid-flight under overwriteExisting: true with settleDelayMs: 0", async () => {
    const v1 = makeBytes(120, 1);
    const v2 = makeBytes(340, 2);
    const env = createMockEnv({
      "_ignore/assets/edit.png": v1,
    });
    const kv = createMemoryTable<PendingUploadRecord>();
    const queueStore = new UploadQueueStore(kv);

    const putSizes: number[] = [];
    let markFirstEntered!: () => void;
    const firstEntered = new Promise<void>((r) => {
      markFirstEntered = r;
    });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });

    const requestFn = async (
      req: RequestUrlParam,
    ): Promise<RequestUrlResponse> => {
      if (req.method === "PUT") {
        const len = (req.body as ArrayBuffer).byteLength;
        if (putSizes.length === 0) {
          markFirstEntered();
          await firstGate;
        }
        putSizes.push(len);
        return {
          status: 201,
          headers: {},
          text: "",
          json: null,
          arrayBuffer: new ArrayBuffer(0),
        };
      }
      return {
        status: 500,
        headers: {},
        text: "",
        json: null,
        arrayBuffer: new ArrayBuffer(0),
      };
    };

    const uploader = new AttachmentUploader(
      env.app,
      { ...DEFAULT_SETTINGS, rules: [webDavRule], overwriteExisting: true },
      queueStore,
      { requestFn, settleDelayMs: 0, retryDelayBaseMs: 0 },
    );

    uploader.onFileCreated(env.tfiles.get("_ignore/assets/edit.png")!);
    await firstEntered;

    env.setFile("_ignore/assets/edit.png", v2);
    env.tfiles.get("_ignore/assets/edit.png")!.stat.mtime += 1000;
    uploader.onFileModified(env.tfiles.get("_ignore/assets/edit.png")!);

    releaseFirst();

    await waitUntil(() => putSizes.length === 2 && queueStore.size() === 0);
    expect(putSizes).toEqual([120, 340]);
  });

  it("keeps queue record across destroy() if local file changed while PUT was in flight", async () => {
    const v1 = makeBytes(80, 1);
    const v2 = makeBytes(180, 2);
    const env = createMockEnv({
      "_ignore/assets/unload.png": v1,
    });
    const kv = createMemoryTable<PendingUploadRecord>();
    const queueStore = new UploadQueueStore(kv);

    let markEntered!: () => void;
    const entered = new Promise<void>((r) => {
      markEntered = r;
    });
    let releasePut!: () => void;
    const gate = new Promise<void>((r) => {
      releasePut = r;
    });

    const requestFn = async (
      req: RequestUrlParam,
    ): Promise<RequestUrlResponse> => {
      if (req.method === "HEAD") {
        return { status: 404, headers: {}, text: "", json: null, arrayBuffer: new ArrayBuffer(0) };
      }
      if (req.method === "PUT") {
        markEntered();
        await gate;
        return { status: 201, headers: {}, text: "", json: null, arrayBuffer: new ArrayBuffer(0) };
      }
      return { status: 500, headers: {}, text: "", json: null, arrayBuffer: new ArrayBuffer(0) };
    };

    const uploader = new AttachmentUploader(
      env.app,
      { ...DEFAULT_SETTINGS, rules: [webDavRule], overwriteExisting: false },
      queueStore,
      { requestFn, settleDelayMs: 0, retryDelayBaseMs: 0 },
    );

    uploader.onFileCreated(env.tfiles.get("_ignore/assets/unload.png")!);
    await entered;

    // Modify file and immediately destroy uploader (plugin unload) before PUT resolves.
    env.setFile("_ignore/assets/unload.png", v2);
    env.tfiles.get("_ignore/assets/unload.png")!.stat.mtime += 2000;
    uploader.destroy();
    releasePut();

    await new Promise((r) => setTimeout(r, 20));

    await queueStore.whenPersisted();

    // Newer version must remain persisted in queueStore for next startup!
    const reloaded = new UploadQueueStore(kv);
    await reloaded.load();
    expect(reloaded.get("_ignore/assets/unload.png")).toMatchObject({
      size: 180,
      inFlight: false,
    });
  });
});
