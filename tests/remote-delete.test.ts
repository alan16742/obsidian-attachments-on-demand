import { createHash } from "crypto";
import { describe, expect, it } from "vitest";
import type { App, RequestUrlParam, RequestUrlResponse, Vault } from "obsidian";
import { TFile, TFolder } from "./mocks/obsidian";
import { findStrictSubfolderRule } from "../src/core/rules";
import { removeVaultItem } from "../src/core/vault";
import { syncPlaceholdersForRule } from "../src/download/placeholder-sync";
import { createMapSecretResolver } from "../src/core/secrets";
import { DEFAULT_SETTINGS } from "../src/core/settings";
import type {
  AttachmentsOnDemandSettings,
  S3Rule,
  WebDavRule,
} from "../src/core/types";
import { getProviderForRule } from "../src/providers";
import {
  buildS3DeleteObjectsXml,
  parseDeleteObjectsXml,
} from "../src/providers/s3/xml";
import { computeMd5Base64 } from "../src/providers/shared/md5";
import {
  countReferencingNotes,
  executeDeleteStaleRemoteCopies,
  executeRemoteDelete,
  MAX_REMOTE_DELETE_FILES,
  resolveRemoteDeleteSelection,
  type StaleRemoteCopyRecord,
} from "../src/upload";

const sampleSecrets = createMapSecretResolver({
  "s3-secret": "SECRET_ACCESS_KEY_VALUE",
  "dav-pass": "DAV_PASSWORD_VALUE",
});

const webDavRule: WebDavRule = {
  id: "dav-1",
  provider: "webdav",
  localFolder: "_ignore/assets",
  remoteBaseUrl: "https://example.com/dav/assets",
  enabled: true,
  useBasicAuth: true,
  username: "alice",
  passwordSecretId: "dav-pass",
  customHeaders: {},
};

const s3Rule: S3Rule = {
  id: "s3-1",
  provider: "s3",
  localFolder: "_ignore/s3",
  enabled: true,
  endpoint: "https://s3.example.com",
  region: "us-east-1",
  bucket: "media",
  prefix: "vault/assets",
  accessKeyId: "AKIA_TEST",
  secretAccessKeySecretId: "s3-secret",
  pathStyle: true,
  customHeaders: {},
};

function makeSettings(
  overrides: Partial<AttachmentsOnDemandSettings> = {},
): AttachmentsOnDemandSettings {
  return {
    ...DEFAULT_SETTINGS,
    allowUpload: true,
    rules: [webDavRule, s3Rule],
    extensions: ["png", "jpg", "mp4"],
    ...overrides,
  };
}

describe("MD5 RFC 1321 helper", () => {
  it("matches Node crypto MD5 base64 across standard vectors and UTF-8 XML payloads", () => {
    const samples = [
      "",
      "a",
      "abc",
      "message digest",
      "abcdefghijklmnopqrstuvwxyz",
      buildS3DeleteObjectsXml([
        "vault/assets/a & b.png",
        "vault/assets/中文 (1).jpg",
      ]),
    ];
    for (const text of samples) {
      const bytes = new TextEncoder().encode(text);
      const expected = createHash("md5").update(bytes).digest("base64");
      expect(computeMd5Base64(bytes)).toBe(expected);
    }
  });
});

describe("S3 DeleteObjects batch deletion", () => {
  it("builds escaped DeleteObjects XML and parses DeleteResult with partial errors", () => {
    const xml = buildS3DeleteObjectsXml([
      `vault/assets/a&b<"c">'d'.png`,
      "vault/assets/ok.jpg",
    ]);
    expect(xml).toContain(
      "<Key>vault/assets/a&amp;b&lt;&quot;c&quot;&gt;&apos;d&apos;.png</Key>",
    );

    const parsed = parseDeleteObjectsXml(`<?xml version="1.0" encoding="UTF-8"?>
      <DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
        <Deleted><Key>vault/assets/ok.jpg</Key></Deleted>
        <Error>
          <Key>vault/assets/locked.png</Key>
          <Code>AccessDenied</Code>
          <Message>Object Lock enabled</Message>
        </Error>
      </DeleteResult>`);
    expect(parsed.deletedKeys).toEqual(["vault/assets/ok.jpg"]);
    expect(parsed.errors).toEqual([
      {
        key: "vault/assets/locked.png",
        code: "AccessDenied",
        message: "Object Lock enabled",
      },
    ]);
  });

  it("uses 1-RTT POST ?delete with Content-MD5 for multiple files and handles partial errors", async () => {
    const provider = getProviderForRule(s3Rule);
    const requests: RequestUrlParam[] = [];

    const res = await provider.deleteObjects(
      s3Rule,
      ["trip/a.png", "trip/b.jpg", "trip/locked.png"],
      {
        secrets: sampleSecrets,
        retryDelayBaseMs: 0,
        requestFn: async (req) => {
          requests.push(req);
          const bodyBytes = new Uint8Array(req.body as ArrayBuffer);
          const expectedMd5 = createHash("md5")
            .update(bodyBytes)
            .digest("base64");
          expect(req.headers?.["Content-MD5"]).toBe(expectedMd5);
          expect(req.headers?.Authorization).toContain("content-md5");
          return {
            status: 200,
            headers: {},
            text: `<DeleteResult>
              <Deleted><Key>vault/assets/trip/a.png</Key></Deleted>
              <Deleted><Key>vault/assets/trip/b.jpg</Key></Deleted>
              <Error>
                <Key>vault/assets/trip/locked.png</Key>
                <Code>AccessDenied</Code>
                <Message>Denied</Message>
              </Error>
            </DeleteResult>`,
            arrayBuffer: new ArrayBuffer(0),
            json: null,
          };
        },
      },
    );

    expect(requests).toHaveLength(1);
    expect(requests[0].method).toBe("POST");
    expect(requests[0].url).toBe("https://s3.example.com/media?delete");
    expect(res.deleted).toEqual(["trip/a.png", "trip/b.jpg"]);
    expect(res.failed).toEqual([
      { relativePath: "trip/locked.png", error: "AccessDenied: Denied" },
    ]);
  });

  it("uses single DELETE for 1 file and falls back to per-file DELETE on 405/501 (but not 403)", async () => {
    const provider = getProviderForRule(s3Rule);
    const methods: string[] = [];

    const single = await provider.deleteObjects(s3Rule, ["only.png"], {
      secrets: sampleSecrets,
      retryDelayBaseMs: 0,
      requestFn: async (req) => {
        methods.push(req.method ?? "");
        return {
          status: 204,
          headers: {},
          text: "",
          arrayBuffer: new ArrayBuffer(0),
          json: null,
        };
      },
    });
    expect(methods).toEqual(["DELETE"]);
    expect(single).toEqual({ deleted: ["only.png"], failed: [] });

    // 405 fallback -> per-file DELETE
    const fallbackMethods: string[] = [];
    const fallback = await provider.deleteObjects(s3Rule, ["a.png", "b.png"], {
      secrets: sampleSecrets,
      retryDelayBaseMs: 0,
      requestFn: async (req) => {
        fallbackMethods.push(req.method ?? "");
        if (req.method === "POST") {
          return {
            status: 405,
            headers: {},
            text: "Method Not Allowed",
            arrayBuffer: new ArrayBuffer(0),
            json: null,
          };
        }
        return {
          status: 204,
          headers: {},
          text: "",
          arrayBuffer: new ArrayBuffer(0),
          json: null,
        };
      },
    });
    expect(fallbackMethods).toEqual(["POST", "DELETE", "DELETE"]);
    expect(fallback.deleted.sort()).toEqual(["a.png", "b.png"]);
    expect(fallback.failed).toEqual([]);

    // 403 fails immediately without falling back to per-file DELETEs
    const authMethods: string[] = [];
    const denied = await provider.deleteObjects(s3Rule, ["a.png", "b.png"], {
      secrets: sampleSecrets,
      retryDelayBaseMs: 0,
      requestFn: async (req) => {
        authMethods.push(req.method ?? "");
        return {
          status: 403,
          headers: {},
          text: "AccessDenied",
          arrayBuffer: new ArrayBuffer(0),
          json: null,
        };
      },
    });
    expect(authMethods).toEqual(["POST"]);
    expect(denied.deleted).toEqual([]);
    expect(denied.failed).toHaveLength(2);
  });
});

describe("WebDAV 2-RTT verified folder DELETE & fallback", () => {
  it("uses 2 RTTs (PROPFIND + collection DELETE) when remote subtree matches target files exactly", async () => {
    const provider = getProviderForRule(webDavRule);
    const calls: Array<{ method: string; url: string }> = [];

    const res = await provider.deleteObjects(
      webDavRule,
      ["trip/a.png", "trip/b.jpg"],
      {
        secrets: sampleSecrets,
        retryDelayBaseMs: 0,
        folderRelativePath: "trip",
        requestFn: async (req) => {
          calls.push({ method: req.method ?? "", url: req.url });
          if (req.method === "PROPFIND") {
            return {
              status: 207,
              headers: {},
              text: `<D:multistatus xmlns:D="DAV:">
                <D:response><D:href>/dav/assets/trip/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
                <D:response><D:href>/dav/assets/trip/a.png</D:href><D:propstat><D:prop><D:resourcetype/></D:prop></D:propstat></D:response>
                <D:response><D:href>/dav/assets/trip/b.jpg</D:href><D:propstat><D:prop><D:resourcetype/></D:prop></D:propstat></D:response>
              </D:multistatus>`,
              arrayBuffer: new ArrayBuffer(0),
              json: null,
            };
          }
          return {
            status: 204,
            headers: {},
            text: "",
            arrayBuffer: new ArrayBuffer(0),
            json: null,
          };
        },
      },
    );

    expect(calls).toEqual([
      { method: "PROPFIND", url: "https://example.com/dav/assets/trip/" },
      { method: "DELETE", url: "https://example.com/dav/assets/trip/" },
    ]);
    expect(res).toEqual({ deleted: ["trip/a.png", "trip/b.jpg"], failed: [] });
  });

  it("falls back to per-file DELETE when remote folder contains an extra/unknown file", async () => {
    const provider = getProviderForRule(webDavRule);
    const deletedUrls: string[] = [];

    const res = await provider.deleteObjects(
      webDavRule,
      ["trip/a.png", "trip/b.jpg"],
      {
        secrets: sampleSecrets,
        retryDelayBaseMs: 0,
        folderRelativePath: "trip",
        requestFn: async (req) => {
          if (req.method === "PROPFIND") {
            return {
              status: 207,
              headers: {},
              text: `<D:multistatus xmlns:D="DAV:">
                <D:response><D:href>/dav/assets/trip/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
                <D:response><D:href>/dav/assets/trip/a.png</D:href><D:propstat><D:prop><D:resourcetype/></D:prop></D:propstat></D:response>
                <D:response><D:href>/dav/assets/trip/b.jpg</D:href><D:propstat><D:prop><D:resourcetype/></D:prop></D:propstat></D:response>
                <D:response><D:href>/dav/assets/trip/extra-archive.zip</D:href><D:propstat><D:prop><D:resourcetype/></D:prop></D:propstat></D:response>
              </D:multistatus>`,
              arrayBuffer: new ArrayBuffer(0),
              json: null,
            };
          }
          deletedUrls.push(req.url);
          return {
            status: 204,
            headers: {},
            text: "",
            arrayBuffer: new ArrayBuffer(0),
            json: null,
          };
        },
      },
    );

    // Must NOT delete the collection URL or extra-archive.zip!
    expect(deletedUrls.sort()).toEqual([
      "https://example.com/dav/assets/trip/a.png",
      "https://example.com/dav/assets/trip/b.jpg",
    ]);
    expect(res.deleted.sort()).toEqual(["trip/a.png", "trip/b.jpg"]);
    expect(res.failed).toEqual([]);
  });

  it("treats 404 on remote folder PROPFIND as idempotently deleted in 1 RTT", async () => {
    const provider = getProviderForRule(webDavRule);
    let callCount = 0;

    const res = await provider.deleteObjects(
      webDavRule,
      ["gone/a.png", "gone/b.png"],
      {
        secrets: sampleSecrets,
        retryDelayBaseMs: 0,
        folderRelativePath: "gone",
        requestFn: async () => {
          callCount++;
          return {
            status: 404,
            headers: {},
            text: "Not Found",
            arrayBuffer: new ArrayBuffer(0),
            json: null,
          };
        },
      },
    );

    expect(callCount).toBe(1);
    expect(res).toEqual({ deleted: ["gone/a.png", "gone/b.png"], failed: [] });
  });
});

describe("Selection resolution, backlinks, and remote-first local delete", () => {
  it("enforces strict subfolder boundaries, rejects rule roots/nested rules/.aod-tmp, and respects allowUpload", () => {
    const nestedRule: WebDavRule = {
      ...webDavRule,
      id: "dav-nested",
      localFolder: "_ignore/assets/sub/private",
      enabled: false,
    };
    const settings = makeSettings({ rules: [webDavRule, nestedRule] });

    // Rule root itself and ancestor are rejected
    expect(findStrictSubfolderRule("_ignore", settings.rules)).toBeNull();
    expect(
      findStrictSubfolderRule("_ignore/assets", settings.rules),
    ).toBeNull();
    // Subfolder containing a nested rule (even disabled!) is rejected
    expect(
      findStrictSubfolderRule("_ignore/assets/sub", settings.rules),
    ).toBeNull();
    // Temp directory is rejected
    expect(
      findStrictSubfolderRule("_ignore/assets/.aod-tmp", settings.rules),
    ).toBeNull();
    // Clean strict subfolder is accepted
    expect(
      findStrictSubfolderRule("_ignore/assets/trip", settings.rules),
    ).toEqual({
      rule: webDavRule,
      relativePath: "trip",
    });

    const f1 = new TFile("_ignore/assets/trip/a.png", 0);
    const f2 = new TFile("_ignore/assets/trip/b.jpg", 2048);
    const fNote = new TFile("_ignore/assets/trip/readme.md", 128);
    const fTmp = new TFile("_ignore/assets/.aod-tmp/temp.png", 500);
    const tripFolder = new TFolder("_ignore/assets/trip", [f1, f2, fNote]);
    const vault = { getFiles: () => [f1, f2, fNote, fTmp] } as unknown as Vault;

    // allowUpload=false hides menu completely
    expect(
      resolveRemoteDeleteSelection(
        [tripFolder],
        vault,
        makeSettings({ allowUpload: false }),
      ),
    ).toBeNull();

    // Subfolder selection collects only allowed attachments and sets singleSubfolder
    const sel = resolveRemoteDeleteSelection([tripFolder], vault, settings);
    expect(sel?.targets.map((t) => t.file.path)).toEqual([f1.path, f2.path]);
    expect(sel?.singleSubfolder?.relativePath).toBe("trip");

    // Temp file inside .aod-tmp is ignored
    expect(resolveRemoteDeleteSelection([fTmp], vault, settings)).toBeNull();
    expect(MAX_REMOTE_DELETE_FILES).toBe(100);
  });

  it("allows deleting matched ./ subfolder directories while rejecting parent note folders", () => {
    const subfolderRule: WebDavRule = {
      ...webDavRule,
      id: "dav-sub",
      localFolder: "./assets",
      remoteBaseUrl: "https://subfolder.example.com/vault",
    };
    const nestedFixedRule: WebDavRule = {
      ...webDavRule,
      id: "dav-nested-fixed",
      localFolder: "projects/alpha/assets/locked",
      enabled: false,
    };
    const settings = makeSettings({ rules: [subfolderRule, nestedFixedRule] });

    // Parent note folders are rejected
    expect(findStrictSubfolderRule("projects", settings.rules)).toBeNull();
    expect(
      findStrictSubfolderRule("projects/alpha", settings.rules),
    ).toBeNull();
    // Matched subfolder containing a nested fixed rule (even disabled) is rejected
    expect(
      findStrictSubfolderRule("projects/alpha/assets", settings.rules),
    ).toBeNull();
    // Clean matched subfolder and its child directory are accepted with full vault path as relativePath
    expect(
      findStrictSubfolderRule("projects/beta/assets", settings.rules),
    ).toEqual({
      rule: subfolderRule,
      relativePath: "projects/beta/assets",
    });
    expect(
      findStrictSubfolderRule("projects/beta/assets/gallery", settings.rules),
    ).toEqual({
      rule: subfolderRule,
      relativePath: "projects/beta/assets/gallery",
    });

    const f1 = new TFile("projects/beta/assets/a.png", 0);
    const f2 = new TFile("projects/beta/assets/gallery/b.jpg", 512);
    const betaAssets = new TFolder("projects/beta/assets", [f1, f2]);
    const vault = { getFiles: () => [f1, f2] } as unknown as Vault;

    const sel = resolveRemoteDeleteSelection([betaAssets], vault, settings);
    expect(sel?.targets.map((t) => t.relativePath)).toEqual([
      "projects/beta/assets/a.png",
      "projects/beta/assets/gallery/b.jpg",
    ]);
    expect(sel?.singleSubfolder?.relativePath).toBe("projects/beta/assets");
  });

  it("counts distinct notes referencing any target path", () => {
    const app = {
      metadataCache: {
        resolvedLinks: {
          "notes/n1.md": {
            "_ignore/assets/a.png": 1,
            "_ignore/assets/b.jpg": 2,
          },
          "notes/n2.md": {
            "_ignore/assets/b.jpg": 1,
          },
          "notes/n3.md": {
            "_ignore/assets/other.png": 1,
          },
        },
      },
    } as unknown as App;

    expect(
      countReferencingNotes(
        app,
        new Set(["_ignore/assets/a.png", "_ignore/assets/b.jpg"]),
      ),
    ).toBe(2);
  });

  it("deletes remote first, preserves local files on remote failure, removes placeholders and empty folders permanently, and trashes non-empty files", async () => {
    const placeholder = new TFile("_ignore/s3/trip/p.png", 0);
    const hydrated = new TFile("_ignore/s3/trip/h.jpg", 4096);
    const locked = new TFile("_ignore/s3/trip/locked.png", 2048);
    const tripFolder = new TFolder("_ignore/s3/trip", [
      placeholder,
      hydrated,
      locked,
    ]);

    const tfiles = new Map<string, TFile | TFolder>([
      [placeholder.path, placeholder],
      [hydrated.path, hydrated],
      [locked.path, locked],
      [tripFolder.path, tripFolder],
    ]);

    const trashed: string[] = [];
    const deletedPermanently: string[] = [];

    const app = {
      vault: {
        async delete(f: TFile | TFolder) {
          deletedPermanently.push(f.path);
          tfiles.delete(f.path);
        },
        adapter: {
          async list(dir: string) {
            const prefix = `${dir}/`;
            const remaining = Array.from(tfiles.keys()).filter((p) =>
              p.startsWith(prefix),
            );
            return { files: remaining, folders: [] };
          },
        },
        getFiles: () =>
          Array.from(tfiles.values()).filter(
            (f): f is TFile => f instanceof TFile,
          ),
        getAbstractFileByPath: (p: string) => tfiles.get(p) ?? null,
      },
      fileManager: {
        async trashFile(f: TFile | TFolder) {
          trashed.push(f.path);
          tfiles.delete(f.path);
          return true;
        },
      },
    } as unknown as App;

    const settings = makeSettings();
    const sel = resolveRemoteDeleteSelection(
      [tripFolder],
      app.vault,
      settings,
    )!;

    // 1. Partial remote failure -> locked.png stays locally, folder NOT deleted
    const partialRes = await executeRemoteDelete(sel, {
      app,
      settings,
      secrets: sampleSecrets,
      isCancelled: () => false,
      log: () => {},
      retryDelayBaseMs: 0,
      requestFn: async (): Promise<RequestUrlResponse> => ({
        status: 200,
        headers: {},
        text: `<DeleteResult>
          <Deleted><Key>vault/assets/trip/p.png</Key></Deleted>
          <Deleted><Key>vault/assets/trip/h.jpg</Key></Deleted>
          <Error><Key>vault/assets/trip/locked.png</Key><Code>AccessDenied</Code><Message>Locked</Message></Error>
        </DeleteResult>`,
        arrayBuffer: new ArrayBuffer(0),
        json: null,
      }),
    });

    expect(partialRes.deleted).toBe(2);
    expect(partialRes.remoteFailed).toHaveLength(1);
    expect(deletedPermanently).toEqual(["_ignore/s3/trip/p.png"]);
    expect(trashed).toEqual(["_ignore/s3/trip/h.jpg"]);
    expect(tfiles.has("_ignore/s3/trip/locked.png")).toBe(true);
    expect(tfiles.has("_ignore/s3/trip")).toBe(true);

    // 2. Delete the remaining file inside tripFolder -> folder becomes empty and is removed
    const sel2 = resolveRemoteDeleteSelection(
      [tripFolder],
      app.vault,
      settings,
    )!;
    const finalRes = await executeRemoteDelete(sel2, {
      app,
      settings,
      secrets: sampleSecrets,
      isCancelled: () => false,
      log: () => {},
      retryDelayBaseMs: 0,
      requestFn: async (): Promise<RequestUrlResponse> => ({
        status: 204,
        headers: {},
        text: "",
        arrayBuffer: new ArrayBuffer(0),
        json: null,
      }),
    });

    expect(finalRes.deleted).toBe(1);
    expect(finalRes.remoteFailed).toEqual([]);
    expect(deletedPermanently).toEqual([
      "_ignore/s3/trip/p.png",
      "_ignore/s3/trip",
    ]);
    expect(trashed).toEqual([
      "_ignore/s3/trip/h.jpg",
      "_ignore/s3/trip/locked.png",
    ]);
    expect(tfiles.has("_ignore/s3/trip")).toBe(false);
  });

  it("executeDeleteStaleRemoteCopies validates rule URL, cleans only 0-byte local placeholder, and preserves non-empty local files", async () => {
    const zeroPlaceholder = new TFile("_ignore/assets/old-zero.png", 0);
    const nonEmptyLocal = new TFile("_ignore/assets/old-nonempty.png", 1024);
    const tfiles = new Map<string, TFile>([
      [zeroPlaceholder.path, zeroPlaceholder],
      [nonEmptyLocal.path, nonEmptyLocal],
    ]);
    const deletedLocal: string[] = [];
    const trashedLocal: string[] = [];
    const deletedUrls: string[] = [];

    const app = {
      vault: {
        getAbstractFileByPath: (p: string) => tfiles.get(p) ?? null,
        async delete(f: TFile) {
          deletedLocal.push(f.path);
          tfiles.delete(f.path);
        },
      },
      fileManager: {
        async trashFile(f: TFile) {
          trashedLocal.push(f.path);
          tfiles.delete(f.path);
          return true;
        },
      },
    } as unknown as App;

    const entries: StaleRemoteCopyRecord[] = [
      {
        oldPath: "_ignore/assets/old-zero.png",
        ruleId: webDavRule.id,
        relativePath: "old-zero.png",
        remoteUrl: "https://example.com/dav/assets/old-zero.png",
        newPath: "_ignore/assets/new-zero.png",
        detectedAt: 1,
      },
      {
        oldPath: "_ignore/assets/old-nonempty.png",
        ruleId: webDavRule.id,
        relativePath: "old-nonempty.png",
        remoteUrl: "https://example.com/dav/assets/old-nonempty.png",
        newPath: "_ignore/assets/new-nonempty.png",
        detectedAt: 1,
      },
      {
        oldPath: "_ignore/assets/changed-url.png",
        ruleId: webDavRule.id,
        relativePath: "changed-url.png",
        remoteUrl: "https://other.example.com/dav/assets/changed-url.png",
        newPath: "_ignore/assets/new-changed.png",
        detectedAt: 1,
      },
    ];

    const res = await executeDeleteStaleRemoteCopies(entries, {
      app,
      settings: makeSettings(),
      secrets: sampleSecrets,
      isCancelled: () => false,
      log: () => {},
      retryDelayBaseMs: 0,
      requestFn: async (req): Promise<RequestUrlResponse> => {
        deletedUrls.push(req.url);
        return {
          status: 204,
          headers: {},
          text: "",
          arrayBuffer: new ArrayBuffer(0),
          json: null,
        };
      },
    });

    expect(deletedUrls.sort()).toEqual([
      "https://example.com/dav/assets/old-nonempty.png",
      "https://example.com/dav/assets/old-zero.png",
    ]);
    expect(res.deletedPaths.sort()).toEqual([
      "_ignore/assets/old-nonempty.png",
      "_ignore/assets/old-zero.png",
    ]);
    expect(res.remoteFailed).toHaveLength(1);
    expect(res.remoteFailed[0].path).toBe("_ignore/assets/changed-url.png");
    expect(deletedLocal).toEqual(["_ignore/assets/old-zero.png"]);
    expect(trashedLocal).toEqual([]);
    expect(tfiles.has("_ignore/assets/old-nonempty.png")).toBe(true);
  });

  it("guards permanent deletion with live disk stat checks and handles trashFile returning false", async () => {
    // Cached TFile claims 0 bytes, but disk adapter.stat reports 512 bytes (external write race).
    const staleZero = new TFile("_ignore/assets/raced.png", 0);
    const nonEmpty = new TFile("_ignore/assets/sub/keep.png", 1024);
    const refusedTrash = new TFile("_ignore/assets/refused.png", 2048);
    const nonEmptyFolder = new TFolder("_ignore/assets/sub", [nonEmpty]);
    const tfiles = new Map<string, TFile | TFolder>([
      [staleZero.path, staleZero],
      [nonEmpty.path, nonEmpty],
      [refusedTrash.path, refusedTrash],
      [nonEmptyFolder.path, nonEmptyFolder],
    ]);
    const diskSizes = new Map<string, number>([
      [staleZero.path, 512],
      [nonEmpty.path, 1024],
      [refusedTrash.path, 2048],
    ]);
    const deletedPermanently: string[] = [];
    const trashed: string[] = [];

    const vault = {
      adapter: {
        async stat(p: string) {
          const size = diskSizes.get(p);
          return size === undefined
            ? null
            : { type: "file" as const, ctime: 1, mtime: 1, size };
        },
        async exists(p: string) {
          return tfiles.has(p);
        },
        async list(dir: string) {
          const prefix = `${dir}/`;
          return {
            files: Array.from(tfiles.keys()).filter((p) =>
              p.startsWith(prefix),
            ),
            folders: [],
          };
        },
      },
      async delete(f: TFile | TFolder) {
        deletedPermanently.push(f.path);
        tfiles.delete(f.path);
      },
      getFiles: () =>
        Array.from(tfiles.values()).filter(
          (f): f is TFile => f instanceof TFile,
        ),
      getAbstractFileByPath: (p: string) => tfiles.get(p) ?? null,
    } as unknown as Vault;

    // 1. Direct guard checks refuse non-empty file, stale-0 file with disk bytes, and non-empty folder.
    expect(await removeVaultItem(vault, staleZero)).toBe(false);
    expect(await removeVaultItem(vault, nonEmpty)).toBe(false);
    expect(await removeVaultItem(vault, nonEmptyFolder)).toBe(false);
    expect(deletedPermanently).toEqual([]);

    // 2. syncPlaceholdersForRule treats stale-0 file with disk bytes as local-only (never deletes it).
    const syncRes = await syncPlaceholdersForRule(vault, webDavRule, ["png"], {
      secrets: sampleSecrets,
      requestFn: async (): Promise<RequestUrlResponse> => ({
        status: 207,
        headers: {},
        text: `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/assets/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response></d:multistatus>`,
        arrayBuffer: new ArrayBuffer(0),
        json: null,
      }),
    });
    expect(syncRes.removedPlaceholders).toBe(0);
    expect(syncRes.localOnlyFiles).toBe(3);
    expect(tfiles.has(staleZero.path)).toBe(true);

    // 3. executeRemoteDelete falls back to trashFile for staleZero, and records localFailed if trashFile returns false.
    const app = {
      vault,
      fileManager: {
        async trashFile(f: TFile) {
          if (f.path === refusedTrash.path) return false;
          trashed.push(f.path);
          tfiles.delete(f.path);
          return true;
        },
      },
    } as unknown as App;

    const settings = makeSettings();
    const sel = resolveRemoteDeleteSelection(
      [staleZero, refusedTrash],
      vault,
      settings,
    )!;
    const delRes = await executeRemoteDelete(sel, {
      app,
      settings,
      secrets: sampleSecrets,
      isCancelled: () => false,
      log: () => {},
      retryDelayBaseMs: 0,
      requestFn: async (): Promise<RequestUrlResponse> => ({
        status: 204,
        headers: {},
        text: "",
        arrayBuffer: new ArrayBuffer(0),
        json: null,
      }),
    });

    expect(deletedPermanently).toEqual([]);
    expect(trashed).toEqual([staleZero.path]);
    expect(delRes.deleted).toBe(1);
    expect(delRes.localFailed).toHaveLength(1);
    expect(delRes.localFailed[0].path).toBe(refusedTrash.path);
  });
});
