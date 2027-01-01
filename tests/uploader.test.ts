import { describe, expect, it } from "vitest";
import type { App, RequestUrlParam, RequestUrlResponse, Vault } from "obsidian";
import { TFile } from "./mocks/obsidian";
import {
  dehydrateFiles,
  enforceLocalCacheLimit,
  PlaceholderHydrator,
} from "../src/download";
import {
  computePayloadSha256Hex,
  EMPTY_PAYLOAD_SHA256,
  signS3Request,
} from "../src/providers/s3/signing";
import { createMapSecretResolver } from "../src/core/secrets";
import { DEFAULT_SETTINGS } from "../src/core/settings";
import {
  createMemoryTable,
  LruAccessStore,
  UploadQueueStore,
  type LruManagedEntry,
} from "../src/storage";
import type { PendingUploadRecord } from "../src/upload/types";
import { syncPlaceholdersForRule } from "../src/download/placeholder-sync";
import type { FolderRule, S3Rule, WebDavRule } from "../src/core/types";
import {
  AttachmentUploader,
  buildTimestampCandidatePath,
  computeBatchListThreshold,
  formatCollisionTimestamp,
} from "../src/upload";
import { InternalWriteSuppressor } from "../src/core/write-suppressor";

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

const UPLOAD_ENABLED_SETTINGS = {
  ...DEFAULT_SETTINGS,
  allowUpload: true,
};

const webDavRule: WebDavRule = {
  id: "dav-1",
  provider: "webdav",
  localFolder: "_ignore/assets",
  remoteBaseUrl: "https://dav.example.com/root",
  enabled: true,
  useBasicAuth: false,
  customHeaders: {},
};

const s3Rule: S3Rule = {
  id: "s3-1",
  provider: "s3",
  localFolder: "_ignore/s3",
  enabled: true,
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

    const existingDirs = new Set<string>([
      "https://dav.example.com/root/2026/",
    ]);
    const calls: Array<{
      method: string;
      url: string;
      contentType?: string;
      bodyLen?: number;
    }> = [];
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
      if (req.method === "PROPFIND") {
        return {
          status: 404,
          headers: {},
          text: "",
          json: null,
          arrayBuffer: new ArrayBuffer(0),
        };
      }
      if (req.method === "MKCOL") {
        if (existingDirs.has(req.url)) {
          return {
            status: 405,
            headers: {},
            text: "",
            json: null,
            arrayBuffer: new ArrayBuffer(0),
          };
        }
        // Check immediate parent exists (e.g. /root/2026/04/ requires /root/2026/).
        const parentUrl = req.url.replace(/[^/]+\/$/, "");
        if (
          parentUrl !== "https://dav.example.com/root/" &&
          !existingDirs.has(parentUrl)
        ) {
          return {
            status: 409,
            headers: {},
            text: "",
            json: null,
            arrayBuffer: new ArrayBuffer(0),
          };
        }
        existingDirs.add(req.url);
        return {
          status: 201,
          headers: {},
          text: "",
          json: null,
          arrayBuffer: new ArrayBuffer(0),
        };
      }
      if (req.method === "PUT") {
        const parentUrl = req.url.replace(/[^/]+$/, "");
        if (!existingDirs.has(parentUrl)) {
          return {
            status: 409,
            headers: {},
            text: "",
            json: null,
            arrayBuffer: new ArrayBuffer(0),
          };
        }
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
      { ...UPLOAD_ENABLED_SETTINGS, rules: [webDavRule] },
      queueStore,
      { requestFn, settleDelayMs: 0, retryDelayBaseMs: 0 },
    );

    // Case 1: /root/2026/ exists, /root/2026/04/ is missing -> optimistic PUT hits 409 ->
    // bottom-up MKCOL creates ONLY /root/2026/04/ (does NOT waste RTT on /root/2026/) -> retry PUT succeeds!
    uploader.onFileCreated(env.tfiles.get("_ignore/assets/2026/04/photo.png")!);
    await waitUntil(
      () => !uploader.isPathPending("_ignore/assets/2026/04/photo.png"),
    );

    expect(calls).toEqual([
      {
        method: "PROPFIND",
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
    uploader.onFileCreated(
      env.tfiles.get("_ignore/assets/2026/05/second.png")!,
    );
    await waitUntil(
      () => !uploader.isPathPending("_ignore/assets/2026/05/second.png"),
    );

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "PROPFIND https://dav.example.com/root/2026/05/second.png",
      "PUT https://dav.example.com/root/2026/05/second.png",
    ]);

    // Local file remains intact as hydrated cache and queue is empty.
    expect(
      env.storage.get("_ignore/assets/2026/04/photo.png")?.byteLength,
    ).toBe(256);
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
      if (req.method === "PROPFIND") {
        const existing = remoteFiles.get(req.url);
        return existing
          ? {
              status: 207,
              headers: {},
              text: `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>${new URL(req.url).pathname}</D:href><D:propstat><D:prop><D:resourcetype/><D:getcontentlength>${existing.byteLength}</D:getcontentlength></D:prop></D:propstat></D:response></D:multistatus>`,
              json: null,
              arrayBuffer: new ArrayBuffer(0),
            }
          : {
              status: 404,
              headers: {},
              text: "",
              json: null,
              arrayBuffer: new ArrayBuffer(0),
            };
      }
      if (req.method === "PUT" && req.body instanceof ArrayBuffer) {
        remoteFiles.set(req.url, new Uint8Array(req.body));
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
      { ...UPLOAD_ENABLED_SETTINGS, rules: [webDavRule] },
      queueStore,
      { requestFn, settleDelayMs: 0, retryDelayBaseMs: 0, now: () => fixedNow },
    );

    uploader.onFileCreated(env.tfiles.get("_ignore/assets/photo.png")!);

    await waitUntil(
      () => queueStore.size() === 0 && uploader.getStats().active === 0,
    );

    // Only 1 PROPFIND Depth: 0 (on original path) + 1 PUT (on timestamped path) — zero extra candidate probes!
    expect(calls).toEqual([
      "PROPFIND https://dav.example.com/root/photo.png",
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
    expect(env.storage.get(`_ignore/assets/photo_${ts0}.png`)?.byteLength).toBe(
      300,
    );
    expect(
      remoteFiles.get(`https://dav.example.com/root/photo_${ts0}.png`)
        ?.byteLength,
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
    const crashedFile = env.tfiles.get("_ignore/assets/crashed.png")!;
    queueStore.upsert({
      path: crashedFile.path,
      ruleId: webDavRule.id,
      createdAt: 100,
      size: crashedFile.stat.size,
      mtime: crashedFile.stat.mtime,
      inFlight: true,
      attempts: 0,
      lastError: null,
    });

    const methods: string[] = [];
    const requestFn = async (
      req: RequestUrlParam,
    ): Promise<RequestUrlResponse> => {
      methods.push(req.method ?? "GET");
      if (req.method === "PROPFIND") {
        return {
          status: 207,
          headers: {},
          text: `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>/root/crashed.png</D:href><D:propstat><D:prop><D:resourcetype/><D:getcontentlength>412</D:getcontentlength></D:prop></D:propstat></D:response></D:multistatus>`,
          json: null,
          arrayBuffer: new ArrayBuffer(0),
        };
      }
      throw new Error("Should not PUT or rename during crash recovery match");
    };

    const uploader = new AttachmentUploader(
      env.app,
      { ...UPLOAD_ENABLED_SETTINGS, rules: [webDavRule] },
      queueStore,
      { requestFn, settleDelayMs: 0, retryDelayBaseMs: 0 },
    );

    const res = await uploader.retryAllPending();
    expect(res).toEqual({ attempted: 1, uploaded: 1, failed: 0 });
    expect(methods).toEqual(["PROPFIND"]);
    expect(env.renamedViaFileManager).toHaveLength(0);
    expect(queueStore.size()).toBe(0);
    expect(env.storage.get("_ignore/assets/crashed.png")?.byteLength).toBe(412);
  });

  it("fast-forward overwrites when remote version matches baseline and keeps local file hydrated", async () => {
    const payload = makeBytes(180, 9);
    const env = createMockEnv({
      "_ignore/assets/over.png": payload,
    });
    const kv = createMemoryTable<PendingUploadRecord>();
    const queueStore = new UploadQueueStore(kv);

    const methods: string[] = [];
    const propfindXml = `<?xml version="1.0" encoding="utf-8"?>
      <D:multistatus xmlns:D="DAV:">
        <D:response>
          <D:href>/root/over.png</D:href>
          <D:propstat><D:prop><D:resourcetype/><D:getcontentlength>100</D:getcontentlength><D:getetag>"v1"</D:getetag></D:prop></D:propstat>
        </D:response>
      </D:multistatus>`;
    const requestFn = async (
      req: RequestUrlParam,
    ): Promise<RequestUrlResponse> => {
      methods.push(req.method ?? "GET");
      if (req.method === "PROPFIND") {
        return {
          status: 207,
          headers: {},
          text: propfindXml,
          json: null,
          arrayBuffer: new ArrayBuffer(0),
        };
      }
      return {
        status: 200,
        headers: { ETag: '"v2"' },
        text: "",
        json: null,
        arrayBuffer: new ArrayBuffer(0),
      };
    };

    const uploader = new AttachmentUploader(
      env.app,
      { ...UPLOAD_ENABLED_SETTINGS, rules: [webDavRule] },
      queueStore,
      {
        requestFn,
        settleDelayMs: 0,
        retryDelayBaseMs: 0,
        getBaseline: (path) =>
          path === "_ignore/assets/over.png"
            ? {
                accessedAt: 1,
                size: 100,
                mtime: 1,
                remoteUrl: "https://dav.example.com/root/over.png",
                remoteVersion: "etag:v1",
              }
            : undefined,
      },
    );

    uploader.onFileModified(env.tfiles.get("_ignore/assets/over.png")!);
    await waitUntil(
      () => queueStore.size() === 0 && uploader.getStats().active === 0,
    );

    expect(methods).toEqual(["PROPFIND", "PUT"]);
    expect(uploader.getConflicts()).toHaveLength(0);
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
      { ...UPLOAD_ENABLED_SETTINGS, maxUploadSizeMB: 1, rules: [webDavRule] },
      queueStore,
      {
        requestFn: async () => {
          requestCount++;
          return {
            status: 200,
            headers: {},
            text: "",
            json: null,
            arrayBuffer: new ArrayBuffer(0),
          };
        },
        settleDelayMs: 0,
        retryDelayBaseMs: 0,
      },
    );

    uploader.onFileCreated(env.tfiles.get("_ignore/assets/huge.mp4")!);
    await waitUntil(
      () =>
        uploader.getStats().blocked === 1 && uploader.getStats().active === 0,
    );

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
      if (req.method === "PROPFIND") {
        return {
          status: 404,
          headers: {},
          text: "",
          json: null,
          arrayBuffer: new ArrayBuffer(0),
        };
      }
      if (req.method === "PUT") {
        uploadedUrls.push(req.url);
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
      { ...UPLOAD_ENABLED_SETTINGS, rules: [webDavRule] },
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
        return {
          status: 207,
          headers: {},
          text: propfindXml,
          json: null,
          arrayBuffer: new ArrayBuffer(0),
        };
      }
      if (req.method === "PUT") {
        putUrls.push(req.url);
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

    const adopted: Array<{
      path: string;
      size: number;
      remoteVersion?: string;
    }> = [];
    const uploader = new AttachmentUploader(
      env.app,
      { ...UPLOAD_ENABLED_SETTINGS, rules: [webDavRule] },
      queueStore,
      {
        requestFn,
        settleDelayMs: 0,
        retryDelayBaseMs: 0,
        onAdoptBaseline: (path, meta) => {
          adopted.push({
            path,
            size: meta.size,
            remoteVersion: meta.remoteVersion,
          });
        },
      },
    );

    const result = await uploader.scanAndEnqueueLocalOnlyFiles();
    expect(result).toEqual({
      enqueued: 1,
      uploaded: 1,
      failed: 0,
      refreshed: 0,
      conflicts: 0,
      skippedRemoteExisting: 1,
      skippedPending: 0,
      errors: [],
    });
    // Zero redundant HEAD requests after complete PROPFIND listing!
    expect(methods).toEqual(["PROPFIND", "PUT"]);
    expect(putUrls).toEqual(["https://dav.example.com/root/local-new.png"]);
    expect(env.renamedViaFileManager).toHaveLength(0);
    // Same-size file with no baseline is adopted cleanly without conflict.
    expect(adopted).toEqual([
      {
        path: "_ignore/assets/already-remote.png",
        size: 100,
        remoteVersion: "size:100",
      },
    ]);
    expect(uploader.getConflicts()).toEqual([]);
  });

  it("reconcileConflictsForRule adopts same-size matches and flags mismatched sizes as unknown_remote conflicts", () => {
    const env = createMockEnv({
      "_ignore/assets/same.jpg": makeBytes(500, 1),
      "_ignore/assets/diff.jpg": makeBytes(900, 2),
    });
    const adopted: string[] = [];
    const uploader = new AttachmentUploader(
      env.app,
      { ...UPLOAD_ENABLED_SETTINGS, rules: [webDavRule] },
      new UploadQueueStore(createMemoryTable<PendingUploadRecord>()),
      {
        onAdoptBaseline: (path) => adopted.push(path),
      },
    );

    const res = uploader.reconcileConflictsForRule(
      webDavRule,
      new Map([
        [
          "_ignore/assets/same.jpg",
          { relativePath: "same.jpg", size: 500, etag: '"e1"' },
        ],
        [
          "_ignore/assets/diff.jpg",
          { relativePath: "diff.jpg", size: 400, etag: '"e2"' },
        ],
      ]),
    );

    expect(res).toEqual({ conflicts: 1, adopted: 1 });
    expect(adopted).toEqual(["_ignore/assets/same.jpg"]);
    expect(uploader.getConflicts().map((c) => [c.path, c.kind])).toEqual([
      ["_ignore/assets/diff.jpg", "unknown_remote"],
    ]);
  });

  it("fast-forwards offline edits, silently refreshes remote updates, and surfaces conflicts & weak versions", async () => {
    const env = createMockEnv({
      "_ignore/assets/ff.png": makeBytes(200, 1),
      "_ignore/assets/remote-new.png": makeBytes(100, 2),
      "_ignore/assets/both.png": makeBytes(220, 3),
      "_ignore/assets/weak.png": makeBytes(250, 4),
      "_ignore/assets/queued.png": makeBytes(300, 5),
    });
    const ffFile = env.tfiles.get("_ignore/assets/ff.png")!;
    const remoteNewFile = env.tfiles.get("_ignore/assets/remote-new.png")!;
    const bothFile = env.tfiles.get("_ignore/assets/both.png")!;
    const weakFile = env.tfiles.get("_ignore/assets/weak.png")!;

    const baselines = new Map<string, LruManagedEntry>([
      [
        ffFile.path,
        {
          accessedAt: 1,
          size: 100,
          mtime: ffFile.stat.mtime - 1000,
          remoteUrl: "https://dav.example.com/root/ff.png",
          remoteVersion: "etag:v1",
        },
      ],
      [
        remoteNewFile.path,
        {
          accessedAt: 1,
          size: remoteNewFile.stat.size,
          mtime: remoteNewFile.stat.mtime,
          remoteUrl: "https://dav.example.com/root/remote-new.png",
          remoteVersion: "etag:r1",
        },
      ],
      [
        bothFile.path,
        {
          accessedAt: 1,
          size: 100,
          mtime: bothFile.stat.mtime - 1000,
          remoteUrl: "https://dav.example.com/root/both.png",
          remoteVersion: "etag:b1",
        },
      ],
      [
        weakFile.path,
        {
          accessedAt: 1,
          size: 100,
          mtime: weakFile.stat.mtime - 1000,
          remoteUrl: "https://dav.example.com/root/weak.png",
          remoteVersion: "size:100",
        },
      ],
    ]);

    const queueStore = new UploadQueueStore(
      createMemoryTable<PendingUploadRecord>(),
    );
    queueStore.upsert({
      path: "_ignore/assets/queued.png",
      ruleId: webDavRule.id,
      createdAt: Date.now(),
      size: 300,
      mtime: 1000,
      inFlight: false,
      attempts: 1,
      lastError: "Timeout",
    });

    const propfindXml = `<?xml version="1.0" encoding="utf-8"?>
      <D:multistatus xmlns:D="DAV:">
        <D:response><D:href>/root/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
        <D:response><D:href>/root/ff.png</D:href><D:propstat><D:prop><D:resourcetype/><D:getcontentlength>100</D:getcontentlength><D:getetag>"v1"</D:getetag></D:prop></D:propstat></D:response>
        <D:response><D:href>/root/remote-new.png</D:href><D:propstat><D:prop><D:resourcetype/><D:getcontentlength>120</D:getcontentlength><D:getetag>"r2"</D:getetag></D:prop></D:propstat></D:response>
        <D:response><D:href>/root/both.png</D:href><D:propstat><D:prop><D:resourcetype/><D:getcontentlength>150</D:getcontentlength><D:getetag>"b2"</D:getetag></D:prop></D:propstat></D:response>
        <D:response><D:href>/root/weak.png</D:href><D:propstat><D:prop><D:resourcetype/><D:getcontentlength>100</D:getcontentlength></D:prop></D:propstat></D:response>
      </D:multistatus>`;

    const putUrls: string[] = [];
    const refreshedPaths: string[] = [];
    const uploader = new AttachmentUploader(
      env.app,
      { ...UPLOAD_ENABLED_SETTINGS, rules: [webDavRule] },
      queueStore,
      {
        requestFn: async (req): Promise<RequestUrlResponse> => {
          if (req.method === "PROPFIND") {
            return {
              status: 207,
              headers: {},
              text: propfindXml,
              json: null,
              arrayBuffer: new ArrayBuffer(0),
            };
          }
          if (req.method === "PUT") {
            putUrls.push(req.url);
            return {
              status: 200,
              headers: { ETag: '"v2"' },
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
        },
        getBaseline: (p) => baselines.get(p),
        onRemoteUpdatedFile: async (f) => {
          refreshedPaths.push(f.path);
          return true;
        },
        settleDelayMs: 0,
        retryDelayBaseMs: 0,
      },
    );

    const res = await uploader.scanAndEnqueueLocalOnlyFiles();
    expect(res).toEqual({
      enqueued: 1,
      uploaded: 1,
      failed: 0,
      refreshed: 1,
      conflicts: 2,
      skippedRemoteExisting: 0,
      skippedPending: 1,
      errors: [],
    });
    expect(putUrls).toEqual(["https://dav.example.com/root/ff.png"]);
    expect(refreshedPaths).toEqual(["_ignore/assets/remote-new.png"]);
    expect(uploader.getConflicts().map((c) => [c.path, c.kind])).toEqual([
      ["_ignore/assets/both.png", "both_modified"],
      ["_ignore/assets/weak.png", "weak_remote_version"],
    ]);

    // Explicit user override resolves conflict by force-overwriting remote.
    const overrideStatus = await uploader.resolveConflictByUpload(
      bothFile.path,
    );
    expect(overrideStatus).toBe("uploaded");
    expect(putUrls).toEqual([
      "https://dav.example.com/root/ff.png",
      "https://dav.example.com/root/both.png",
    ]);
    expect(uploader.getConflicts().map((c) => c.path)).toEqual([
      "_ignore/assets/weak.png",
    ]);
  });
});

describe("Protection & persistent LRU integration", () => {
  it("keeps non-empty local-only files untouched and skips pending uploads newly queued WHILE remote listing is running", async () => {
    const env = createMockEnv({
      "_ignore/assets/stale-placeholder.png": new Uint8Array(0),
      "_ignore/assets/remote-deleted-cache.png": makeBytes(100, 1),
    });
    const pendingSet = new Set<string>();
    const localOnlyPaths: string[] = [];
    let completedLocalOnlyPaths: string[] | null = null;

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
        onLocalOnlyFile: (p) => localOnlyPaths.push(p),
        onCompleteLocalOnlyFiles: (files) => {
          completedLocalOnlyPaths = files.map((f) => f.path);
        },
      },
    );

    expect(summary.removedPlaceholders).toBe(1);
    expect(summary.localOnlyFiles).toBe(1);
    expect(localOnlyPaths).toEqual(["_ignore/assets/remote-deleted-cache.png"]);
    expect(completedLocalOnlyPaths).toEqual([
      "_ignore/assets/remote-deleted-cache.png",
    ]);
    expect(env.storage.has("_ignore/assets/stale-placeholder.png")).toBe(false);
    expect(
      env.storage.get("_ignore/assets/remote-deleted-cache.png")?.byteLength,
    ).toBe(100);
    expect(env.storage.get("_ignore/assets/just-pasted.png")?.byteLength).toBe(
      500,
    );
  });

  it("protects pending upload files from dehydrate and excludes them from LRU cache cap accounting", async () => {
    const env = createMockEnv({
      "_ignore/assets/pending-upload.png": makeBytes(900, 1),
      "_ignore/assets/cached-old.png": makeBytes(400, 2),
      "_ignore/assets/cached-new.png": makeBytes(400, 3),
    });
    const pending = new Set(["_ignore/assets/pending-upload.png"]);

    // 1. Dehydrate skips pending upload.
    const dSummary = await dehydrateFiles(
      env.vault,
      env.vault.getFiles(),
      [webDavRule],
      DEFAULT_SETTINGS.extensions,
      { isProtected: (p) => pending.has(p) },
    );
    expect(dSummary.dehydratedFiles).toBe(2);
    expect(
      env.storage.get("_ignore/assets/pending-upload.png")?.byteLength,
    ).toBe(900);

    // 2. Restore cached files and test LRU cap = 800 bytes:
    // pending-upload (900 B) is excluded from usage accounting, so cached-old (400) + cached-new (400) = 800 <= 800 -> zero evictions!
    const cachedOld = env.setFile(
      "_ignore/assets/cached-old.png",
      makeBytes(400, 2),
    );
    const cachedNew = env.setFile(
      "_ignore/assets/cached-new.png",
      makeBytes(400, 3),
    );
    const managedMap = new Map<string, LruManagedEntry>([
      [
        cachedOld.path,
        {
          accessedAt: 100,
          size: cachedOld.stat.size,
          mtime: cachedOld.stat.mtime,
          remoteUrl: "https://dav.example.com/root/cached-old.png",
          remoteVersion: "etag:old",
        },
      ],
      [
        cachedNew.path,
        {
          accessedAt: 200,
          size: cachedNew.stat.size,
          mtime: cachedNew.stat.mtime,
          remoteUrl: "https://dav.example.com/root/cached-new.png",
          remoteVersion: "etag:new",
        },
      ],
    ]);

    const noEvict = await enforceLocalCacheLimit(
      env.vault,
      [webDavRule],
      DEFAULT_SETTINGS.extensions,
      800,
      managedMap,
      (p) => pending.has(p),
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
      managedMap,
      (p) => pending.has(p),
      undefined,
      { isExcludedFromUsage: (p) => pending.has(p) },
    );
    expect(evictOne.dehydratedFiles).toBe(1);
    expect(env.storage.get("_ignore/assets/cached-old.png")?.byteLength).toBe(
      0,
    );
    expect(env.storage.get("_ignore/assets/cached-new.png")?.byteLength).toBe(
      400,
    );
    expect(
      env.storage.get("_ignore/assets/pending-upload.png")?.byteLength,
    ).toBe(900);
  });

  it("persists true LRU access timestamps across PlaceholderHydrator restarts", async () => {
    const env = createMockEnv({
      "_ignore/assets/old-mtime-frequent.png": makeBytes(600 * 1024, 1),
      "_ignore/assets/new-mtime-rare.png": makeBytes(600 * 1024, 2),
    });
    // old-mtime-frequent has MUCH older mtime than new-mtime-rare.
    const oldFreq = env.tfiles.get("_ignore/assets/old-mtime-frequent.png")!;
    const newRare = env.tfiles.get("_ignore/assets/new-mtime-rare.png")!;
    oldFreq.stat.mtime = 100;
    newRare.stat.mtime = 999_999;

    const lruTable = createMemoryTable<LruManagedEntry>();
    const rules: FolderRule[] = [webDavRule];

    // Session 1: both files are managed; user opens old-mtime-frequent more recently, then Obsidian closes.
    const lruStore1 = new LruAccessStore(lruTable, { debounceMs: 5000 });
    await lruStore1.load();
    const hydrator1 = new PlaceholderHydrator(
      env.app,
      { ...UPLOAD_ENABLED_SETTINGS, rules, maxLocalCacheMB: 1 },
      undefined,
      undefined,
      { lruStore: lruStore1 },
    );
    hydrator1.markFileManaged(
      oldFreq.path,
      {
        size: oldFreq.stat.size,
        mtime: oldFreq.stat.mtime,
        remoteUrl: "https://dav.example.com/root/old-mtime-frequent.png",
      },
      100,
    );
    hydrator1.markFileManaged(
      newRare.path,
      {
        size: newRare.stat.size,
        mtime: newRare.stat.mtime,
        remoteUrl: "https://dav.example.com/root/new-mtime-rare.png",
      },
      200,
    );
    hydrator1.onFileOpened(oldFreq);
    await hydrator1.destroy(); // flushes dirty LRU keys to IndexedDB table

    // Session 2 (after restart): new PlaceholderHydrator loads persisted LRU timestamps.
    const lruStore2 = new LruAccessStore(lruTable, { debounceMs: 0 });
    await lruStore2.load();
    const hydrator2 = new PlaceholderHydrator(
      env.app,
      { ...UPLOAD_ENABLED_SETTINGS, rules, maxLocalCacheMB: 1 },
      undefined,
      undefined,
      { lruStore: lruStore2 },
    );

    const res = await hydrator2.enforceCacheLimit();
    expect(res.dehydratedFiles).toBe(1);
    // True LRU: evicted new-mtime-rare (older access), KEPT old-mtime-frequent (accessed in previous session)!
    expect(
      env.storage.get("_ignore/assets/old-mtime-frequent.png")?.byteLength,
    ).toBe(600 * 1024);
    expect(
      env.storage.get("_ignore/assets/new-mtime-rare.png")?.byteLength,
    ).toBe(0);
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
      if (req.method === "PROPFIND") {
        const existing = remoteObjects.get(req.url);
        if (existing) {
          return {
            status: 207,
            headers: {},
            text: `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>${new URL(req.url).pathname}</D:href><D:propstat><D:prop><D:resourcetype/><D:getcontentlength>${existing.byteLength}</D:getcontentlength></D:prop></D:propstat></D:response></D:multistatus>`,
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
      { ...UPLOAD_ENABLED_SETTINGS, rules: [webDavRule] },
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

  it("re-uploads newer version modified mid-flight with settleDelayMs: 0", async () => {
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
      if (req.method === "PROPFIND") {
        return {
          status: 404,
          headers: {},
          text: "",
          json: null,
          arrayBuffer: new ArrayBuffer(0),
        };
      }
      if (req.method === "PUT") {
        const len = (req.body as ArrayBuffer).byteLength;
        if (putSizes.length === 0) {
          markFirstEntered();
          await firstGate;
        }
        putSizes.push(len);
        return {
          status: 201,
          headers: { ETag: `"v${putSizes.length}"` },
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
      { ...UPLOAD_ENABLED_SETTINGS, rules: [webDavRule] },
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
      if (req.method === "PROPFIND") {
        return {
          status: 404,
          headers: {},
          text: "",
          json: null,
          arrayBuffer: new ArrayBuffer(0),
        };
      }
      if (req.method === "PUT") {
        markEntered();
        await gate;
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
      { ...UPLOAD_ENABLED_SETTINGS, rules: [webDavRule] },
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

  it("computes conservative batch directory list thresholds and coalesces WebDAV batch uploads into a single PROPFIND Depth: 1", async () => {
    expect(computeBatchListThreshold(0)).toBe(3);
    expect(computeBatchListThreshold(70)).toBe(3);
    expect(computeBatchListThreshold(500)).toBe(6);
    expect(computeBatchListThreshold(2000)).toBe(20);
    expect(computeBatchListThreshold(5000)).toBe(50);

    const env = createMockEnv({
      "_ignore/assets/pics/a.png": makeBytes(100, 1),
      "_ignore/assets/pics/b.png": makeBytes(110, 2),
      "_ignore/assets/pics/c.png": makeBytes(120, 3),
      "_ignore/assets/pics/d.png": makeBytes(130, 4),
      "_ignore/assets/pics/dup.png": makeBytes(140, 5),
    });
    const kv = createMemoryTable<PendingUploadRecord>();
    const queueStore = new UploadQueueStore(kv);

    const propfindCalls: Array<{ depth?: string; url: string }> = [];
    const putUrls: string[] = [];
    const fixedNow = new Date(2026, 11, 22, 22, 45, 0, 100).getTime();
    const ts0 = formatCollisionTimestamp(fixedNow);

    const requestFn = async (
      req: RequestUrlParam,
    ): Promise<RequestUrlResponse> => {
      if (req.method === "PROPFIND") {
        propfindCalls.push({ depth: req.headers?.Depth, url: req.url });
        await new Promise((r) => setTimeout(r, 15));
        return {
          status: 207,
          headers: {},
          text: `<?xml version="1.0" encoding="utf-8"?>
            <D:multistatus xmlns:D="DAV:">
              <D:response><D:href>/root/pics/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
              <D:response><D:href>/root/pics/dup.png</D:href><D:propstat><D:prop><D:resourcetype/><D:getcontentlength>999</D:getcontentlength></D:prop></D:propstat></D:response>
            </D:multistatus>`,
          json: null,
          arrayBuffer: new ArrayBuffer(0),
        };
      }
      if (req.method === "PUT") {
        putUrls.push(req.url);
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
      {
        ...UPLOAD_ENABLED_SETTINGS,
        rules: [webDavRule],
        maxConcurrentFiles: 4,
      },
      queueStore,
      {
        requestFn,
        settleDelayMs: 20,
        retryDelayBaseMs: 0,
        now: () => fixedNow,
      },
    );

    for (const name of ["a.png", "b.png", "c.png", "d.png", "dup.png"]) {
      uploader.onFileCreated(env.tfiles.get(`_ignore/assets/pics/${name}`)!);
    }

    await waitUntil(
      () => queueStore.size() === 0 && uploader.getStats().active === 0,
    );

    // Exactly ONE PROPFIND Depth: 1 for all 5 files, ZERO Depth: 0 probes!
    expect(propfindCalls).toEqual([
      { depth: "1", url: "https://dav.example.com/root/pics/" },
    ]);
    expect(putUrls.sort()).toEqual([
      "https://dav.example.com/root/pics/a.png",
      "https://dav.example.com/root/pics/b.png",
      "https://dav.example.com/root/pics/c.png",
      "https://dav.example.com/root/pics/d.png",
      `https://dav.example.com/root/pics/dup_${ts0}.png`,
    ]);
    expect(env.storage.get("_ignore/assets/pics/dup.png")?.byteLength).toBe(0);

    // Even if an unrelated blocked record remains in queueStore, a subsequent single-file upload
    // must NOT reuse the previous batch's snapshot once active uploads & settle timers are idle.
    queueStore.upsert({
      path: "_ignore/assets/other/oversized.mp4",
      ruleId: webDavRule.id,
      createdAt: 1,
      size: 999_999_999,
      mtime: 1,
      inFlight: false,
      attempts: 1,
      lastError: "too large",
      blocked: true,
    });
    propfindCalls.length = 0;
    env.setFile("_ignore/assets/pics/b1.png", makeBytes(10, 1));
    env.setFile("_ignore/assets/pics/b2.png", makeBytes(10, 2));
    env.setFile("_ignore/assets/pics/b3.png", makeBytes(10, 3));
    for (const n of ["b1.png", "b2.png", "b3.png"]) {
      uploader.onFileCreated(env.tfiles.get(`_ignore/assets/pics/${n}`)!);
    }
    await waitUntil(
      () => queueStore.size() === 1 && uploader.getStats().active === 0,
    );
    expect(propfindCalls).toEqual([
      { depth: "1", url: "https://dav.example.com/root/pics/" },
    ]);

    // Now drop 1 single file -> must issue a fresh Depth: 0 probe instead of reusing the batch snapshot!
    propfindCalls.length = 0;
    env.setFile("_ignore/assets/pics/solo-after.png", makeBytes(20, 7));
    uploader.onFileCreated(
      env.tfiles.get("_ignore/assets/pics/solo-after.png")!,
    );
    await waitUntil(
      () => queueStore.size() === 1 && uploader.getStats().active === 0,
    );
    expect(propfindCalls).toEqual([
      { depth: "0", url: "https://dav.example.com/root/pics/solo-after.png" },
    ]);
  });

  it("coalesces S3 batch uploads via shallow ListObjectsV2(delimiter=/) and falls back cleanly when maxPages budget is exceeded", async () => {
    const s3Rule: S3Rule = {
      id: "s3-batch",
      provider: "s3",
      localFolder: "_ignore/s3",
      enabled: true,
      endpoint: "http://127.0.0.1:9000",
      region: "us-east-1",
      bucket: "bucket",
      prefix: "vault",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKeySecretId: "s3-secret",
      pathStyle: true,
      customHeaders: {},
    };
    const secrets = createMapSecretResolver({
      "s3-secret": "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    });

    // Case A: Fits within maxPages budget -> 1 shallow directory list for 4 files
    const envA = createMockEnv({
      "_ignore/s3/pics/1.jpg": makeBytes(50, 1),
      "_ignore/s3/pics/2.jpg": makeBytes(60, 2),
      "_ignore/s3/pics/3.jpg": makeBytes(70, 3),
      "_ignore/s3/pics/4.jpg": makeBytes(80, 4),
    });
    const queueA = new UploadQueueStore(
      createMemoryTable<PendingUploadRecord>(),
    );
    const dirListCallsA: string[] = [];
    const singleProbeCallsA: string[] = [];
    const putCountA: string[] = [];

    const uploaderA = new AttachmentUploader(
      envA.app,
      { ...UPLOAD_ENABLED_SETTINGS, rules: [s3Rule], maxConcurrentFiles: 4 },
      queueA,
      {
        secrets,
        settleDelayMs: 20,
        retryDelayBaseMs: 0,
        requestFn: async (req): Promise<RequestUrlResponse> => {
          if (req.method === "GET") {
            const u = new URL(req.url);
            if (u.searchParams.get("delimiter") === "/") {
              dirListCallsA.push(u.searchParams.get("prefix") ?? "");
              await new Promise((r) => setTimeout(r, 15));
            } else {
              singleProbeCallsA.push(u.searchParams.get("prefix") ?? "");
            }
            return {
              status: 200,
              headers: {},
              text: "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>",
              json: null,
              arrayBuffer: new ArrayBuffer(0),
            };
          }
          if (req.method === "PUT") {
            putCountA.push(req.url);
            return {
              status: 200,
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
        },
      },
    );

    for (const n of ["1.jpg", "2.jpg", "3.jpg", "4.jpg"]) {
      uploaderA.onFileCreated(envA.tfiles.get(`_ignore/s3/pics/${n}`)!);
    }
    await waitUntil(
      () => queueA.size() === 0 && uploaderA.getStats().active === 0,
    );
    expect(dirListCallsA).toEqual(["vault/pics/"]);
    expect(singleProbeCallsA).toEqual([]);
    expect(putCountA).toHaveLength(4);

    // Case B: Truncated beyond maxPages budget -> aborts after 1 dir list, negative-caches for batch, falls back to per-file probes!
    const envB = createMockEnv({
      "_ignore/s3/huge/1.jpg": makeBytes(50, 1),
      "_ignore/s3/huge/2.jpg": makeBytes(60, 2),
      "_ignore/s3/huge/3.jpg": makeBytes(70, 3),
    });
    const queueB = new UploadQueueStore(
      createMemoryTable<PendingUploadRecord>(),
    );
    let dirListCallsB = 0;
    const singleProbeCallsB: string[] = [];
    let putCountB = 0;

    const uploaderB = new AttachmentUploader(
      envB.app,
      { ...UPLOAD_ENABLED_SETTINGS, rules: [s3Rule], maxConcurrentFiles: 3 },
      queueB,
      {
        secrets,
        settleDelayMs: 20,
        retryDelayBaseMs: 0,
        requestFn: async (req): Promise<RequestUrlResponse> => {
          if (req.method === "GET") {
            const u = new URL(req.url);
            if (u.searchParams.get("delimiter") === "/") {
              dirListCallsB++;
              return {
                status: 200,
                headers: {},
                text: "<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>t2</NextContinuationToken></ListBucketResult>",
                json: null,
                arrayBuffer: new ArrayBuffer(0),
              };
            }
            singleProbeCallsB.push(u.searchParams.get("prefix") ?? "");
            return {
              status: 200,
              headers: {},
              text: "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>",
              json: null,
              arrayBuffer: new ArrayBuffer(0),
            };
          }
          if (req.method === "PUT") {
            putCountB++;
            return {
              status: 200,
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
        },
      },
    );

    for (const n of ["1.jpg", "2.jpg", "3.jpg"]) {
      uploaderB.onFileCreated(envB.tfiles.get(`_ignore/s3/huge/${n}`)!);
    }
    await waitUntil(
      () => queueB.size() === 0 && uploaderB.getStats().active === 0,
    );
    // Only 1 aborted dir list (maxPages = floor(3/3) = 1), NOT 3 repeated dir lists!
    expect(dirListCallsB).toBe(1);
    expect(singleProbeCallsB.sort()).toEqual([
      "vault/huge/1.jpg",
      "vault/huge/2.jpg",
      "vault/huge/3.jpg",
    ]);
    expect(putCountB).toBe(3);
  });

  it("marks uploaded and crash-recovered files as managed so cache eviction can reclaim them, while skipping mid-flight modified versions until re-upload completes", async () => {
    const size600K = 600 * 1024;
    const env = createMockEnv({
      "_ignore/assets/uploaded-1.png": makeBytes(size600K, 1),
      "_ignore/assets/uploaded-2.png": makeBytes(size600K, 2),
      "_ignore/assets/crash-recovered.png": makeBytes(size600K, 3),
      "_ignore/assets/offline-local.png": makeBytes(size600K, 4),
    });

    const lruTable = createMemoryTable<LruManagedEntry>();
    const lruStore = new LruAccessStore(lruTable, { debounceMs: 0 });
    const hydrator = new PlaceholderHydrator(
      env.app,
      { ...UPLOAD_ENABLED_SETTINGS, rules: [webDavRule], maxLocalCacheMB: 1 },
      undefined,
      undefined,
      { lruStore },
    );

    const queueStore = new UploadQueueStore(
      createMemoryTable<PendingUploadRecord>(),
    );
    const crashFile = env.tfiles.get("_ignore/assets/crash-recovered.png")!;
    queueStore.upsert({
      path: crashFile.path,
      ruleId: webDavRule.id,
      createdAt: 100,
      size: crashFile.stat.size,
      mtime: crashFile.stat.mtime,
      inFlight: true,
      attempts: 0,
      lastError: null,
    });

    const uploadedEvents: string[] = [];
    let holdSecondPut = true;
    let markSecondPutStarted!: () => void;
    const secondPutStarted = new Promise<void>((r) => {
      markSecondPutStarted = r;
    });
    let releaseSecondPut!: () => void;
    const secondPutGate = new Promise<void>((r) => {
      releaseSecondPut = r;
    });

    const uploader = new AttachmentUploader(
      env.app,
      { ...UPLOAD_ENABLED_SETTINGS, rules: [webDavRule] },
      queueStore,
      {
        settleDelayMs: 0,
        retryDelayBaseMs: 0,
        onFileUploaded: (info) => {
          uploadedEvents.push(`${info.path}:${info.size}`);
          hydrator.markFileManaged(info.path, {
            size: info.size,
            mtime: info.mtime,
            remoteUrl: info.remoteUrl,
          });
        },
        requestFn: async (req): Promise<RequestUrlResponse> => {
          if (req.method === "PROPFIND") {
            if (req.url.endsWith("/crash-recovered.png")) {
              return {
                status: 207,
                headers: {},
                text: `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>/root/crash-recovered.png</D:href><D:propstat><D:prop><D:resourcetype/><D:getcontentlength>${size600K}</D:getcontentlength></D:prop></D:propstat></D:response></D:multistatus>`,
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
            if (req.url.endsWith("/uploaded-2.png") && holdSecondPut) {
              holdSecondPut = false;
              markSecondPutStarted();
              await secondPutGate;
            }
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
        },
      },
    );

    // 1. Crash recovery marks crash-recovered.png as managed.
    await uploader.retryAllPending();
    expect(hydrator.getManagedEntries().has(crashFile.path)).toBe(true);

    // 2. Normal upload marks uploaded-1.png as managed.
    uploader.onFileCreated(env.tfiles.get("_ignore/assets/uploaded-1.png")!);
    await waitUntil(
      () => !uploader.isPathPending("_ignore/assets/uploaded-1.png"),
    );
    expect(
      hydrator.getManagedEntries().has("_ignore/assets/uploaded-1.png"),
    ).toBe(true);

    // 3. Mid-flight modified file must NOT be marked managed on the stale first PUT,
    //    and MUST be marked managed only after the second PUT of the newer version succeeds.
    uploader.onFileCreated(env.tfiles.get("_ignore/assets/uploaded-2.png")!);
    await secondPutStarted;
    const newSize = size600K + 50;
    env.setFile("_ignore/assets/uploaded-2.png", makeBytes(newSize, 9));
    uploader.onFileModified(env.tfiles.get("_ignore/assets/uploaded-2.png")!);
    releaseSecondPut();
    await waitUntil(
      () => !uploader.isPathPending("_ignore/assets/uploaded-2.png"),
    );

    expect(uploadedEvents).toEqual([
      `_ignore/assets/crash-recovered.png:${size600K}`,
      `_ignore/assets/uploaded-1.png:${size600K}`,
      `_ignore/assets/uploaded-2.png:${newSize}`,
    ]);
    expect(
      hydrator.getManagedEntries().get("_ignore/assets/uploaded-2.png")?.size,
    ).toBe(newSize);

    // 4. Cache cap (1 MiB) can now evict older uploaded/crash-recovered files down to <= 1 MiB,
    //    while offline-local.png stays untouched!
    const trim = await hydrator.enforceCacheLimit();
    expect(trim.dehydratedFiles).toBe(2);
    expect(
      env.storage.get("_ignore/assets/offline-local.png")?.byteLength,
    ).toBe(size600K);
    expect(env.storage.get("_ignore/assets/uploaded-2.png")?.byteLength).toBe(
      newSize,
    );

    await hydrator.destroy();
  });

  it("avoids overwriting occupied collision-rename targets and rolls back queue cleanly when local rename fails", async () => {
    const fixedNow = new Date(2026, 11, 22, 18, 0, 0, 100).getTime();
    const ts0 = formatCollisionTimestamp(fixedNow);
    const ts1 = formatCollisionTimestamp(fixedNow + 1);
    const occupiedPath = `_ignore/assets/pic_${ts0}.png`;
    const bumpedPath = `_ignore/assets/pic_${ts1}.png`;

    const env = createMockEnv({
      "_ignore/assets/pic.png": makeBytes(200, 1),
      [occupiedPath]: makeBytes(300, 2),
    });
    const queueStore = new UploadQueueStore(
      createMemoryTable<PendingUploadRecord>(),
    );
    // Pre-existing queued record at occupiedPath must never be overwritten!
    queueStore.upsert({
      path: occupiedPath,
      ruleId: webDavRule.id,
      createdAt: 50,
      size: 300,
      mtime: env.tfiles.get(occupiedPath)!.stat.mtime,
      inFlight: false,
      attempts: 0,
      lastError: null,
      blocked: true,
    });

    const remoteStat207: RequestUrlResponse = {
      status: 207,
      headers: {},
      text: `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>/root/pic.png</D:href><D:propstat><D:prop><D:resourcetype/><D:getcontentlength>999</D:getcontentlength></D:prop></D:propstat></D:response></D:multistatus>`,
      json: null,
      arrayBuffer: new ArrayBuffer(0),
    };

    // 1. When renameFile fails, queue rolls back cleanly to oldPath while occupiedPath record stays intact.
    let failRename = true;
    const origRenameFile = env.app.fileManager.renameFile.bind(
      env.app.fileManager,
    );
    env.app.fileManager.renameFile = async (file, newPath) => {
      if (failRename) {
        throw new Error("EACCES rename failed");
      }
      await origRenameFile(file, newPath);
    };

    const putUrls: string[] = [];
    const uploader = new AttachmentUploader(
      env.app,
      {
        ...UPLOAD_ENABLED_SETTINGS,
        rules: [webDavRule],
        showErrorNotices: false,
      },
      queueStore,
      {
        settleDelayMs: 0,
        retryDelayBaseMs: 0,
        now: () => fixedNow,
        requestFn: async (req): Promise<RequestUrlResponse> => {
          if (req.method === "PROPFIND") return remoteStat207;
          if (req.method === "PUT") {
            putUrls.push(req.url);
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
        },
      },
    );

    uploader.onFileCreated(env.tfiles.get("_ignore/assets/pic.png")!);
    await waitUntil(
      () =>
        uploader.getStats().active === 0 && uploader.getStats().failed === 1,
    );

    // Rolled back cleanly to original path; occupied target's blocked record untouched.
    expect(queueStore.has("_ignore/assets/pic.png")).toBe(true);
    expect(queueStore.has(bumpedPath)).toBe(false);
    expect(queueStore.get(occupiedPath)?.blocked).toBe(true);

    // 2. Retry once rename succeeds -> picks bumpedPath (ts+1), leaves occupiedPath untouched, uploads bumpedPath.
    failRename = false;
    await uploader.retryAllPending({ includeBlocked: false });
    expect(putUrls).toEqual([`https://dav.example.com/root/pic_${ts1}.png`]);
    expect(queueStore.has("_ignore/assets/pic.png")).toBe(false);
    expect(queueStore.get(occupiedPath)?.blocked).toBe(true);
    expect(env.storage.get(occupiedPath)?.byteLength).toBe(300);
    expect(env.storage.get(bumpedPath)?.byteLength).toBe(200);
    expect(env.storage.get("_ignore/assets/pic.png")?.byteLength).toBe(0);
  });

  it("pauses queued uploads without dropping protection when allowUpload is disabled, and resumes when re-enabled", async () => {
    const payload = makeBytes(300, 11);
    const env = createMockEnv({
      "_ignore/assets/queued.png": payload,
      "_ignore/assets/new-while-paused.png": payload,
    });
    const queueStore = new UploadQueueStore(
      createMemoryTable<PendingUploadRecord>(),
    );

    const calls: Array<{ method: string; url: string }> = [];
    const requestFn = async (
      req: RequestUrlParam,
    ): Promise<RequestUrlResponse> => {
      calls.push({ method: req.method ?? "GET", url: req.url });
      if (req.method === "PROPFIND") {
        return {
          status: 404,
          headers: {},
          text: "",
          json: null,
          arrayBuffer: new ArrayBuffer(0),
        };
      }
      if (req.method === "PUT") {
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
      { ...UPLOAD_ENABLED_SETTINGS, rules: [webDavRule] },
      queueStore,
      { requestFn, settleDelayMs: 40, retryDelayBaseMs: 0 },
    );

    // 1. Enqueue while allowUpload is true (enters settle timer), then immediately disable allowUpload.
    uploader.onFileCreated(env.tfiles.get("_ignore/assets/queued.png")!);
    expect(uploader.isPathPending("_ignore/assets/queued.png")).toBe(true);

    uploader.updateSettings({
      ...DEFAULT_SETTINGS,
      allowUpload: false,
      rules: [webDavRule],
    });

    // Wait past settleDelayMs — settle timer was cancelled, so zero network calls occur.
    await new Promise((r) => setTimeout(r, 80));
    expect(calls).toHaveLength(0);
    expect(uploader.isPathPending("_ignore/assets/queued.png")).toBe(true);
    expect(uploader.getStats()).toMatchObject({
      pending: 1,
      active: 0,
      failed: 0,
      blocked: 0,
    });

    // 2. While paused: new file creation, manual retry, local-only scan, modify, and in-folder rename do NOT upload,
    //    and queued record stays protected across modify & rename.
    uploader.onFileCreated(
      env.tfiles.get("_ignore/assets/new-while-paused.png")!,
    );
    expect(uploader.isPathPending("_ignore/assets/new-while-paused.png")).toBe(
      false,
    );

    const retryRes = await uploader.retryAllPending({ includeBlocked: true });
    expect(retryRes).toEqual({ attempted: 0, uploaded: 0, failed: 0 });

    const scanRes = await uploader.scanAndEnqueueLocalOnlyFiles();
    expect(scanRes).toEqual({
      enqueued: 0,
      uploaded: 0,
      failed: 0,
      refreshed: 0,
      conflicts: 0,
      skippedRemoteExisting: 0,
      skippedPending: 0,
      errors: [],
    });

    // Modify paused file -> updates snapshot, stays paused without uploading.
    env.setFile("_ignore/assets/queued.png", makeBytes(350, 12));
    uploader.onFileModified(env.tfiles.get("_ignore/assets/queued.png")!);

    // Rename paused file within same folder -> migrates paused record, stays protected!
    const queuedFile = env.tfiles.get("_ignore/assets/queued.png")!;
    await env.vault.rename(queuedFile, "_ignore/assets/renamed-paused.png");
    uploader.onFileRenamed(queuedFile, "_ignore/assets/queued.png");
    expect(uploader.isPathPending("_ignore/assets/queued.png")).toBe(false);
    expect(uploader.isPathPending("_ignore/assets/renamed-paused.png")).toBe(
      true,
    );

    await new Promise((r) => setTimeout(r, 80));
    expect(calls).toHaveLength(0);

    // Paused record still protects local file from dehydration.
    const dehydrateRes = await dehydrateFiles(
      env.vault,
      env.vault.getFiles(),
      [webDavRule],
      DEFAULT_SETTINGS.extensions,
      { isProtected: (p) => uploader.isPathPending(p) },
    );
    expect(dehydrateRes.dehydratedFiles).toBe(1); // only new-while-paused.png dehydrated
    expect(
      env.storage.get("_ignore/assets/renamed-paused.png")?.byteLength,
    ).toBe(350);

    // 3. Re-enabling allowUpload resumes the paused queued file automatically!
    uploader.updateSettings({
      ...UPLOAD_ENABLED_SETTINGS,
      rules: [webDavRule],
    });
    await waitUntil(
      () => !uploader.isPathPending("_ignore/assets/renamed-paused.png"),
    );

    expect(calls).toEqual([
      {
        method: "PROPFIND",
        url: "https://dav.example.com/root/renamed-paused.png",
      },
      {
        method: "PUT",
        url: "https://dav.example.com/root/renamed-paused.png",
      },
    ]);
    expect(uploader.getStats()).toMatchObject({
      pending: 0,
      active: 0,
    });
  });

  it("stops before collision rename or PUT when allowUpload is turned off during remote existence check", async () => {
    const env = createMockEnv({
      "_ignore/assets/collide.png": makeBytes(200, 3),
    });
    const queueStore = new UploadQueueStore(
      createMemoryTable<PendingUploadRecord>(),
    );

    let releaseStat!: () => void;
    const statStarted = new Promise<void>((resolve) => {
      releaseStat = resolve;
    });
    let resolveStat!: () => void;
    const statGate = new Promise<void>((resolve) => {
      resolveStat = resolve;
    });

    const putUrls: string[] = [];
    const uploader = new AttachmentUploader(
      env.app,
      { ...UPLOAD_ENABLED_SETTINGS, rules: [webDavRule] },
      queueStore,
      {
        settleDelayMs: 0,
        retryDelayBaseMs: 0,
        requestFn: async (req): Promise<RequestUrlResponse> => {
          if (req.method === "PROPFIND") {
            releaseStat();
            await statGate;
            return {
              status: 207,
              headers: {},
              text: `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>/root/collide.png</D:href><D:propstat><D:prop><D:resourcetype/><D:getcontentlength>999</D:getcontentlength></D:prop></D:propstat></D:response></D:multistatus>`,
              json: null,
              arrayBuffer: new ArrayBuffer(0),
            };
          }
          if (req.method === "PUT") {
            putUrls.push(req.url);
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
        },
      },
    );

    uploader.onFileCreated(env.tfiles.get("_ignore/assets/collide.png")!);
    await statStarted;

    // Disable allowUpload while PROPFIND is in flight.
    uploader.updateSettings({
      ...DEFAULT_SETTINGS,
      allowUpload: false,
      rules: [webDavRule],
    });
    resolveStat();

    await waitUntil(() => uploader.getStats().active === 0);

    // Must not have renamed or dispatched PUT, and queue record remains preserved & paused.
    expect(putUrls).toEqual([]);
    expect(env.renamedViaFileManager).toEqual([]);
    expect(env.storage.get("_ignore/assets/collide.png")?.byteLength).toBe(200);
    expect(uploader.isPathPending("_ignore/assets/collide.png")).toBe(true);
    expect(uploader.getStats()).toMatchObject({
      pending: 1,
      failed: 0,
    });
  });

  it("uploads non-empty files renamed within the same rule folder and re-uploads in-place edits only when a baseline exists", async () => {
    const env = createMockEnv({
      "_ignore/assets/orig.png": makeBytes(150, 1),
      "_ignore/assets/edit-me.png": makeBytes(180, 2),
      "_ignore/assets/unmanaged.png": makeBytes(180, 3),
    });
    const queueStore = new UploadQueueStore(
      createMemoryTable<PendingUploadRecord>(),
    );

    const putUrls: string[] = [];
    const requestFn = async (
      req: RequestUrlParam,
    ): Promise<RequestUrlResponse> => {
      if (req.method === "PROPFIND") {
        return {
          status: 404,
          headers: {},
          text: "",
          json: null,
          arrayBuffer: new ArrayBuffer(0),
        };
      }
      if (req.method === "PUT") {
        putUrls.push(req.url);
        return {
          status: 201,
          headers: { ETag: '"etag-1"' },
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
      {
        ...UPLOAD_ENABLED_SETTINGS,
        rules: [webDavRule],
      },
      queueStore,
      {
        requestFn,
        settleDelayMs: 0,
        retryDelayBaseMs: 0,
        getBaseline: (path) =>
          path === "_ignore/assets/edit-me.png"
            ? {
                accessedAt: 1,
                size: 180,
                mtime: 1,
                remoteUrl: "https://dav.example.com/root/edit-me.png",
                remoteVersion: "etag:v0",
              }
            : undefined,
      },
    );

    // 1. Renaming a non-empty file within the same rule folder uploads under the new name.
    const origFile = env.tfiles.get("_ignore/assets/orig.png")!;
    await env.vault.rename(origFile, "_ignore/assets/renamed-inside.png");
    uploader.onFileRenamed(origFile, "_ignore/assets/orig.png");
    await waitUntil(
      () => !uploader.isPathPending("_ignore/assets/renamed-inside.png"),
    );
    expect(putUrls).toEqual([
      "https://dav.example.com/root/renamed-inside.png",
    ]);

    // 2. Unmanaged file without baseline does NOT auto-upload on modify.
    env.setFile("_ignore/assets/unmanaged.png", makeBytes(220, 4));
    uploader.onFileModified(env.tfiles.get("_ignore/assets/unmanaged.png")!);
    expect(uploader.isPathPending("_ignore/assets/unmanaged.png")).toBe(false);
    expect(putUrls).toHaveLength(1);

    // 3. Managed file with baseline IS enqueued on modify (and fast-forwards when remote matches or absent).
    env.setFile("_ignore/assets/edit-me.png", makeBytes(260, 5));
    uploader.onFileModified(env.tfiles.get("_ignore/assets/edit-me.png")!);
    await waitUntil(
      () => !uploader.isPathPending("_ignore/assets/edit-me.png"),
    );
    expect(putUrls).toEqual([
      "https://dav.example.com/root/renamed-inside.png",
      "https://dav.example.com/root/edit-me.png",
    ]);
  });
});

describe("Stale remote copy tracking on file move", () => {
  const davRuleA: WebDavRule = {
    id: "dav-a",
    provider: "webdav",
    localFolder: "_ignore/a",
    remoteBaseUrl: "https://dav.example.com/a",
    enabled: true,
    useBasicAuth: false,
    customHeaders: {},
  };
  const davRuleB: WebDavRule = {
    id: "dav-b",
    provider: "webdav",
    localFolder: "_ignore/b",
    remoteBaseUrl: "https://dav.example.com/b",
    enabled: true,
    useBasicAuth: false,
    customHeaders: {},
  };

  function makeBaselines(entries: Record<string, string>) {
    const map = new Map<string, LruManagedEntry>();
    for (const [path, remoteUrl] of Object.entries(entries)) {
      map.set(path, {
        accessedAt: 1,
        size: 100,
        mtime: 1000,
        remoteUrl,
        remoteVersion: "etag:v1",
      });
    }
    return map;
  }

  it("tracks stale remote copy for same-rule, cross-rule, and out-of-rule moves without creating a placeholder", async () => {
    const env = createMockEnv({
      "_ignore/a/same.png": makeBytes(100, 1),
      "_ignore/a/cross.png": makeBytes(100, 2),
      "_ignore/a/out.png": makeBytes(100, 3),
    });
    const queueStore = new UploadQueueStore(
      createMemoryTable<PendingUploadRecord>(),
    );
    const baselines = makeBaselines({
      "_ignore/a/same.png": "https://dav.example.com/a/same.png",
      "_ignore/a/cross.png": "https://dav.example.com/a/cross.png",
      "_ignore/a/out.png": "https://dav.example.com/a/out.png",
    });
    const detected: string[] = [];

    const uploader = new AttachmentUploader(
      env.app,
      {
        ...UPLOAD_ENABLED_SETTINGS,
        rules: [davRuleA, davRuleB],
      },
      queueStore,
      {
        requestFn: async () => ({
          status: 204,
          headers: {},
          text: "",
          arrayBuffer: new ArrayBuffer(0),
          json: null,
        }),
        settleDelayMs: 60_000,
        getBaseline: (p) => baselines.get(p),
        onStaleRemoteCopyDetected: (e) => detected.push(e.oldPath),
      },
    );

    const sameFile = env.tfiles.get("_ignore/a/same.png")!;
    await env.vault.rename(sameFile, "_ignore/a/same-moved.png");
    uploader.onFileRenamed(sameFile, "_ignore/a/same.png");

    const crossFile = env.tfiles.get("_ignore/a/cross.png")!;
    await env.vault.rename(crossFile, "_ignore/b/cross.png");
    uploader.onFileRenamed(crossFile, "_ignore/a/cross.png");

    const outFile = env.tfiles.get("_ignore/a/out.png")!;
    await env.vault.rename(outFile, "notes/out.png");
    uploader.onFileRenamed(outFile, "_ignore/a/out.png");

    // No 0-byte placeholders created at old paths.
    expect(await env.vault.adapter.exists("_ignore/a/same.png")).toBe(false);
    expect(await env.vault.adapter.exists("_ignore/a/cross.png")).toBe(false);
    expect(await env.vault.adapter.exists("_ignore/a/out.png")).toBe(false);

    expect(detected).toEqual([
      "_ignore/a/same.png",
      "_ignore/a/cross.png",
      "_ignore/a/out.png",
    ]);
    expect(
      uploader.getStaleRemoteCopies().map((e) => [e.oldPath, e.newPath]),
    ).toEqual([
      ["_ignore/a/cross.png", "_ignore/b/cross.png"],
      ["_ignore/a/out.png", "notes/out.png"],
      ["_ignore/a/same.png", "_ignore/a/same-moved.png"],
    ]);

    uploader.destroy();
  });

  it("chains rapid A -> B -> C moves, clears on A -> B -> A, and tracks slow A -> B -> C when B also synced", async () => {
    const env = createMockEnv({
      "_ignore/a/fast.png": makeBytes(100, 1),
      "_ignore/a/back.png": makeBytes(100, 2),
      "_ignore/a/slow.png": makeBytes(100, 3),
    });
    const queueStore = new UploadQueueStore(
      createMemoryTable<PendingUploadRecord>(),
    );
    const baselines = makeBaselines({
      "_ignore/a/fast.png": "https://dav.example.com/a/fast.png",
      "_ignore/a/back.png": "https://dav.example.com/a/back.png",
      "_ignore/a/slow.png": "https://dav.example.com/a/slow.png",
    });

    const uploader = new AttachmentUploader(
      env.app,
      {
        ...UPLOAD_ENABLED_SETTINGS,
        rules: [davRuleA, davRuleB],
      },
      queueStore,
      {
        settleDelayMs: 60_000,
        getBaseline: (p) => baselines.get(p),
      },
    );

    // Rapid A -> B -> C before B uploads
    const fast = env.tfiles.get("_ignore/a/fast.png")!;
    await env.vault.rename(fast, "_ignore/b/fast.png");
    uploader.onFileRenamed(fast, "_ignore/a/fast.png");
    baselines.delete("_ignore/a/fast.png");
    await env.vault.rename(fast, "_ignore/a/sub/fast.png");
    uploader.onFileRenamed(fast, "_ignore/b/fast.png");

    // Move back A -> B -> A
    const back = env.tfiles.get("_ignore/a/back.png")!;
    await env.vault.rename(back, "_ignore/b/back.png");
    uploader.onFileRenamed(back, "_ignore/a/back.png");
    baselines.delete("_ignore/a/back.png");
    await env.vault.rename(back, "_ignore/a/back.png");
    uploader.onFileRenamed(back, "_ignore/b/back.png");

    // Slow A -> B (uploaded & has baseline, no longer pending), then B -> C
    const slow = env.tfiles.get("_ignore/a/slow.png")!;
    await env.vault.rename(slow, "_ignore/b/slow.png");
    uploader.onFileRenamed(slow, "_ignore/a/slow.png");
    baselines.delete("_ignore/a/slow.png");
    queueStore.delete("_ignore/b/slow.png");
    baselines.set("_ignore/b/slow.png", {
      accessedAt: 2,
      size: 100,
      mtime: 1001,
      remoteUrl: "https://dav.example.com/b/slow.png",
      remoteVersion: "etag:v2",
    });
    await env.vault.rename(slow, "_ignore/a/sub/slow.png");
    uploader.onFileRenamed(slow, "_ignore/b/slow.png");

    expect(
      uploader.getStaleRemoteCopies().map((e) => [e.oldPath, e.newPath]),
    ).toEqual([
      ["_ignore/a/fast.png", "_ignore/a/sub/fast.png"],
      ["_ignore/a/slow.png", "_ignore/a/sub/slow.png"],
      ["_ignore/b/slow.png", "_ignore/a/sub/slow.png"],
    ]);

    uploader.destroy();
  });

  it("ignores 0-byte placeholders, unbaselined local files, and allowUpload=false; clears when oldPath is recreated", async () => {
    const env = createMockEnv({
      "_ignore/a/zero.png": new Uint8Array(0),
      "_ignore/a/local-only.png": makeBytes(100, 1),
      "_ignore/a/synced.png": makeBytes(100, 2),
    });
    const queueStore = new UploadQueueStore(
      createMemoryTable<PendingUploadRecord>(),
    );
    const baselines = makeBaselines({
      "_ignore/a/zero.png": "https://dav.example.com/a/zero.png",
      "_ignore/a/synced.png": "https://dav.example.com/a/synced.png",
    });

    const uploader = new AttachmentUploader(
      env.app,
      {
        ...UPLOAD_ENABLED_SETTINGS,
        allowUpload: false,
        rules: [davRuleA],
      },
      queueStore,
      {
        settleDelayMs: 60_000,
        getBaseline: (p) => baselines.get(p),
      },
    );

    const synced = env.tfiles.get("_ignore/a/synced.png")!;
    await env.vault.rename(synced, "_ignore/a/synced-disabled.png");
    uploader.onFileRenamed(synced, "_ignore/a/synced.png");
    expect(uploader.getStaleRemoteCopies()).toEqual([]);

    // Re-enable uploads
    uploader.updateSettings({
      ...UPLOAD_ENABLED_SETTINGS,
      rules: [davRuleA],
    });
    await env.vault.rename(synced, "_ignore/a/synced.png");
    uploader.onFileRenamed(synced, "_ignore/a/synced-disabled.png");
    // Simulate that the file is back in its already-synced state (not pending upload).
    queueStore.delete("_ignore/a/synced.png");

    const zero = env.tfiles.get("_ignore/a/zero.png")!;
    await env.vault.rename(zero, "_ignore/a/zero-moved.png");
    uploader.onFileRenamed(zero, "_ignore/a/zero.png");

    const localOnly = env.tfiles.get("_ignore/a/local-only.png")!;
    await env.vault.rename(localOnly, "_ignore/a/local-only-moved.png");
    uploader.onFileRenamed(localOnly, "_ignore/a/local-only.png");

    expect(uploader.getStaleRemoteCopies()).toEqual([]);

    // Move synced, then recreate a file at oldPath -> stale entry clears
    await env.vault.rename(synced, "_ignore/a/synced-moved.png");
    uploader.onFileRenamed(synced, "_ignore/a/synced.png");
    expect(uploader.getStaleRemoteCopies()).toHaveLength(1);

    const recreated = env.setFile("_ignore/a/synced.png", makeBytes(50, 9));
    uploader.onFileCreated(recreated);
    expect(uploader.getStaleRemoteCopies()).toEqual([]);

    uploader.destroy();
  });

  it("emits onCollisionRenamed and exposes pending queue inspection, retry, count, and removal", async () => {
    const env = createMockEnv({
      "_ignore/a/clash.png": makeBytes(120, 1),
      "_ignore/a/too-big.png": makeBytes(2 * 1024 * 1024, 2),
    });
    const queueStore = new UploadQueueStore(
      createMemoryTable<PendingUploadRecord>(),
    );
    const collisions: Array<[string, string]> = [];
    const putUrls: string[] = [];

    const uploader = new AttachmentUploader(
      env.app,
      {
        ...UPLOAD_ENABLED_SETTINGS,
        maxUploadSizeMB: 1,
        rules: [davRuleA],
      },
      queueStore,
      {
        settleDelayMs: 0,
        retryDelayBaseMs: 0,
        onCollisionRenamed: (oldP, newP) => collisions.push([oldP, newP]),
        requestFn: async (req): Promise<RequestUrlResponse> => {
          if (req.method === "PROPFIND") {
            return {
              status: 207,
              headers: {},
              text: `<D:multistatus xmlns:D="DAV:">
                <D:response><D:href>/a/clash.png</D:href><D:propstat><D:prop><D:getcontentlength>99</D:getcontentlength></D:prop></D:propstat></D:response>
              </D:multistatus>`,
              arrayBuffer: new ArrayBuffer(0),
              json: null,
            };
          }
          if (req.method === "PUT") {
            putUrls.push(req.url);
            return {
              status: 201,
              headers: { etag: '"new"' },
              text: "",
              arrayBuffer: new ArrayBuffer(0),
              json: null,
            };
          }
          return {
            status: 404,
            headers: {},
            text: "",
            arrayBuffer: new ArrayBuffer(0),
            json: null,
          };
        },
      },
    );

    // Trigger collision rename
    uploader.enqueueFile(env.tfiles.get("_ignore/a/clash.png")!, {
      immediate: true,
    });
    await waitUntil(
      () =>
        !uploader.isPathPending("_ignore/a/clash.png") && putUrls.length === 1,
    );
    expect(collisions).toHaveLength(1);
    expect(collisions[0][0]).toBe("_ignore/a/clash.png");
    expect(collisions[0][1]).toMatch(/^_ignore\/a\/clash_\d{17}\.png$/);

    // Trigger blocked oversize upload, inspect, remove
    uploader.enqueueFile(env.tfiles.get("_ignore/a/too-big.png")!, {
      immediate: true,
    });
    await waitUntil(() => uploader.getStats().blocked === 1);
    expect(uploader.countPendingForRule("dav-a")).toBe(1);
    expect(uploader.getPendingRecords().map((r) => r.path)).toEqual([
      "_ignore/a/too-big.png",
    ]);

    // Raise limit and retry via retryPendingUpload
    uploader.updateSettings({
      ...UPLOAD_ENABLED_SETTINGS,
      maxUploadSizeMB: 5,
      rules: [davRuleA],
    });
    const status = await uploader.retryPendingUpload("_ignore/a/too-big.png");
    expect(status).toBe("uploaded");
    expect(uploader.countPendingForRule("dav-a")).toBe(0);

    // Pause, enqueue, remove
    uploader.updateSettings({
      ...UPLOAD_ENABLED_SETTINGS,
      allowUpload: false,
      rules: [davRuleA],
    });
    queueStore.upsert({
      path: "_ignore/a/manual.png",
      ruleId: "dav-a",
      createdAt: 1,
      size: 10,
      mtime: 1,
      inFlight: false,
      attempts: 0,
      lastError: null,
    });
    expect(uploader.removePendingUpload("_ignore/a/manual.png")).toBe(true);
    expect(uploader.getPendingRecords()).toEqual([]);

    uploader.destroy();
  });

  it("tracks local-only files across sync, edits, renames, rule disable, dismiss, and safe collision-checked upload", async () => {
    const env = createMockEnv({
      "_ignore/a/one.png": makeBytes(120, 1),
      "_ignore/a/two.png": makeBytes(240, 2),
      "_ignore/a/clash.png": makeBytes(300, 3),
      "_ignore/a/queued.png": makeBytes(400, 4),
    });
    const queueStore = new UploadQueueStore(
      createMemoryTable<PendingUploadRecord>(),
    );
    queueStore.upsert({
      path: "_ignore/a/queued.png",
      ruleId: "dav-a",
      createdAt: 1,
      size: 400,
      mtime: 1,
      inFlight: false,
      attempts: 0,
      lastError: null,
    });

    let changeCount = 0;
    const collisions: Array<[string, string]> = [];
    const putUrls: string[] = [];

    const uploader = new AttachmentUploader(
      env.app,
      { ...DEFAULT_SETTINGS, allowUpload: false, rules: [davRuleA] },
      queueStore,
      {
        settleDelayMs: 0,
        retryDelayBaseMs: 0,
        now: () => 1_700_000_000_000,
        onStateChange: () => {
          changeCount++;
        },
        onCollisionRenamed: (oldP, newP) => collisions.push([oldP, newP]),
        requestFn: async (req): Promise<RequestUrlResponse> => {
          if (req.method === "PROPFIND") {
            if (req.url.endsWith("/clash.png")) {
              return {
                status: 207,
                headers: {},
                text: `<D:multistatus xmlns:D="DAV:">
                  <D:response><D:href>/a/clash.png</D:href><D:propstat><D:prop><D:getcontentlength>99</D:getcontentlength></D:prop></D:propstat></D:response>
                </D:multistatus>`,
                arrayBuffer: new ArrayBuffer(0),
                json: null,
              };
            }
            return {
              status: 404,
              headers: {},
              text: "",
              arrayBuffer: new ArrayBuffer(0),
              json: null,
            };
          }
          if (req.method === "PUT") {
            putUrls.push(req.url);
            return {
              status: 201,
              headers: { etag: '"v1"' },
              text: "",
              arrayBuffer: new ArrayBuffer(0),
              json: null,
            };
          }
          return {
            status: 404,
            headers: {},
            text: "",
            arrayBuffer: new ArrayBuffer(0),
            json: null,
          };
        },
      },
    );

    // 1. Populate per rule; pending paths are skipped.
    uploader.setLocalOnlyFilesForRule("dav-a", [
      { path: "_ignore/a/one.png", size: 120 },
      { path: "_ignore/a/two.png", size: 240 },
      { path: "_ignore/a/clash.png", size: 300 },
      { path: "_ignore/a/queued.png", size: 400 },
    ]);
    expect(uploader.getLocalOnlyFiles().map((r) => [r.path, r.size])).toEqual([
      ["_ignore/a/clash.png", 300],
      ["_ignore/a/one.png", 120],
      ["_ignore/a/two.png", 240],
    ]);
    const afterInitialSet = changeCount;
    // Idempotent repeat does not emit spurious change.
    uploader.setLocalOnlyFilesForRule("dav-a", [
      { path: "_ignore/a/one.png", size: 120 },
      { path: "_ignore/a/two.png", size: 240 },
      { path: "_ignore/a/clash.png", size: 300 },
    ]);
    expect(changeCount).toBe(afterInitialSet);

    // 2. Local edit updates displayed size; rename while allowUpload=false updates path inside rule.
    const oneFile = env.setFile("_ignore/a/one.png", makeBytes(180, 5));
    uploader.onFileModified(oneFile);
    expect(
      uploader.getLocalOnlyFiles().find((r) => r.path === "_ignore/a/one.png")
        ?.size,
    ).toBe(180);

    await env.vault.rename(oneFile, "_ignore/a/one-renamed.png");
    uploader.onFileRenamed(oneFile, "_ignore/a/one.png");
    expect(uploader.getLocalOnlyFiles().map((r) => r.path)).toEqual([
      "_ignore/a/clash.png",
      "_ignore/a/one-renamed.png",
      "_ignore/a/two.png",
    ]);

    // 3. Dismiss removes from list without deleting local file; delete removes from list.
    expect(uploader.dismissLocalOnlyFiles(["_ignore/a/two.png"])).toBe(1);
    expect(env.storage.has("_ignore/a/two.png")).toBe(true);
    uploader.onFileDeleted("_ignore/a/one-renamed.png");
    expect(uploader.getLocalOnlyFiles().map((r) => r.path)).toEqual([
      "_ignore/a/clash.png",
    ]);

    // 4. Disabling rule prunes its local-only records.
    uploader.updateSettings({
      ...DEFAULT_SETTINGS,
      allowUpload: false,
      rules: [{ ...davRuleA, enabled: false }],
    });
    expect(uploader.getLocalOnlyFiles()).toEqual([]);

    // 5. Re-enable uploads and verify uploadLocalOnlyFile runs with skipRemoteCheck=false (collision-safe).
    queueStore.clear();
    uploader.updateSettings({
      ...UPLOAD_ENABLED_SETTINGS,
      rules: [davRuleA],
    });
    uploader.setLocalOnlyFilesForRule("dav-a", [
      { path: "_ignore/a/clash.png", size: 300 },
    ]);
    const status = await uploader.uploadLocalOnlyFile("_ignore/a/clash.png");
    expect(status).toBe("uploaded");
    expect(uploader.getLocalOnlyFiles()).toEqual([]);
    expect(collisions).toHaveLength(1);
    expect(collisions[0][0]).toBe("_ignore/a/clash.png");
    expect(putUrls).toHaveLength(1);
    expect(putUrls[0]).toMatch(/\/a\/clash_\d{17}\.png$/);

    uploader.destroy();
  });

  it("emits onPlaceholderRenamed only for unsuppressed 0-byte rule placeholders", async () => {
    const env = createMockEnv({
      "_ignore/a/ph.png": new Uint8Array(0),
      "_ignore/a/real.png": makeBytes(64, 1),
      "_ignore/a/note.md": new Uint8Array(0),
      "outside/ph.png": new Uint8Array(0),
    });
    const queueStore = new UploadQueueStore(
      createMemoryTable<PendingUploadRecord>(),
    );
    const suppressor = new InternalWriteSuppressor();
    const renamedPlaceholders: Array<[string, string]> = [];

    const uploader = new AttachmentUploader(
      env.app,
      { ...DEFAULT_SETTINGS, allowUpload: false, rules: [davRuleA] },
      queueStore,
      {
        suppressor,
        onPlaceholderRenamed: (oldP, newP) =>
          renamedPlaceholders.push([oldP, newP]),
      },
    );

    const ph = env.tfiles.get("_ignore/a/ph.png")!;
    await env.vault.rename(ph, "_ignore/a/sub/ph.png");
    uploader.onFileRenamed(ph, "_ignore/a/ph.png");

    // Non-empty file, disallowed extension, outside-rule file, and suppressed rename are ignored.
    const real = env.tfiles.get("_ignore/a/real.png")!;
    await env.vault.rename(real, "_ignore/a/real-moved.png");
    uploader.onFileRenamed(real, "_ignore/a/real.png");

    const md = env.tfiles.get("_ignore/a/note.md")!;
    await env.vault.rename(md, "_ignore/a/note-moved.md");
    uploader.onFileRenamed(md, "_ignore/a/note.md");

    const outside = env.tfiles.get("outside/ph.png")!;
    await env.vault.rename(outside, "outside/ph-moved.png");
    uploader.onFileRenamed(outside, "outside/ph.png");

    await suppressor.withSuppression("_ignore/a/sub/ph.png", async () => {
      await suppressor.withSuppression("_ignore/a/suppressed.png", async () => {
        await env.vault.rename(ph, "_ignore/a/suppressed.png");
        uploader.onFileRenamed(ph, "_ignore/a/sub/ph.png");
      });
    });

    expect(renamedPlaceholders).toEqual([
      ["_ignore/a/ph.png", "_ignore/a/sub/ph.png"],
    ]);

    uploader.destroy();
  });

  it("absorbs delayed watcher echoes via expected stat while letting immediate post-write user edits through", () => {
    const suppressor = new InternalWriteSuppressor(2500);
    const now = Date.now();
    suppressor.expectStat("_ignore/a/doc.pdf", { size: 4096, mtime: 1000 });
    suppressor.suppress("_ignore/a/doc.pdf", 2500);

    // Delayed watcher echo 8s later (beyond 2.5s cooldown) still matches expected stat -> suppressed
    expect(
      suppressor.isSuppressed(
        "_ignore/a/doc.pdf",
        { size: 4096, mtime: 1000 },
        now + 8000,
      ),
    ).toBe(true);

    // User annotates file 100ms after hydration (well inside 2.5s cooldown) -> immediately unsuppressed
    expect(
      suppressor.isSuppressed(
        "_ignore/a/doc.pdf",
        { size: 4200, mtime: 1100 },
        now + 100,
      ),
    ).toBe(false);
  });

  it("short-circuits vault.getFiles() on single-file uploads and tracks multipart upload progress", async () => {
    const bigSize = 2 * 1024 * 1024 + 512; // > 1 MiB chunkSizeMB => 3 parts
    const env = createMockEnv({
      "_ignore/s3/video.mp4": makeBytes(bigSize, 9),
    });
    let getFilesCalls = 0;
    const origGetFiles = env.vault.getFiles;
    env.vault.getFiles = () => {
      getFilesCalls++;
      return origGetFiles();
    };

    const s3Rule: S3Rule = {
      id: "s3-mp",
      provider: "s3",
      localFolder: "_ignore/s3",
      enabled: true,
      endpoint: "https://s3.us-east-1.amazonaws.com",
      region: "us-east-1",
      bucket: "bkt",
      prefix: "media",
      accessKeyId: "AKIA_TEST",
      secretAccessKeySecretId: "s3-sec",
      pathStyle: true,
      customHeaders: {},
    };
    const secrets = createMapSecretResolver({ "s3-sec": "SECRET_VAL" });
    const queueStore = new UploadQueueStore(
      createMemoryTable<PendingUploadRecord>(),
    );
    const progressSnapshots: number[] = [];

    const uploader = new AttachmentUploader(
      env.app,
      {
        ...DEFAULT_SETTINGS,
        allowUpload: true,
        chunkSizeMB: 1,
        chunkConcurrency: 2,
        rules: [s3Rule],
      },
      queueStore,
      {
        secrets,
        settleDelayMs: 0,
        retryDelayBaseMs: 0,
        onUploadProgress: () => {
          const active = uploader.getActiveUploads();
          if (active[0]) progressSnapshots.push(active[0].transferredBytes);
        },
        requestFn: async (req): Promise<RequestUrlResponse> => {
          if (req.method === "GET" && req.url.includes("list-type=2")) {
            return {
              status: 200,
              headers: {},
              text: `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>`,
              arrayBuffer: new ArrayBuffer(0),
              json: null,
            };
          }
          if (req.method === "POST" && req.url.endsWith("?uploads")) {
            return {
              status: 200,
              headers: {},
              text: `<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult><UploadId>up-1</UploadId></InitiateMultipartUploadResult>`,
              arrayBuffer: new ArrayBuffer(0),
              json: null,
            };
          }
          if (req.method === "PUT" && req.url.includes("partNumber=")) {
            return {
              status: 200,
              headers: { etag: '"part-etag"' },
              text: "",
              arrayBuffer: new ArrayBuffer(0),
              json: null,
            };
          }
          if (req.method === "POST" && req.url.includes("uploadId=up-1")) {
            return {
              status: 200,
              headers: {},
              text: `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult><ETag>"final-etag"</ETag></CompleteMultipartUploadResult>`,
              arrayBuffer: new ArrayBuffer(0),
              json: null,
            };
          }
          throw new Error(`Unexpected request: ${req.method} ${req.url}`);
        },
      },
    );

    uploader.onFileCreated(env.tfiles.get("_ignore/s3/video.mp4")!);
    await waitUntil(() => queueStore.size() === 0);

    // Single-file upload (< 3 pending in dir) never scanned vault.getFiles()!
    expect(getFilesCalls).toBe(0);
    // Final multipart progress reached full payload size, and active upload tracking cleaned up.
    expect(progressSnapshots).toContain(bigSize);
    expect(uploader.getActiveUploads()).toEqual([]);

    uploader.destroy();
  });
});
