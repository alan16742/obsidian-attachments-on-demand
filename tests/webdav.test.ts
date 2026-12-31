import { describe, expect, it } from "vitest";
import type { RequestUrlParam, RequestUrlResponse, Vault } from "obsidian";
import { TFile } from "./mocks/obsidian";
import type { FolderRule } from "../src/core/types";
import {
  dehydrateFiles,
  enforceLocalCacheLimit,
  getCacheUsage,
  previewDehydrateFiles,
} from "../src/download";
import { webDavProvider } from "../src/providers/webdav";
import {
  extractRelativePathFromHref,
  parsePropfindXml,
} from "../src/providers/webdav/xml";
import { createMapSecretResolver } from "../src/core/secrets";
import type { LruManagedEntry } from "../src/storage";
import { syncPlaceholdersForRule } from "../src/download/placeholder-sync";

const sampleSecrets = createMapSecretResolver({
  "webdav-pass": "secret",
});

const sampleRule: FolderRule = {
  id: "r1",
  provider: "webdav",
  localFolder: "_ignore/assets",
  remoteBaseUrl: "https://example.com/dav/assets",
  enabled: true,
  useBasicAuth: true,
  username: "test",
  passwordSecretId: "webdav-pass",
  customHeaders: {},
};

describe("WebDAV PROPFIND scanner & dehydrator", () => {
  it("parses multistatus XML across namespace prefixes and decodes entities", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
    <D:multistatus xmlns:D="DAV:">
      <D:response>
        <D:href>/dav/assets/</D:href>
        <D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat>
      </D:response>
      <D:response>
        <D:href>/dav/assets/pics/</D:href>
        <D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat>
      </D:response>
      <D:response>
        <D:href>/dav/assets/pics/a%20%26%20b.jpg</D:href>
        <D:propstat><D:prop><D:resourcetype/><D:getcontentlength>12345</D:getcontentlength></D:prop></D:propstat>
      </D:response>
    </D:multistatus>`;

    const entries = parsePropfindXml(xml);
    expect(entries).toHaveLength(3);
    expect(entries[1].isCollection).toBe(true);
    expect(entries[2]).toEqual({
      href: "/dav/assets/pics/a%20%26%20b.jpg",
      isCollection: false,
      contentLength: 12345,
    });

    // Handles multiple <propstat> blocks (ignoring 404 propstat) and XML comments/CDATA.
    const multiPropstatXml = `<?xml version="1.0" encoding="UTF-8"?>
    <d:multistatus xmlns:d="DAV:">
      <!-- comment should be ignored -->
      <d:response>
        <d:href><![CDATA[/dav/assets/pics/video.mp4]]></d:href>
        <d:propstat>
          <d:prop><d:getcontentlength/></d:prop>
          <d:status>HTTP/1.1 404 Not Found</d:status>
        </d:propstat>
        <d:propstat>
          <d:prop><d:resourcetype/><d:getcontentlength>98765</d:getcontentlength></d:prop>
          <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
      </d:response>
    </d:multistatus>`;
    expect(parsePropfindXml(multiPropstatXml)).toEqual([
      {
        href: "/dav/assets/pics/video.mp4",
        isCollection: false,
        contentLength: 98765,
      },
    ]);
  });

  it("extracts safe relative paths from relative or absolute WebDAV hrefs", () => {
    const base = "https://example.com/dav/assets";
    expect(
      extractRelativePathFromHref("/dav/assets/", base),
    ).toBe("");
    expect(
      extractRelativePathFromHref(
        "/dav/assets/recordings/12%E6%9C%8815%E6%97%A5%20test.m4a",
        base,
      ),
    ).toBe("recordings/12月15日 test.m4a");
    expect(
      extractRelativePathFromHref(
        "https://example.com/dav/assets/pics/1.png",
        base,
      ),
    ).toBe("pics/1.png");
    expect(
      extractRelativePathFromHref("/dav/other/secret.jpg", base),
    ).toBeNull();
    // Reject encoded path separators/traversal and cross-origin hrefs
    expect(
      extractRelativePathFromHref("/dav/assets/%2e%2e%2foutside.jpg", base),
    ).toBeNull();
    expect(
      extractRelativePathFromHref("/dav/assets/sub%2fpic.jpg", base),
    ).toBeNull();
    expect(
      extractRelativePathFromHref(
        "https://evil.example.com/dav/assets/pics/1.png",
        base,
      ),
    ).toBeNull();
  });

  it("recursively creates 0-byte placeholders without overwriting existing hydrated files", async () => {
    const files = new Map<string, Uint8Array>([
      ["_ignore/assets/pics/existing.jpg", new Uint8Array(5000)],
    ]);
    const tfiles = new Map<string, TFile>([
      [
        "_ignore/assets/pics/existing.jpg",
        new TFile("_ignore/assets/pics/existing.jpg", 5000),
      ],
    ]);
    const folders = new Set<string>(["_ignore", "_ignore/assets", "_ignore/assets/pics"]);

    const vault = {
      adapter: {
        async exists(p: string) {
          return files.has(p) || folders.has(p);
        },
        async mkdir(p: string) {
          folders.add(p);
        },
      },
      async createFolder(p: string) {
        folders.add(p);
      },
      async createBinary(p: string, buf: ArrayBuffer) {
        const bytes = new Uint8Array(buf);
        files.set(p, bytes);
        tfiles.set(p, new TFile(p, bytes.byteLength));
      },
      async modifyBinary(file: TFile, buf: ArrayBuffer) {
        const bytes = new Uint8Array(buf);
        files.set(file.path, bytes);
        file.stat.size = bytes.byteLength;
      },
      getFiles() {
        return Array.from(tfiles.values());
      },
    } as unknown as Vault;

    const responses: Record<string, string> = {
      "https://example.com/dav/assets/": `
        <D:multistatus xmlns:D="DAV:">
          <D:response><D:href>/dav/assets/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
          <D:response><D:href>/dav/assets/pics/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
          <D:response><D:href>/dav/assets/misc/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
        </D:multistatus>`,
      "https://example.com/dav/assets/pics/": `
        <D:multistatus xmlns:D="DAV:">
          <D:response><D:href>/dav/assets/pics/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
          <D:response><D:href>/dav/assets/pics/existing.jpg</D:href><D:propstat><D:prop><D:resourcetype/></D:prop></D:propstat></D:response>
          <D:response><D:href>/dav/assets/pics/new%20pic.png</D:href><D:propstat><D:prop><D:resourcetype/></D:prop></D:propstat></D:response>
        </D:multistatus>`,
      "https://example.com/dav/assets/misc/": `
        <D:multistatus xmlns:D="DAV:">
          <D:response><D:href>/dav/assets/misc/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
          <D:response><D:href>/dav/assets/misc/script.sh</D:href><D:propstat><D:prop><D:resourcetype/></D:prop></D:propstat></D:response>
        </D:multistatus>`,
    };

    const requestFn = async (
      req: RequestUrlParam,
    ): Promise<RequestUrlResponse> => {
      const body = responses[req.url];
      return {
        status: body ? 207 : 404,
        headers: {},
        text: body ?? "",
        arrayBuffer: new ArrayBuffer(0),
        json: null,
      };
    };

    const summary = await syncPlaceholdersForRule(
      vault,
      sampleRule,
      ["jpg", "png"],
      { requestFn, secrets: sampleSecrets },
    );

    expect(summary.errors).toEqual([]);
    expect(summary.scannedDirs).toBe(3);
    expect(summary.remoteMatchedFiles).toBe(2);
    expect(summary.created).toBe(1);
    expect(summary.skippedExisting).toBe(1);
    expect(summary.removedPlaceholders).toBe(0);
    expect(summary.localOnlyFiles).toBe(0);

    // Existing hydrated file was NOT overwritten!
    expect(files.get("_ignore/assets/pics/existing.jpg")?.byteLength).toBe(
      5000,
    );
    // New placeholder was created as 0 bytes!
    expect(files.get("_ignore/assets/pics/new pic.png")?.byteLength).toBe(0);
    // Non-whitelisted .sh file was ignored!
    expect(files.has("_ignore/assets/misc/script.sh")).toBe(false);

    // Now test dehydrateRuleFolder -> truncates existing 5000B file back to 0 bytes
    const deh = await dehydrateFiles(
      vault,
      vault.getFiles(),
      [sampleRule],
      ["jpg", "png"],
    );
    expect(deh).toEqual({ dehydratedFiles: 1, reclaimedBytes: 5000 });
    expect(files.get("_ignore/assets/pics/existing.jpg")?.byteLength).toBe(0);
  });

  it("enforces global LRU cache limit across multiple rules while protecting active/just-hydrated files", async () => {
    const ruleA: FolderRule = {
      id: "a",
      provider: "webdav",
      localFolder: "_ignore/a",
      remoteBaseUrl: "https://example.com/a",
      enabled: true,
      useBasicAuth: false,
      customHeaders: {},
    };
    const ruleB: FolderRule = {
      id: "b",
      provider: "webdav",
      localFolder: "_ignore/b",
      remoteBaseUrl: "https://example.com/b",
      enabled: true,
      useBasicAuth: false,
      customHeaders: {},
    };
    const ruleDisabled: FolderRule = {
      id: "c",
      provider: "webdav",
      localFolder: "_ignore/c",
      remoteBaseUrl: "https://example.com/c",
      enabled: false,
      useBasicAuth: false,
      customHeaders: {},
    };

    const f1 = new TFile("_ignore/a/old.jpg", 4000, 1000);
    const f2 = new TFile("_ignore/b/mid.jpg", 4000, 2000);
    const f3 = new TFile("_ignore/a/touched.jpg", 4000, 500); // older mtime, but recently accessed!
    const f4 = new TFile("_ignore/b/just-hydrated.jpg", 5000, 3000); // protected
    const fLocalOnly = new TFile("_ignore/a/offline-added.jpg", 20000, 50); // unmanaged local-only!
    const fModified = new TFile("_ignore/b/edited-locally.jpg", 4500, 9999); // mtime/size drifted from managed!
    const fDisabled = new TFile("_ignore/c/untouched.jpg", 9000, 100);

    const allFiles = [f1, f2, f3, f4, fLocalOnly, fModified, fDisabled];
    const vault = {
      getFiles: () => allFiles,
      async modifyBinary(file: TFile, buf: ArrayBuffer) {
        file.stat.size = buf.byteLength;
      },
    } as unknown as Vault;

    const rules = [ruleA, ruleB, ruleDisabled];
    const exts = ["jpg"];

    const managedEntries = new Map<string, LruManagedEntry>([
      [
        f1.path,
        {
          accessedAt: 1000,
          size: f1.stat.size,
          mtime: f1.stat.mtime,
          remoteUrl: "https://example.com/a/old.jpg",
          remoteVersion: "etag:f1",
        },
      ],
      [
        f2.path,
        {
          accessedAt: 2000,
          size: f2.stat.size,
          mtime: f2.stat.mtime,
          remoteUrl: "https://example.com/b/mid.jpg",
          remoteVersion: "etag:f2",
        },
      ],
      [
        f3.path,
        {
          accessedAt: 9999,
          size: f3.stat.size,
          mtime: f3.stat.mtime,
          remoteUrl: "https://example.com/a/touched.jpg",
          remoteVersion: "etag:f3",
        },
      ],
      [
        f4.path,
        {
          accessedAt: 3000,
          size: f4.stat.size,
          mtime: f4.stat.mtime,
          remoteUrl: "https://example.com/b/just-hydrated.jpg",
          remoteVersion: "etag:f4",
        },
      ],
      [
        fModified.path,
        {
          accessedAt: 100,
          size: 4000, // stale size (local file was edited to 4500)
          mtime: 100,
          remoteUrl: "https://example.com/b/edited-locally.jpg",
          remoteVersion: "etag:fm",
        },
      ],
    ]);

    // Managed usage excludes disabled rules, unmanaged local-only files, and locally modified files
    expect(
      getCacheUsage(vault, rules, exts, undefined, managedEntries),
    ).toEqual({
      hydratedFiles: 4,
      totalBytes: 17000,
    });

    // Limit 0 = unlimited -> evicts nothing
    const noEvict = await enforceLocalCacheLimit(
      vault,
      rules,
      exts,
      0,
      managedEntries,
      new Set(),
    );
    expect(noEvict).toEqual({ dehydratedFiles: 0, reclaimedBytes: 0 });

    // Limit 10,000 bytes: managed total is 17,000 (20,000-byte local-only & 4,500-byte modified excluded!)
    // -> needs to free >= 7,000 bytes (2 x 4,000 = 8,000).
    // Order by LRU: f1 (1000) -> f2 (2000) -> f3 (accessedAt=9999); f4 is protected!
    const protectedSet = new Set<string>([f4.path]);

    const evicted = await enforceLocalCacheLimit(
      vault,
      rules,
      exts,
      10000,
      managedEntries,
      protectedSet,
    );
    expect(evicted).toEqual({ dehydratedFiles: 2, reclaimedBytes: 8000 });
    expect(f1.stat.size).toBe(0);
    expect(f2.stat.size).toBe(0);
    expect(f3.stat.size).toBe(4000); // kept because recently accessed!
    expect(f4.stat.size).toBe(5000); // kept because protected!
    expect(fLocalOnly.stat.size).toBe(20000); // unmanaged local-only untouched!
    expect(fModified.stat.size).toBe(4500); // locally modified file untouched!
    expect(fDisabled.stat.size).toBe(9000); // disabled rule untouched
  });

  it("deletes stale 0-byte placeholders directly, keeps local-only non-empty files untouched with callback, and preserves nested-rule/protected/non-allowed files", async () => {
    const childRule: FolderRule = {
      id: "r-child",
      provider: "webdav",
      localFolder: "_ignore/assets/private",
      remoteBaseUrl: "https://example.com/dav/private",
      enabled: true,
      useBasicAuth: false,
      customHeaders: {},
    };

    const tfiles = new Map<string, TFile>([
      ["_ignore/assets/keep.jpg", new TFile("_ignore/assets/keep.jpg", 2048)],
      [
        "_ignore/assets/stale-placeholder.png",
        new TFile("_ignore/assets/stale-placeholder.png", 0),
      ],
      [
        "_ignore/assets/local-only.jpg",
        new TFile("_ignore/assets/local-only.jpg", 4096),
      ],
      [
        "_ignore/assets/hydrating.png",
        new TFile("_ignore/assets/hydrating.png", 0),
      ],
      [
        "_ignore/assets/notes.md",
        new TFile("_ignore/assets/notes.md", 512),
      ],
      [
        "_ignore/assets/private/secret.png",
        new TFile("_ignore/assets/private/secret.png", 0),
      ],
    ]);

    const deletedPaths: string[] = [];
    const localOnlyPaths: string[] = [];

    const vault = {
      adapter: {
        async exists(p: string) {
          return tfiles.has(p) || p === "_ignore" || p === "_ignore/assets";
        },
        async mkdir() {},
      },
      async createFolder() {},
      async createBinary(p: string, buf: ArrayBuffer) {
        tfiles.set(p, new TFile(p, buf.byteLength));
      },
      async delete(file: TFile) {
        deletedPaths.push(file.path);
        tfiles.delete(file.path);
      },
      getFiles() {
        return Array.from(tfiles.values());
      },
    } as unknown as Vault;

    const requestFn = async (): Promise<RequestUrlResponse> => ({
      status: 207,
      headers: {},
      text: `
        <D:multistatus xmlns:D="DAV:">
          <D:response><D:href>/dav/assets/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
          <D:response><D:href>/dav/assets/keep.jpg</D:href><D:propstat><D:prop><D:resourcetype/></D:prop></D:propstat></D:response>
        </D:multistatus>`,
      arrayBuffer: new ArrayBuffer(0),
      json: null,
    });

    const summary = await syncPlaceholdersForRule(
      vault,
      sampleRule,
      ["jpg", "png"],
      {
        fileManager: {
          trashFile: async (file) => {
            await vault.delete(file);
            return true;
          },
        },
        requestFn,
        secrets: sampleSecrets,
        allRules: [childRule, sampleRule],
        isProtected: (p) => p === "_ignore/assets/hydrating.png",
        onLocalOnlyFile: (p) => localOnlyPaths.push(p),
      },
    );

    expect(summary.errors).toEqual([]);
    expect(summary.removedPlaceholders).toBe(1);
    expect(summary.localOnlyFiles).toBe(1);
    expect(deletedPaths).toEqual(["_ignore/assets/stale-placeholder.png"]);
    expect(localOnlyPaths).toEqual(["_ignore/assets/local-only.jpg"]);

    // Local-only non-empty file and preserved files remain intact
    expect(tfiles.has("_ignore/assets/local-only.jpg")).toBe(true);
    expect(tfiles.has("_ignore/assets/keep.jpg")).toBe(true);
    expect(tfiles.has("_ignore/assets/hydrating.png")).toBe(true);
    expect(tfiles.has("_ignore/assets/notes.md")).toBe(true);
    expect(tfiles.has("_ignore/assets/private/secret.png")).toBe(true);
  });

  it("syncs ./assets subfolder rules as a vault mirror, skips non-matching remote paths and higher-priority fixed rules", async () => {
    const fixedRule: FolderRule = {
      id: "r-fixed",
      provider: "webdav",
      localFolder: "_ignore/assets",
      remoteBaseUrl: "https://folder.example.com/assets",
      enabled: true,
      useBasicAuth: false,
      customHeaders: {},
    };
    const subfolderRule: FolderRule = {
      id: "r-sub",
      provider: "webdav",
      localFolder: "./assets",
      remoteBaseUrl: "https://subfolder.example.com/vault",
      enabled: true,
      useBasicAuth: false,
      customHeaders: {},
    };

    const tfiles = new Map<string, TFile>([
      [
        "projects/alpha/assets/stale.png",
        new TFile("projects/alpha/assets/stale.png", 0),
      ],
      [
        "same-folder/unmanaged.png",
        new TFile("same-folder/unmanaged.png", 0),
      ],
      [
        "_ignore/assets/owned-by-fixed.png",
        new TFile("_ignore/assets/owned-by-fixed.png", 0),
      ],
    ]);
    const folders = new Set<string>(["projects", "projects/alpha", "projects/alpha/assets"]);
    const deletedPaths: string[] = [];

    const vault = {
      adapter: {
        async exists(p: string) {
          return tfiles.has(p) || folders.has(p);
        },
        async mkdir(p: string) {
          folders.add(p);
        },
      },
      async createFolder(p: string) {
        folders.add(p);
      },
      async createBinary(p: string, buf: ArrayBuffer) {
        tfiles.set(p, new TFile(p, buf.byteLength));
      },
      async delete(file: TFile) {
        deletedPaths.push(file.path);
        tfiles.delete(file.path);
      },
      getFiles() {
        return Array.from(tfiles.values());
      },
    } as unknown as Vault;

    const responses: Record<string, string> = {
      "https://subfolder.example.com/vault/": `
        <D:multistatus xmlns:D="DAV:">
          <D:response><D:href>/vault/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
          <D:response><D:href>/vault/root-outside.png</D:href><D:propstat><D:prop><D:resourcetype/></D:prop></D:propstat></D:response>
          <D:response><D:href>/vault/assets/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
          <D:response><D:href>/vault/projects/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
          <D:response><D:href>/vault/_ignore/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
        </D:multistatus>`,
      "https://subfolder.example.com/vault/assets/": `
        <D:multistatus xmlns:D="DAV:">
          <D:response><D:href>/vault/assets/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
          <D:response><D:href>/vault/assets/root-sub.jpg</D:href><D:propstat><D:prop><D:resourcetype/></D:prop></D:propstat></D:response>
        </D:multistatus>`,
      "https://subfolder.example.com/vault/projects/": `
        <D:multistatus xmlns:D="DAV:">
          <D:response><D:href>/vault/projects/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
          <D:response><D:href>/vault/projects/alpha/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
        </D:multistatus>`,
      "https://subfolder.example.com/vault/projects/alpha/": `
        <D:multistatus xmlns:D="DAV:">
          <D:response><D:href>/vault/projects/alpha/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
          <D:response><D:href>/vault/projects/alpha/assets/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
        </D:multistatus>`,
      "https://subfolder.example.com/vault/projects/alpha/assets/": `
        <D:multistatus xmlns:D="DAV:">
          <D:response><D:href>/vault/projects/alpha/assets/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
          <D:response><D:href>/vault/projects/alpha/assets/banner.png</D:href><D:propstat><D:prop><D:resourcetype/></D:prop></D:propstat></D:response>
        </D:multistatus>`,
      "https://subfolder.example.com/vault/_ignore/": `
        <D:multistatus xmlns:D="DAV:">
          <D:response><D:href>/vault/_ignore/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
          <D:response><D:href>/vault/_ignore/assets/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
        </D:multistatus>`,
      "https://subfolder.example.com/vault/_ignore/assets/": `
        <D:multistatus xmlns:D="DAV:">
          <D:response><D:href>/vault/_ignore/assets/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
          <D:response><D:href>/vault/_ignore/assets/shadowed-on-remote.png</D:href><D:propstat><D:prop><D:resourcetype/></D:prop></D:propstat></D:response>
        </D:multistatus>`,
    };

    const requestFn = async (req: { url: string }): Promise<RequestUrlResponse> => ({
      status: 207,
      headers: {},
      text: responses[req.url] ?? "",
      arrayBuffer: new ArrayBuffer(0),
      json: null,
    });

    const summary = await syncPlaceholdersForRule(
      vault,
      subfolderRule,
      ["jpg", "png"],
      {
        fileManager: {
          trashFile: async (file) => {
            await vault.delete(file);
            return true;
          },
        },
        requestFn,
        allRules: [fixedRule, subfolderRule],
      },
    );

    expect(summary.errors).toEqual([]);
    expect(summary.remoteMatchedFiles).toBe(2);
    expect(summary.created).toBe(2);
    expect(summary.removedPlaceholders).toBe(1);
    expect(tfiles.has("assets/root-sub.jpg")).toBe(true);
    expect(tfiles.has("projects/alpha/assets/banner.png")).toBe(true);
    // Remote file outside ./assets is ignored
    expect(tfiles.has("root-outside.png")).toBe(false);
    // Remote file owned by earlier fixed rule _ignore/assets is ignored
    expect(tfiles.has("_ignore/assets/shadowed-on-remote.png")).toBe(false);
    // Stale 0-byte inside ./assets is removed, while files outside or owned by fixed rule are untouched
    expect(deletedPaths).toEqual(["projects/alpha/assets/stale.png"]);
    expect(tfiles.has("same-folder/unmanaged.png")).toBe(true);
    expect(tfiles.has("_ignore/assets/owned-by-fixed.png")).toBe(true);
  });

  it("skips all local cleanup if any remote PROPFIND fails", async () => {
    const tfiles = new Map<string, TFile>([
      [
        "_ignore/assets/sub/still-exists.png",
        new TFile("_ignore/assets/sub/still-exists.png", 0),
      ],
      [
        "_ignore/assets/root-orphan.jpg",
        new TFile("_ignore/assets/root-orphan.jpg", 1024),
      ],
    ]);

    const deletedPaths: string[] = [];
    const localOnlyPaths: string[] = [];

    const vault = {
      adapter: {
        async exists(p: string) {
          return tfiles.has(p);
        },
        async mkdir() {},
      },
      async createFolder() {},
      async createBinary() {},
      async delete(file: TFile) {
        deletedPaths.push(file.path);
        tfiles.delete(file.path);
      },
      getFiles() {
        return Array.from(tfiles.values());
      },
    } as unknown as Vault;

    const requestFn = async (
      req: RequestUrlParam,
    ): Promise<RequestUrlResponse> => {
      if (req.url.endsWith("/assets/")) {
        return {
          status: 207,
          headers: {},
          text: `
            <D:multistatus xmlns:D="DAV:">
              <D:response><D:href>/dav/assets/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
              <D:response><D:href>/dav/assets/sub/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
            </D:multistatus>`,
          arrayBuffer: new ArrayBuffer(0),
          json: null,
        };
      }
      return {
        status: 503,
        headers: {},
        text: "Service Unavailable",
        arrayBuffer: new ArrayBuffer(0),
        json: null,
      };
    };

    const summary = await syncPlaceholdersForRule(
      vault,
      sampleRule,
      ["jpg", "png"],
      {
        fileManager: {
          trashFile: async (file) => {
            await vault.delete(file);
            return true;
          },
        },
        requestFn,
        secrets: sampleSecrets,
        retryDelayBaseMs: 0,
        onLocalOnlyFile: (path) => {
          localOnlyPaths.push(path);
        },
      },
    );

    expect(summary.errors.length).toBe(1);
    expect(summary.removedPlaceholders).toBe(0);
    expect(summary.localOnlyFiles).toBe(0);
    expect(deletedPaths).toEqual([]);
    expect(localOnlyPaths).toEqual([]);
    expect(tfiles.size).toBe(2);
  });

  it("dehydrateRuleFolder skips protected/pending files and continues when a single file fails", async () => {
    const pendingFile = new TFile("_ignore/assets/pending.jpg", 3000);
    const lockedFile = new TFile("_ignore/assets/locked.jpg", 4000);
    const normalFile = new TFile("_ignore/assets/normal.jpg", 5000);
    const allFiles = [pendingFile, lockedFile, normalFile];

    const logged: string[] = [];
    const vault = {
      getFiles: () => allFiles,
      async modifyBinary(file: TFile, buf: ArrayBuffer) {
        if (file.path === lockedFile.path) {
          throw new Error("EPERM: locked");
        }
        file.stat.size = buf.byteLength;
      },
    } as unknown as Vault;

    const summary = await dehydrateFiles(
      vault,
      vault.getFiles(),
      [sampleRule],
      ["jpg"],
      {
        isProtected: (p) => p === pendingFile.path,
        log: (msg) => logged.push(msg),
      },
    );

    expect(summary).toEqual({ dehydratedFiles: 1, reclaimedBytes: 5000 });
    expect(pendingFile.stat.size).toBe(3000);
    expect(lockedFile.stat.size).toBe(4000);
    expect(normalFile.stat.size).toBe(0);
    expect(logged.length).toBe(1);
  });

  it("previewDehydrateCandidates and dehydrateRuleFolder separate managed cache from unmanaged local files", async () => {
    const managedFile = new TFile("_ignore/assets/managed.jpg", 4000, 100);
    const modifiedManaged = new TFile("_ignore/assets/modified.jpg", 4500, 200);
    const unmanagedFile = new TFile("_ignore/assets/local-only.jpg", 3000, 300);
    const pendingFile = new TFile("_ignore/assets/pending.jpg", 2000, 400);
    const allFiles = [managedFile, modifiedManaged, unmanagedFile, pendingFile];

    const managedEntries = new Map<string, LruManagedEntry>([
      [
        managedFile.path,
        {
          accessedAt: 100,
          size: 4000,
          mtime: 100,
          remoteUrl: "https://example.com/dav/assets/managed.jpg",
          remoteVersion: "etag:managed",
        },
      ],
      [
        modifiedManaged.path,
        {
          accessedAt: 100,
          size: 4000,
          mtime: 100,
          remoteUrl: "https://example.com/dav/assets/modified.jpg",
          remoteVersion: "etag:modified",
        },
      ],
    ]);

    const vault = {
      getFiles: () => allFiles,
      async modifyBinary(file: TFile, buf: ArrayBuffer) {
        file.stat.size = buf.byteLength;
      },
    } as unknown as Vault;

    const preview = previewDehydrateFiles(vault.getFiles(), [sampleRule], ["jpg"], {
      isProtected: (p) => p === pendingFile.path,
      managedEntries,
    });
    expect(preview).toEqual({
      managedFiles: 1,
      managedBytes: 4000,
      unmanagedFiles: 2,
      unmanagedBytes: 7500,
    });

    // Dehydrate with managedEntries only truncates managed cache and always keeps unmanaged/modified/pending files untouched.
    const managedOnly = await dehydrateFiles(
      vault,
      vault.getFiles(),
      [sampleRule],
      ["jpg"],
      {
        isProtected: (p) => p === pendingFile.path,
        managedEntries,
      },
    );
    expect(managedOnly).toEqual({ dehydratedFiles: 1, reclaimedBytes: 4000 });
    expect(managedFile.stat.size).toBe(0);
    expect(modifiedManaged.stat.size).toBe(4500);
    expect(unmanagedFile.stat.size).toBe(3000);
    expect(pendingFile.stat.size).toBe(2000);
  });

  it("enforceLocalCacheLimit re-checks live protection and fingerprint mid-loop and continues after per-file errors", async () => {
    const f1 = new TFile("_ignore/assets/1-fails.jpg", 4000, 100);
    const f2 = new TFile("_ignore/assets/2-ok.jpg", 4000, 200);
    const f3 = new TFile("_ignore/assets/3-becomes-pending.jpg", 4000, 300);
    const f4 = new TFile("_ignore/assets/4-modified-midloop.jpg", 4000, 350);
    const f5 = new TFile("_ignore/assets/5-evicted.jpg", 4000, 400);
    const allFiles = [f1, f2, f3, f4, f5];

    const managedEntries = new Map<string, LruManagedEntry>(
      allFiles.map((f) => [
        f.path,
        {
          accessedAt: f.stat.mtime,
          size: f.stat.size,
          mtime: f.stat.mtime,
          remoteUrl: `https://example.com/dav/assets/${f.name}`,
          remoteVersion: `etag:${f.name}`,
        },
      ]),
    );

    const dynamicPending = new Set<string>();
    const logged: string[] = [];

    const vault = {
      getFiles: () => allFiles,
      async modifyBinary(file: TFile, buf: ArrayBuffer) {
        if (file.path === f1.path) {
          throw new Error("EBUSY");
        }
        if (file.path === f2.path) {
          // Simulate f3 entering pending and f4 getting edited locally while f2 is dehydrating
          dynamicPending.add(f3.path);
          f4.stat.mtime = 9999;
        }
        file.stat.size = buf.byteLength;
      },
    } as unknown as Vault;

    // Total = 20000, limit = 12000 -> must free >= 8000 bytes (2 files)
    const summary = await enforceLocalCacheLimit(
      vault,
      [sampleRule],
      ["jpg"],
      12000,
      managedEntries,
      (p) => dynamicPending.has(p),
      (msg) => logged.push(msg),
    );

    expect(summary).toEqual({ dehydratedFiles: 2, reclaimedBytes: 8000 });
    expect(f1.stat.size).toBe(4000); // failed, did not abort loop
    expect(f2.stat.size).toBe(0); // dehydrated
    expect(f3.stat.size).toBe(4000); // skipped because became pending mid-loop!
    expect(f4.stat.size).toBe(4000); // skipped because locally modified mid-loop!
    expect(f5.stat.size).toBe(0); // dehydrated instead
    expect(logged.length).toBe(1);
  });

  it("never deletes non-empty local-only files while still cleaning stale 0-byte placeholders", async () => {
    const stalePlaceholder = new TFile("_ignore/assets/stale.png", 0);
    const localKeep = new TFile("_ignore/assets/local-only.jpg", 2048);
    const tfiles = new Map<string, TFile>([
      [stalePlaceholder.path, stalePlaceholder],
      [localKeep.path, localKeep],
    ]);

    const deletedPaths: string[] = [];
    const localOnlyPaths: string[] = [];
    const vault = {
      adapter: {
        async exists(p: string) {
          return tfiles.has(p);
        },
        async mkdir() {},
      },
      async createFolder() {},
      async createBinary() {},
      async delete(file: TFile) {
        deletedPaths.push(file.path);
        tfiles.delete(file.path);
      },
      getFiles() {
        return Array.from(tfiles.values());
      },
    } as unknown as Vault;

    const requestFn = async (): Promise<RequestUrlResponse> => ({
      status: 207,
      headers: {},
      text: `
        <D:multistatus xmlns:D="DAV:">
          <D:response><D:href>/dav/assets/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
        </D:multistatus>`,
      arrayBuffer: new ArrayBuffer(0),
      json: null,
    });

    const summary = await syncPlaceholdersForRule(
      vault,
      sampleRule,
      ["jpg", "png"],
      {
        fileManager: {
          trashFile: async (file) => {
            await vault.delete(file);
            return true;
          },
        },
        requestFn,
        secrets: sampleSecrets,
        retryDelayBaseMs: 0,
        onLocalOnlyFile: (path) => localOnlyPaths.push(path),
      },
    );

    expect(summary.removedPlaceholders).toBe(1);
    expect(summary.localOnlyFiles).toBe(1);
    expect(deletedPaths).toEqual([stalePlaceholder.path]);
    expect(localOnlyPaths).toEqual([localKeep.path]);
    expect(tfiles.has(localKeep.path)).toBe(true);
  });

  it("fails closed on empty, malformed, HTML, or non-DAV multistatus XML and ignores foreign extension namespaces", () => {
    expect(() => parsePropfindXml("")).toThrow(/Empty WebDAV PROPFIND/);
    expect(() => parsePropfindXml("   \n  ")).toThrow(/Empty WebDAV PROPFIND/);
    expect(() =>
      parsePropfindXml("<D:multistatus xmlns:D='DAV:'><D:response><D:href>/a"),
    ).toThrow(/Invalid WebDAV PROPFIND/);
    expect(() =>
      parsePropfindXml("<html><body>Login required</body></html>"),
    ).toThrow(/unexpected root <html>/);
    expect(() =>
      parsePropfindXml(
        `<multistatus xmlns="http://example.com/other"><response><href>/a</href></response></multistatus>`,
      ),
    ).toThrow(/unexpected root <multistatus>/);

    // Valid self-closing empty DAV multistatus returns [].
    expect(parsePropfindXml(`<D:multistatus xmlns:D="DAV:"/>`)).toEqual([]);

    // Foreign extension tags (e.g. Nextcloud/OwnCloud <oc:href>) do not collide with DAV <D:href>.
    const withExtensionXml = `<?xml version="1.0" encoding="UTF-8"?>
    <D:multistatus xmlns:D="DAV:" xmlns:oc="http://owncloud.org/ns">
      <D:response>
        <D:href>/dav/assets/pic.png</D:href>
        <oc:href>/should-be-ignored</oc:href>
        <D:propstat>
          <D:prop>
            <D:resourcetype/>
            <D:getcontentlength>4321</D:getcontentlength>
            <oc:getcontentlength>999999</oc:getcontentlength>
          </D:prop>
          <D:status>HTTP/1.1 200 OK</D:status>
        </D:propstat>
      </D:response>
    </D:multistatus>`;
    expect(parsePropfindXml(withExtensionXml)).toEqual([
      {
        href: "/dav/assets/pic.png",
        isCollection: false,
        contentLength: 4321,
      },
    ]);
  });

  it("never deletes local placeholders or files when WebDAV PROPFIND returns malformed XML or HTML", async () => {
    const stalePlaceholder = new TFile("_ignore/assets/keep-placeholder.png", 0);
    const localFile = new TFile("_ignore/assets/keep-local.jpg", 2048);
    const tfiles = new Map<string, TFile>([
      [stalePlaceholder.path, stalePlaceholder],
      [localFile.path, localFile],
    ]);

    let deleteCalls = 0;
    const vault = {
      adapter: {
        async exists(p: string) {
          return tfiles.has(p);
        },
        async mkdir() {},
      },
      async createFolder() {},
      async createBinary() {},
      async delete() {
        deleteCalls++;
      },
      getFiles() {
        return Array.from(tfiles.values());
      },
    } as unknown as Vault;

    for (const badResponse of [
      { status: 207, text: "<D:multistatus xmlns:D='DAV:'><D:response>" },
      { status: 207, text: "" },
      { status: 200, text: "<html><body>Sign in</body></html>" },
    ]) {
      const summary = await syncPlaceholdersForRule(
        vault,
        sampleRule,
        ["jpg", "png"],
        {
          requestFn: async () => ({
            status: badResponse.status,
            headers: {},
            text: badResponse.text,
            arrayBuffer: new ArrayBuffer(0),
            json: null,
          }),
          secrets: sampleSecrets,
          onLocalOnlyFile: () => {
            throw new Error("must not report local-only on malformed XML");
          },
        },
      );

      expect(summary.errors.length).toBeGreaterThan(0);
      expect(summary.scannedDirs).toBe(0);
      expect(summary.removedPlaceholders).toBe(0);
      expect(summary.localOnlyFiles).toBe(0);
      expect(deleteCalls).toBe(0);
      expect(tfiles.has(stalePlaceholder.path)).toBe(true);
      expect(tfiles.has(localFile.path)).toBe(true);
    }
  });

  it("queries single object via PROPFIND Depth: 0 and shallow-lists directory via Depth: 1", async () => {
    const missing = await webDavProvider.statObject(sampleRule, "pics/new.jpg", {
      secrets: sampleSecrets,
      retryDelayBaseMs: 0,
      requestFn: async (req) => {
        expect(req.method).toBe("PROPFIND");
        expect(req.headers?.Depth).toBe("0");
        return {
          status: 404,
          headers: {},
          text: "Not Found",
          arrayBuffer: new ArrayBuffer(0),
          json: null,
        };
      },
    });
    expect(missing).toEqual({ exists: false });

    const existing = await webDavProvider.statObject(sampleRule, "pics/a.jpg", {
      secrets: sampleSecrets,
      retryDelayBaseMs: 0,
      requestFn: async (req) => {
        expect(req.method).toBe("PROPFIND");
        expect(req.headers?.Depth).toBe("0");
        return {
          status: 207,
          headers: {},
          text: `<?xml version="1.0" encoding="UTF-8"?>
            <D:multistatus xmlns:D="DAV:">
              <D:response>
                <D:href>/dav/assets/pics/a.jpg</D:href>
                <D:propstat>
                  <D:prop>
                    <D:resourcetype/>
                    <D:getcontentlength>504983</D:getcontentlength>
                    <D:getetag>"abc-123"</D:getetag>
                  </D:prop>
                  <D:status>HTTP/1.1 200 OK</D:status>
                </D:propstat>
              </D:response>
            </D:multistatus>`,
          arrayBuffer: new ArrayBuffer(0),
          json: null,
        };
      },
    });
    expect(existing).toEqual({
      exists: true,
      contentLength: 504983,
      etag: '"abc-123"',
    });

    // listDirectory: 404 -> empty Map
    const missingDir = await webDavProvider.listDirectory(sampleRule, "pics/new-sub", {
      secrets: sampleSecrets,
      retryDelayBaseMs: 0,
      requestFn: async (req) => {
        expect(req.method).toBe("PROPFIND");
        expect(req.headers?.Depth).toBe("1");
        return {
          status: 404,
          headers: {},
          text: "Not Found",
          arrayBuffer: new ArrayBuffer(0),
          json: null,
        };
      },
    });
    expect(missingDir.size).toBe(0);

    // listDirectory: returns only direct non-collection children
    const dirMap = await webDavProvider.listDirectory(sampleRule, "pics", {
      secrets: sampleSecrets,
      retryDelayBaseMs: 0,
      requestFn: async () => ({
        status: 207,
        headers: {},
        text: `<?xml version="1.0" encoding="UTF-8"?>
          <D:multistatus xmlns:D="DAV:">
            <D:response>
              <D:href>/dav/assets/pics/</D:href>
              <D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat>
            </D:response>
            <D:response>
              <D:href>/dav/assets/pics/sub/</D:href>
              <D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat>
            </D:response>
            <D:response>
              <D:href>/dav/assets/pics/direct.jpg</D:href>
              <D:propstat><D:prop><D:resourcetype/><D:getcontentlength>321</D:getcontentlength><D:getetag>"e1"</D:getetag></D:prop></D:propstat>
            </D:response>
            <D:response>
              <D:href>/dav/assets/pics/sub/nested.jpg</D:href>
              <D:propstat><D:prop><D:resourcetype/><D:getcontentlength>999</D:getcontentlength></D:prop></D:propstat>
            </D:response>
          </D:multistatus>`,
        arrayBuffer: new ArrayBuffer(0),
        json: null,
      }),
    });
    expect(Array.from(dirMap.entries())).toEqual([
      ["pics/direct.jpg", { exists: true, contentLength: 321, etag: '"e1"' }],
    ]);
  });

  it("retries transient 503 errors during WebDAV list()", async () => {
    let attempts = 0;
    const result = await webDavProvider.list(sampleRule, {
      extensions: ["jpg"],
      secrets: sampleSecrets,
      isCancelled: () => false,
      log: () => {},
      retryDelayBaseMs: 0,
      requestFn: async () => {
        attempts++;
        if (attempts === 1) {
          return {
            status: 503,
            headers: {},
            text: "Transient 503",
            arrayBuffer: new ArrayBuffer(0),
            json: null,
          };
        }
        return {
          status: 207,
          headers: {},
          text: `<?xml version="1.0" encoding="UTF-8"?>
            <D:multistatus xmlns:D="DAV:">
              <D:response><D:href>/dav/assets/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
              <D:response><D:href>/dav/assets/ok.jpg</D:href><D:propstat><D:prop><D:resourcetype/><D:getcontentlength>123</D:getcontentlength></D:prop></D:propstat></D:response>
            </D:multistatus>`,
          arrayBuffer: new ArrayBuffer(0),
          json: null,
        };
      },
    });
    expect(attempts).toBe(2);
    expect(result.complete).toBe(true);
    expect(result.entries).toEqual([{ relativePath: "ok.jpg", size: 123 }]);
  });
});
