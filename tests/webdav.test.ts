import { describe, expect, it } from "vitest";
import type { RequestUrlParam, RequestUrlResponse, Vault } from "obsidian";
import { TFile } from "./mocks/obsidian";
import type { FolderRule } from "../src/types";
import {
  dehydrateRuleFolder,
  enforceLocalCacheLimit,
  extractRelativePathFromHref,
  getCacheUsage,
  parsePropfindXml,
  syncPlaceholdersForRule,
} from "../src/webdav";
import { DEFAULT_SETTINGS, sanitizeSettings } from "../src/settings";

const sampleRule: FolderRule = {
  id: "r1",
  localFolder: "_ignore/assets",
  remoteBaseUrl: "https://example.com/dav/assets",
  enabled: true,
  useBasicAuth: true,
  username: "test",
  password: "secret",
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
      { requestFn },
    );

    expect(summary.errors).toEqual([]);
    expect(summary.scannedDirs).toBe(3);
    expect(summary.remoteMatchedFiles).toBe(2);
    expect(summary.created).toBe(1);
    expect(summary.skippedExisting).toBe(1);
    expect(summary.removedPlaceholders).toBe(0);
    expect(summary.removedLocalFiles).toBe(0);

    // Existing hydrated file was NOT overwritten!
    expect(files.get("_ignore/assets/pics/existing.jpg")?.byteLength).toBe(
      5000,
    );
    // New placeholder was created as 0 bytes!
    expect(files.get("_ignore/assets/pics/new pic.png")?.byteLength).toBe(0);
    // Non-whitelisted .sh file was ignored!
    expect(files.has("_ignore/assets/misc/script.sh")).toBe(false);

    // Now test dehydrateRuleFolder -> truncates existing 5000B file back to 0 bytes
    const deh = await dehydrateRuleFolder(vault, sampleRule, ["jpg", "png"]);
    expect(deh).toEqual({ dehydratedFiles: 1, reclaimedBytes: 5000 });
    expect(files.get("_ignore/assets/pics/existing.jpg")?.byteLength).toBe(0);
  });

  it("enforces global LRU cache limit across multiple rules while protecting active/just-hydrated files", async () => {
    const ruleA: FolderRule = {
      id: "a",
      localFolder: "_ignore/a",
      remoteBaseUrl: "https://example.com/a",
      enabled: true,
      useBasicAuth: false,
      customHeaders: {},
    };
    const ruleB: FolderRule = {
      id: "b",
      localFolder: "_ignore/b",
      remoteBaseUrl: "https://example.com/b",
      enabled: true,
      useBasicAuth: false,
      customHeaders: {},
    };
    const ruleDisabled: FolderRule = {
      id: "c",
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
    const fDisabled = new TFile("_ignore/c/untouched.jpg", 9000, 100);

    const allFiles = [f1, f2, f3, f4, fDisabled];
    const vault = {
      getFiles: () => allFiles,
      async modifyBinary(file: TFile, buf: ArrayBuffer) {
        file.stat.size = buf.byteLength;
      },
    } as unknown as Vault;

    const rules = [ruleA, ruleB, ruleDisabled];
    const exts = ["jpg"];

    // Disabled rule is excluded from usage
    expect(getCacheUsage(vault, rules, exts)).toEqual({
      hydratedFiles: 4,
      totalBytes: 17000,
    });

    // Limit 0 = unlimited -> evicts nothing
    const noEvict = await enforceLocalCacheLimit(
      vault,
      rules,
      exts,
      0,
      new Map(),
      new Set(),
    );
    expect(noEvict).toEqual({ dehydratedFiles: 0, reclaimedBytes: 0 });

    // Limit 10,000 bytes: total is 17,000 -> needs to free >= 7,000 bytes (2 x 4,000 = 8,000).
    // Order by LRU: f1 (1000) -> f2 (2000) -> f3 (lastAccessed=9999); f4 is protected!
    const lastAccessed = new Map<string, number>([[f3.path, 9999]]);
    const protectedSet = new Set<string>([f4.path]);

    const evicted = await enforceLocalCacheLimit(
      vault,
      rules,
      exts,
      10000,
      lastAccessed,
      protectedSet,
    );
    expect(evicted).toEqual({ dehydratedFiles: 2, reclaimedBytes: 8000 });
    expect(f1.stat.size).toBe(0);
    expect(f2.stat.size).toBe(0);
    expect(f3.stat.size).toBe(4000); // kept because recently accessed!
    expect(f4.stat.size).toBe(5000); // kept because protected!
    expect(fDisabled.stat.size).toBe(9000); // disabled rule untouched
  });

  it("deletes stale 0-byte placeholders directly, removes local-only non-empty files via trashFile, and preserves nested-rule/protected/non-allowed files", async () => {
    const childRule: FolderRule = {
      id: "r-child",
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
    const trashedPaths: string[] = [];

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
        requestFn,
        allRules: [sampleRule, childRule],
        protectedPaths: new Set(["_ignore/assets/hydrating.png"]),
        trashFile: async (file) => {
          trashedPaths.push(file.path);
          tfiles.delete(file.path);
        },
      },
    );

    expect(summary.errors).toEqual([]);
    expect(summary.removedPlaceholders).toBe(1);
    expect(summary.removedLocalFiles).toBe(1);
    expect(deletedPaths).toEqual(["_ignore/assets/stale-placeholder.png"]);
    expect(trashedPaths).toEqual(["_ignore/assets/local-only.jpg"]);

    // Preserved files remain intact
    expect(tfiles.has("_ignore/assets/keep.jpg")).toBe(true);
    expect(tfiles.has("_ignore/assets/hydrating.png")).toBe(true);
    expect(tfiles.has("_ignore/assets/notes.md")).toBe(true);
    expect(tfiles.has("_ignore/assets/private/secret.png")).toBe(true);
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
    const trashedPaths: string[] = [];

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
        requestFn,
        trashFile: async (file) => {
          trashedPaths.push(file.path);
        },
      },
    );

    expect(summary.errors.length).toBe(1);
    expect(summary.removedPlaceholders).toBe(0);
    expect(summary.removedLocalFiles).toBe(0);
    expect(deletedPaths).toEqual([]);
    expect(trashedPaths).toEqual([]);
    expect(tfiles.size).toBe(2);
  });

  it("falls back to vault.getConfig('trashOption') when trashFile callback is omitted", async () => {
    const runWithOption = async (trashOption: string) => {
      const file = new TFile("_ignore/assets/orphan.jpg", 2048);
      const calls: string[] = [];
      const vault = {
        adapter: {
          async exists() {
            return false;
          },
          async mkdir() {},
        },
        async createFolder() {},
        async createBinary() {},
        getConfig(key: string) {
          return key === "trashOption" ? trashOption : undefined;
        },
        async delete(f: TFile) {
          calls.push(`delete:${f.path}`);
        },
        async trash(f: TFile, system: boolean) {
          calls.push(`trash:${system ? "system" : "local"}:${f.path}`);
        },
        getFiles() {
          return [file];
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

      await syncPlaceholdersForRule(vault, sampleRule, ["jpg"], { requestFn });
      return calls;
    };

    expect(await runWithOption("none")).toEqual([
      "delete:_ignore/assets/orphan.jpg",
    ]);
    expect(await runWithOption("system")).toEqual([
      "trash:system:_ignore/assets/orphan.jpg",
    ]);
    expect(await runWithOption("local")).toEqual([
      "trash:local:_ignore/assets/orphan.jpg",
    ]);
  });

  it("sanitizes autoUpdateDelaySeconds and rule customHeaders bounds", () => {
    expect(DEFAULT_SETTINGS.autoUpdateDelaySeconds).toBe(10);
    expect(sanitizeSettings(null).autoUpdateDelaySeconds).toBe(10);
    expect(sanitizeSettings({ autoUpdateDelaySeconds: 0 }).autoUpdateDelaySeconds).toBe(0);
    expect(sanitizeSettings({ autoUpdateDelaySeconds: -5 }).autoUpdateDelaySeconds).toBe(0);
    expect(sanitizeSettings({ autoUpdateDelaySeconds: 9999 }).autoUpdateDelaySeconds).toBe(3600);

    const sanitized = sanitizeSettings({
      rules: [
        {
          id: "r1",
          localFolder: "/_ignore/assets/",
          remoteBaseUrl: "https://example.com/dav/assets/",
          enabled: true,
          useBasicAuth: true,
          username: "u",
          password: "p",
          customHeaders: {
            " CF-Access-Client-Id ": "id-1",
            "": "drop-me",
            "CF-Access-Client-Secret": "sec-2",
          },
        },
      ],
    });
    expect(sanitized.rules[0].useBasicAuth).toBe(true);
    expect(sanitized.rules[0].customHeaders).toEqual({
      "CF-Access-Client-Id": "id-1",
      "CF-Access-Client-Secret": "sec-2",
    });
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

    const summary = await dehydrateRuleFolder(vault, sampleRule, ["jpg"], {
      isProtected: (p) => p === pendingFile.path,
      log: (msg) => logged.push(msg),
    });

    expect(summary).toEqual({ dehydratedFiles: 1, reclaimedBytes: 5000 });
    expect(pendingFile.stat.size).toBe(3000);
    expect(lockedFile.stat.size).toBe(4000);
    expect(normalFile.stat.size).toBe(0);
    expect(logged.length).toBe(1);
  });

  it("enforceLocalCacheLimit re-checks live protection mid-loop and continues after per-file errors", async () => {
    const f1 = new TFile("_ignore/assets/1-fails.jpg", 4000, 100);
    const f2 = new TFile("_ignore/assets/2-ok.jpg", 4000, 200);
    const f3 = new TFile("_ignore/assets/3-becomes-pending.jpg", 4000, 300);
    const f4 = new TFile("_ignore/assets/4-evicted.jpg", 4000, 400);
    const allFiles = [f1, f2, f3, f4];

    const dynamicPending = new Set<string>();
    const logged: string[] = [];

    const vault = {
      getFiles: () => allFiles,
      async modifyBinary(file: TFile, buf: ArrayBuffer) {
        if (file.path === f1.path) {
          throw new Error("EBUSY");
        }
        if (file.path === f2.path) {
          // Simulate f3 entering pending while f2 is being dehydrated
          dynamicPending.add(f3.path);
        }
        file.stat.size = buf.byteLength;
      },
    } as unknown as Vault;

    // Total = 16000, limit = 8000 -> must free >= 8000 bytes (2 files)
    const summary = await enforceLocalCacheLimit(
      vault,
      [sampleRule],
      ["jpg"],
      8000,
      new Map(),
      (p) => dynamicPending.has(p),
      (msg) => logged.push(msg),
    );

    expect(summary).toEqual({ dehydratedFiles: 2, reclaimedBytes: 8000 });
    expect(f1.stat.size).toBe(4000); // failed, did not abort loop
    expect(f2.stat.size).toBe(0); // dehydrated
    expect(f3.stat.size).toBe(4000); // skipped because became pending mid-loop!
    expect(f4.stat.size).toBe(0); // dehydrated instead
    expect(logged.length).toBe(1);
  });
});
