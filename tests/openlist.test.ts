import { describe, expect, it } from "vitest";
import type { RequestUrlParam, RequestUrlResponse } from "obsidian";
import {
  getProviderForRule,
  redactRuleSecrets,
  resolveRemoteTarget,
} from "../src/providers";
import { createMapSecretResolver } from "../src/core/secrets";
import {
  createDefaultRule,
  getRuleConfigWarning,
  sanitizeSettings,
} from "../src/core/settings";
import type { OpenListRule } from "../src/core/types";
import { openListProvider } from "../src/providers/openlist";
import {
  buildOpenListFullPath,
  buildOpenListObjectUrl,
  normalizeOpenListPath,
} from "../src/providers/openlist/meta";

const TEST_TOKEN = "openlist-secret-token-xyz";
const TEST_FOLDER_PW = "folder-pw-123";

const sampleSecrets = createMapSecretResolver({
  "ol-token": TEST_TOKEN,
  "ol-pw": TEST_FOLDER_PW,
});

const sampleRule: OpenListRule = {
  id: "ol-1",
  provider: "openlist",
  localFolder: "_ignore/assets",
  baseUrl: "https://openlist.example.com",
  remotePath: "/od/Attachments",
  tokenSecretId: "ol-token",
  enabled: true,
  customHeaders: {},
};

function jsonRes(body: unknown, status = 200): RequestUrlResponse {
  const text = JSON.stringify(body);
  const bytes = new TextEncoder().encode(text);
  return {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
    text,
    json: body,
    arrayBuffer: bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ),
  };
}

describe("OpenList rule config & URL helpers", () => {
  it("normalizes paths and builds encoded /d/ download URLs", () => {
    expect(normalizeOpenListPath("")).toBe("/");
    expect(normalizeOpenListPath("od\\Attachments/")).toBe("/od/Attachments");
    expect(buildOpenListFullPath(sampleRule, "sub/pic 1.png")).toBe(
      "/od/Attachments/sub/pic 1.png",
    );
    expect(buildOpenListObjectUrl(sampleRule, "sub/pic 1.png")).toBe(
      "https://openlist.example.com/d/od/Attachments/sub/pic%201.png",
    );

    const rootRule: OpenListRule = { ...sampleRule, remotePath: "/" };
    expect(buildOpenListObjectUrl(rootRule, "a.png")).toBe(
      "https://openlist.example.com/d/a.png",
    );

    const target = resolveRemoteTarget("_ignore/assets/sub/pic.png", [
      sampleRule,
    ]);
    expect(target?.relativePath).toBe("sub/pic.png");
    expect(target?.remoteUrl).toBe(
      "https://openlist.example.com/d/od/Attachments/sub/pic.png",
    );
  });

  it("sanitizes, warns on missing config, and redacts secrets", () => {
    const def = createDefaultRule("openlist", "r-ol") as OpenListRule;
    expect(def.provider).toBe("openlist");
    expect(def.remotePath).toBe("/");
    expect(getRuleConfigWarning(def, sampleSecrets)).toBe(
      "Incomplete rule: please fill in the required (*) fields.",
    );
    expect(getRuleConfigWarning(sampleRule, sampleSecrets)).toBeNull();
    expect(
      getRuleConfigWarning(sampleRule, createMapSecretResolver({})),
    ).toBe(
      "Incomplete rule: please fill in the required (*) fields.",
    );

    const sanitized = sanitizeSettings({
      rules: [
        {
          id: "ol-2",
          provider: "openlist",
          localFolder: "assets/",
          baseUrl: "http://127.0.0.1:5244///",
          remotePath: "od/vault/",
          tokenSecretId: " ol-token ",
          passwordSecretId: " ol-pw ",
        },
      ],
    });
    expect(sanitized.rules).toHaveLength(1);
    const rule = sanitized.rules[0] as OpenListRule;
    expect(rule.baseUrl).toBe("http://127.0.0.1:5244");
    expect(rule.remotePath).toBe("/od/vault");
    expect(rule.tokenSecretId).toBe("ol-token");
    expect(rule.passwordSecretId).toBe("ol-pw");

    const withPw: OpenListRule = { ...sampleRule, passwordSecretId: "ol-pw" };
    expect(
      redactRuleSecrets(
        `leak ${TEST_TOKEN} and ${TEST_FOLDER_PW}`,
        withPw,
        sampleSecrets,
      ),
    ).toBe("leak [REDACTED] and [REDACTED]");
    expect(getProviderForRule(sampleRule)).toBe(openListProvider);
  });
});

describe("OpenListProvider", () => {
  it("sends raw token on /api/* and omits auto Authorization on /d/*", async () => {
    const apiReq = await openListProvider.prepareRequest(
      { ...sampleRule, customHeaders: { "X-Custom": "1" } },
      {
        url: "https://openlist.example.com/api/fs/list",
        method: "POST",
        headers: {},
      },
      sampleSecrets,
    );
    expect(apiReq.headers.Authorization).toBe(TEST_TOKEN);
    expect(apiReq.headers["X-Custom"]).toBe("1");

    const dlReq = await openListProvider.prepareRequest(
      { ...sampleRule, customHeaders: { "X-Custom": "1" } },
      {
        url: "https://openlist.example.com/d/od/Attachments/a.png",
        method: "GET",
        headers: { Range: "bytes=0-10" },
      },
      sampleSecrets,
    );
    expect(dlReq.headers.Authorization).toBeUndefined();
    expect(dlReq.headers.Range).toBe("bytes=0-10");
    expect(dlReq.headers["X-Custom"]).toBe("1");
  });

  it("handles statObject via /api/fs/get including HTTP 200 error envelopes", async () => {
    const requestFn = async (req: RequestUrlParam) => {
      const body = JSON.parse(new TextDecoder().decode(req.body as ArrayBuffer));
      expect(req.url).toBe("https://openlist.example.com/api/fs/get");
      expect(req.headers?.Authorization).toBe(TEST_TOKEN);
      if (body.path === "/od/Attachments/a.png") {
        return jsonRes({
          code: 200,
          message: "success",
          data: {
            name: "a.png",
            size: 1234,
            is_dir: false,
            modified: "2026-12-28T01:00:00Z",
          },
        });
      }
      if (body.path === "/od/Attachments/folder") {
        return jsonRes({
          code: 200,
          message: "success",
          data: { name: "folder", size: 0, is_dir: true },
        });
      }
      if (body.path === "/od/Attachments/missing.png") {
        return jsonRes({
          code: 500,
          message: "failed to get obj: object not found",
          data: null,
        });
      }
      return jsonRes({
        code: 500,
        message: `failed get storage: storage not found; rawPath: ${body.path}`,
        data: null,
      });
    };

    const found = await openListProvider.statObject(sampleRule, "a.png", {
      requestFn,
      secrets: sampleSecrets,
    });
    expect(found).toEqual({
      exists: true,
      contentLength: 1234,
      lastModified: "2026-12-28T01:00:00Z",
    });

    const dirStat = await openListProvider.statObject(sampleRule, "folder", {
      requestFn,
      secrets: sampleSecrets,
    });
    expect(dirStat).toEqual({ exists: false });

    const missing = await openListProvider.statObject(
      sampleRule,
      "missing.png",
      { requestFn, secrets: sampleSecrets },
    );
    expect(missing).toEqual({ exists: false });

    await expect(
      openListProvider.statObject(sampleRule, "bad-mount.png", {
        requestFn,
        secrets: sampleSecrets,
      }),
    ).rejects.toThrow(/storage not found/);
  });

  it("lists recursively with refresh: false, pagination, and fail-closed errors", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const requestFn = async (req: RequestUrlParam) => {
      const body = JSON.parse(new TextDecoder().decode(req.body as ArrayBuffer));
      requests.push(body);
      if (body.path === "/od/Attachments" && body.page === 1) {
        return jsonRes({
          code: 200,
          message: "success",
          data: {
            total: 3,
            content: [
              { name: "one.png", size: 10, is_dir: false, modified: "t1" },
              { name: "notes.md", size: 5, is_dir: false },
            ],
          },
        });
      }
      if (body.path === "/od/Attachments" && body.page === 2) {
        return jsonRes({
          code: 200,
          message: "success",
          data: {
            total: 3,
            content: [{ name: "sub", size: 0, is_dir: true }],
          },
        });
      }
      if (body.path === "/od/Attachments/sub" && body.page === 1) {
        return jsonRes({
          code: 200,
          message: "success",
          data: {
            total: 1,
            content: [
              { name: "two.jpg", size: 20, is_dir: false, modified: "t2" },
            ],
          },
        });
      }
      return jsonRes({ code: 500, message: "unexpected", data: null });
    };

    const res = await openListProvider.list(sampleRule, {
      extensions: ["png", "jpg"],
      requestFn,
      secrets: sampleSecrets,
      isCancelled: () => false,
      log: () => {},
      maxKeysPerPage: 2,
    });
    expect(res.complete).toBe(true);
    expect(res.scannedDirs).toBe(2);
    expect(res.entries).toEqual([
      { relativePath: "one.png", size: 10, lastModified: "t1" },
      { relativePath: "sub/two.jpg", size: 20, lastModified: "t2" },
    ]);
    expect(requests.every((r) => r.refresh === false)).toBe(true);

    // listDirectory returns null when maxPages is exceeded
    const truncated = await openListProvider.listDirectory(sampleRule, "", {
      requestFn,
      secrets: sampleSecrets,
      isCancelled: () => false,
      maxKeysPerPage: 2,
      maxPages: 1,
    });
    expect(truncated).toBeNull();

    // Missing root fails listDirectory loudly
    await expect(
      openListProvider.listDirectory(sampleRule, "", {
        requestFn: async () =>
          jsonRes({ code: 500, message: "object not found", data: null }),
        secrets: sampleSecrets,
      }),
    ).rejects.toThrow(/was not found/);

    // Missing subfolder returns empty Map
    const emptySub = await openListProvider.listDirectory(sampleRule, "sub", {
      requestFn: async () =>
        jsonRes({ code: 500, message: "object not found", data: null }),
      secrets: sampleSecrets,
    });
    expect(emptySub?.size).toBe(0);

    // HTTP 200 with code: 401 fails closed
    const unauthorized = await openListProvider.list(sampleRule, {
      extensions: ["png"],
      requestFn: async () =>
        jsonRes({ code: 401, message: "token is invalidated", data: null }),
      secrets: sampleSecrets,
      isCancelled: () => false,
      log: () => {},
    });
    expect(unauthorized.complete).toBe(false);
    expect(unauthorized.errors[0]).toContain("401");
  });

  it("uploads via PUT /api/fs/put and falls back when multipart is disabled", async () => {
    const calls: string[] = [];
    const payload = new Uint8Array([1, 2, 3, 4]).buffer;

    const requestFn = async (req: RequestUrlParam) => {
      calls.push(`${req.method} ${new URL(req.url).pathname}`);
      if (req.url.endsWith("/api/fs/multipart/init")) {
        return jsonRes({
          code: 403,
          message: "multipart upload is disabled",
          data: null,
        });
      }
      expect(req.headers?.["File-Path"]).toBe(
        encodeURIComponent("/od/Attachments/dir/a b.png"),
      );
      expect(req.headers?.["As-Task"]).toBe("false");
      return jsonRes({ code: 200, message: "success", data: null });
    };

    const res = await openListProvider.putObject(
      sampleRule,
      "dir/a b.png",
      payload,
      {
        requestFn,
        secrets: sampleSecrets,
        multipart: { chunkSizeBytes: 2, chunkConcurrency: 2 },
      },
    );
    expect(res.remoteVersion).toBe("size:4");
    expect(calls).toEqual([
      "POST /api/fs/multipart/init",
      "PUT /api/fs/put",
    ]);
  });

  it("uploads via multipart/init -> concurrent chunks -> complete and aborts on failure", async () => {
    const size = 2 * 1024 * 1024 + 500;
    const body = new Uint8Array(size).fill(0x55).buffer;
    const chunkIndices: number[] = [];
    let completed = false;

    const okRequestFn = async (req: RequestUrlParam) => {
      const path = new URL(req.url).pathname;
      if (path === "/api/fs/multipart/init") {
        expect(req.headers?.["X-File-Size"]).toBe(String(size));
        expect(req.headers?.["X-Chunk-Size"]).toBe(String(1024 * 1024));
        return jsonRes({
          code: 200,
          message: "success",
          data: {
            upload_id: "uid-1",
            state: "receiving",
            chunk_size: 1024 * 1024,
            total_chunks: 3,
          },
        });
      }
      if (path === "/api/fs/multipart/chunk") {
        expect(req.headers?.["X-Upload-Id"]).toBe("uid-1");
        chunkIndices.push(Number(req.headers?.["X-Chunk-Index"]));
        return jsonRes({
          code: 200,
          message: "success",
          data: { upload_id: "uid-1", state: "receiving" },
        });
      }
      if (path === "/api/fs/multipart/complete") {
        expect(req.headers?.["X-Upload-Id"]).toBe("uid-1");
        completed = true;
        return jsonRes({
          code: 200,
          message: "success",
          data: { upload_id: "uid-1", state: "completed" },
        });
      }
      return jsonRes({ code: 500, message: "unexpected", data: null });
    };

    const res = await openListProvider.putObject(
      sampleRule,
      "big.mp4",
      body,
      {
        requestFn: okRequestFn,
        secrets: sampleSecrets,
        multipart: { chunkSizeBytes: 1024 * 1024, chunkConcurrency: 2 },
      },
    );
    expect(completed).toBe(true);
    expect(chunkIndices.sort()).toEqual([0, 1, 2]);
    expect(res.remoteVersion).toBe(`size:${size}`);

    // Failure during chunk triggers abort
    let aborted = false;
    const failRequestFn = async (req: RequestUrlParam) => {
      const path = new URL(req.url).pathname;
      if (path === "/api/fs/multipart/init") {
        return jsonRes({
          code: 200,
          message: "success",
          data: {
            upload_id: "uid-fail",
            state: "receiving",
            chunk_size: 1024 * 1024,
            total_chunks: 3,
          },
        });
      }
      if (path === "/api/fs/multipart/chunk") {
        return jsonRes({ code: 500, message: "chunk boom", data: null });
      }
      if (path === "/api/fs/multipart/abort") {
        aborted = req.headers?.["X-Upload-Id"] === "uid-fail";
        return jsonRes({ code: 200, message: "success", data: null });
      }
      return jsonRes({ code: 500, message: "unexpected", data: null });
    };

    await expect(
      openListProvider.putObject(sampleRule, "fail.mp4", body, {
        requestFn: failRequestFn,
        secrets: sampleSecrets,
        multipart: { chunkSizeBytes: 1024 * 1024, chunkConcurrency: 1 },
      }),
    ).rejects.toThrow(/chunk boom/);
    expect(aborted).toBe(true);
  });

  it("groups deleteObjects by parent directory and treats object not found as success", async () => {
    const calls: Array<{ dir: string; names: string[] }> = [];
    const requestFn = async (req: RequestUrlParam) => {
      const payload = JSON.parse(
        new TextDecoder().decode(req.body as ArrayBuffer),
      );
      calls.push(payload);
      if (payload.dir === "/od/Attachments/gone") {
        return jsonRes({ code: 500, message: "object not found", data: null });
      }
      return jsonRes({ code: 200, message: "success", data: null });
    };

    const res = await openListProvider.deleteObjects(
      sampleRule,
      ["a.png", "b.png", "sub/c.jpg", "gone/d.png"],
      { requestFn, secrets: sampleSecrets },
    );
    expect(res.failed).toEqual([]);
    expect(res.deleted.sort()).toEqual([
      "a.png",
      "b.png",
      "gone/d.png",
      "sub/c.jpg",
    ]);
    expect(calls).toEqual([
      { dir: "/od/Attachments", names: ["a.png", "b.png"] },
      { dir: "/od/Attachments/sub", names: ["c.jpg"] },
      { dir: "/od/Attachments/gone", names: ["d.png"] },
    ]);
  });
});
