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

const sampleRule: FolderRule = {
  id: "r1",
  localFolder: "_ignore/assets",
  remoteBaseUrl: "https://example.com/dav/assets",
  enabled: true,
  authType: "basic",
  username: "test",
  password: "secret",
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
      authType: "none",
    };
    const ruleB: FolderRule = {
      id: "b",
      localFolder: "_ignore/b",
      remoteBaseUrl: "https://example.com/b",
      enabled: true,
      authType: "none",
    };
    const ruleDisabled: FolderRule = {
      id: "c",
      localFolder: "_ignore/c",
      remoteBaseUrl: "https://example.com/c",
      enabled: false,
      authType: "none",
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
});
