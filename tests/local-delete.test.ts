import { describe, expect, it } from "vitest";
import type { App, RequestUrlResponse, Vault } from "obsidian";
import { TFile } from "./mocks/obsidian";
import {
  createObsidianLocalDeletePolicy,
  getLocalDeleteMode,
} from "../src/sync/local-delete";
import { syncPlaceholdersForRule } from "../src/sync/placeholder-sync";
import type { WebDavRule } from "../src/types";

const sampleRule: WebDavRule = {
  id: "r1",
  provider: "webdav",
  localFolder: "_ignore/assets",
  remoteBaseUrl: "https://example.com/dav/assets",
  enabled: true,
  useBasicAuth: false,
  customHeaders: {},
};

describe("local delete policy", () => {
  it("resolves Obsidian trashOption into LocalDeleteMode", () => {
    const makeApp = (trashOption: unknown): App =>
      ({
        vault: {
          getConfig: () => trashOption,
        },
      }) as unknown as App;

    expect(getLocalDeleteMode(makeApp("none"))).toBe("permanent");
    expect(getLocalDeleteMode(makeApp("local"))).toBe("obsidian-trash");
    expect(getLocalDeleteMode(makeApp("system"))).toBe("system-trash");
    expect(getLocalDeleteMode(makeApp(undefined))).toBe("system-trash");
  });

  it("omits removeLocalFile in quiet mode and uses app.fileManager.trashFile in manual mode", async () => {
    const deleted: string[] = [];
    const fmTrashed: string[] = [];

    const app = {
      vault: {
        async delete(f: TFile) {
          deleted.push(f.path);
        },
      },
      fileManager: {
        async trashFile(f: TFile) {
          fmTrashed.push(f.path);
          return true;
        },
      },
    } as unknown as App;

    const quietPolicy = createObsidianLocalDeletePolicy(app, {
      pruneLocalFiles: false,
    });
    expect(quietPolicy.removeLocalFile).toBeUndefined();

    const placeholder = new TFile("_ignore/assets/p.png", 0);
    await quietPolicy.deletePlaceholder(placeholder);
    expect(deleted).toEqual(["_ignore/assets/p.png"]);

    const manualPolicy = createObsidianLocalDeletePolicy(app, {
      pruneLocalFiles: true,
    });
    expect(manualPolicy.removeLocalFile).toBeDefined();
    const localFile = new TFile("_ignore/assets/local.jpg", 2048);
    await manualPolicy.removeLocalFile!(localFile);
    expect(fmTrashed).toEqual(["_ignore/assets/local.jpg"]);
  });

  it("never falls back to vault.delete for non-empty local-only files when deletePolicy omits removeLocalFile", async () => {
    const stalePlaceholder = new TFile("_ignore/assets/stale.png", 0);
    const localNonEmpty = new TFile("_ignore/assets/important.jpg", 4096);
    const tfiles = new Map<string, TFile>([
      [stalePlaceholder.path, stalePlaceholder],
      [localNonEmpty.path, localNonEmpty],
    ]);

    const deletedPaths: string[] = [];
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

    const emptyWebdavList = async (): Promise<RequestUrlResponse> => ({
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
        requestFn: emptyWebdavList,
      },
    );

    expect(summary.errors).toEqual([]);
    expect(summary.removedPlaceholders).toBe(1);
    expect(summary.removedLocalFiles).toBe(0);
    expect(deletedPaths).toEqual([stalePlaceholder.path]);
    expect(tfiles.has(localNonEmpty.path)).toBe(true);
  });
});
