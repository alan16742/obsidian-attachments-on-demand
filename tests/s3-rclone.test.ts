import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App, RequestUrlParam, RequestUrlResponse, Vault } from "obsidian";
import { TFile } from "./mocks/obsidian";
import {
  dehydrateFiles,
  downloadAndHydrateFile,
  PlaceholderHydrator,
} from "../src/download";
import { s3Provider } from "../src/providers/s3";
import { createMapSecretResolver } from "../src/core/secrets";
import { DEFAULT_SETTINGS } from "../src/core/settings";
import { syncPlaceholdersForRule } from "../src/download/placeholder-sync";
import type { AttachmentsOnDemandSettings, S3Rule } from "../src/core/types";

async function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Failed to allocate port")));
        return;
      }
      const port = addr.port;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitForPort(port: number, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await new Promise<boolean>((resolve) => {
      const sock = net.connect({ host: "127.0.0.1", port });
      sock.once("connect", () => {
        sock.destroy();
        resolve(true);
      });
      sock.once("error", () => {
        sock.destroy();
        resolve(false);
      });
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for rclone serve s3 on port ${port}`);
}

/**
 * Bridges Obsidian's requestUrl contract to Node's native fetch() so real HTTP
 * requests with exact SigV4 headers hit the local rclone serve s3 process.
 */
async function fetchAsRequestUrl(
  req: RequestUrlParam,
): Promise<RequestUrlResponse> {
  const headersInit: Record<string, string> = { ...(req.headers ?? {}) };
  if (
    req.contentType &&
    !Object.keys(headersInit).some((k) => k.toLowerCase() === "content-type")
  ) {
    headersInit["content-type"] = req.contentType;
  }
  const res = await fetch(req.url, {
    method: req.method ?? "GET",
    headers: headersInit,
    body: req.body as BodyInit | undefined,
  });
  const arrayBuffer = await res.arrayBuffer();
  const headers: Record<string, string> = {};
  res.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  const text = new TextDecoder("utf-8", { fatal: false }).decode(arrayBuffer);
  return {
    status: res.status,
    headers,
    arrayBuffer,
    text,
    json: null,
  };
}

/**
 * Sends an HTTP request directly to 127.0.0.1:port while preserving the URL's
 * virtual-host `Host` header (so virtual-host style works without external DNS).
 */
async function localVhostRequestUrl(
  port: number,
  req: RequestUrlParam,
): Promise<RequestUrlResponse> {
  const parsed = new URL(req.url);
  return new Promise((resolve, reject) => {
    const httpReq = http.request(
      {
        host: "127.0.0.1",
        port,
        method: req.method ?? "GET",
        path: `${parsed.pathname}${parsed.search}`,
        headers: {
          ...req.headers,
          Host: parsed.host,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const buf = Buffer.concat(chunks);
          const arrayBuffer = buf.buffer.slice(
            buf.byteOffset,
            buf.byteOffset + buf.byteLength,
          );
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === "string") headers[k.toLowerCase()] = v;
            else if (Array.isArray(v)) headers[k.toLowerCase()] = v.join(", ");
          }
          resolve({
            status: res.statusCode ?? 0,
            headers,
            arrayBuffer,
            text: buf.toString("utf8"),
            json: null,
          });
        });
      },
    );
    httpReq.on("error", reject);
    httpReq.end();
  });
}

function createMemoryVault(initialFiles: Record<string, Uint8Array> = {}) {
  const files = new Map<string, Uint8Array>(Object.entries(initialFiles));
  const dirs = new Set<string>();
  const tfiles = new Map<string, TFile>();
  let mtime = 1000;

  for (const [p, data] of files.entries()) {
    tfiles.set(p, new TFile(p, data.byteLength, mtime++));
    const slash = p.lastIndexOf("/");
    if (slash > 0) dirs.add(p.slice(0, slash));
  }

  const adapter = {
    async exists(p: string) {
      return files.has(p) || dirs.has(p);
    },
    async mkdir(p: string) {
      dirs.add(p);
    },
    async rmdir(p: string) {
      dirs.delete(p);
    },
    async writeBinary(p: string, data: ArrayBuffer) {
      const bytes = new Uint8Array(data.slice(0));
      files.set(p, bytes);
      const tf = tfiles.get(p);
      if (tf) {
        tf.stat.size = bytes.byteLength;
        tf.stat.mtime = mtime++;
      }
    },
    async appendBinary(p: string, data: ArrayBuffer) {
      const prev = files.get(p) ?? new Uint8Array(0);
      const next = new Uint8Array(prev.byteLength + data.byteLength);
      next.set(prev, 0);
      next.set(new Uint8Array(data), prev.byteLength);
      files.set(p, next);
    },
    async remove(p: string) {
      files.delete(p);
      tfiles.delete(p);
    },
    async rename(oldPath: string, newPath: string) {
      const data = files.get(oldPath);
      if (!data) throw new Error("Source missing");
      files.delete(oldPath);
      files.set(newPath, data);
      tfiles.set(newPath, new TFile(newPath, data.byteLength, mtime++));
    },
    async stat(p: string) {
      const data = files.get(p);
      return data
        ? { type: "file" as const, size: data.byteLength, mtime, ctime: 1000 }
        : null;
    },
    async list(dir: string) {
      const out: string[] = [];
      for (const p of files.keys()) {
        if (p.startsWith(`${dir}/`)) out.push(p);
      }
      return { files: out, folders: [] };
    },
  };

  const vault = {
    adapter,
    async createFolder(p: string) {
      dirs.add(p);
    },
    async createBinary(p: string, buf: ArrayBuffer) {
      const bytes = new Uint8Array(buf);
      files.set(p, bytes);
      tfiles.set(p, new TFile(p, bytes.byteLength, mtime++));
    },
    async modifyBinary(file: TFile, buf: ArrayBuffer) {
      await adapter.writeBinary(file.path, buf);
    },
    async delete(file: TFile) {
      files.delete(file.path);
      tfiles.delete(file.path);
    },
    getAbstractFileByPath(p: string) {
      return tfiles.get(p) ?? null;
    },
    getFiles() {
      return Array.from(tfiles.values());
    },
  } as unknown as Vault;

  const app = {
    vault,
    workspace: {
      iterateAllLeaves() {},
    },
    secretStorage: {
      getSecret: () => null,
      setSecret: () => {},
      listSecrets: () => [],
    },
  } as unknown as App;

  return { app, vault, files, tfiles };
}

const rcloneBin = process.env.RCLONE_BIN || "rclone";
const hasRclone =
  spawnSync(rcloneBin, ["version"], { stdio: "ignore" }).status === 0;

describe.skipIf(!hasRclone)(
  "S3 integration tests against live rclone serve s3",
  () => {
    const accessKeyId = "rclone-test-access-key";
    const secretAccessKey = "rclone-test-secret-key-1234567890";
    const secretId = "rclone-s3-secret";
    const badSecretId = "rclone-s3-bad-secret";
    const s3Secrets = createMapSecretResolver({
      [secretId]: secretAccessKey,
      [badSecretId]: "WRONG_SECRET_KEY_VALUE",
    });
    const bucket = "attachments-bucket";
    const prefix = "vault/media";

    let tmpRoot = "";
    let rcloneProc: ChildProcess | null = null;
    let port = 0;
    let s3Rule: S3Rule;

    // Deterministic payloads for verification
    const smallImageBytes = (() => {
      const buf = new Uint8Array(4096);
      buf[0] = 0xff;
      buf[1] = 0xd8;
      buf[2] = 0xff;
      for (let i = 3; i < buf.length; i++) buf[i] = (i * 17) & 0xff;
      return buf;
    })();

    const unicodeAudioBytes = (() => {
      const buf = new Uint8Array(8192);
      for (let i = 0; i < buf.length; i++) buf[i] = (i * 31) & 0xff;
      return buf;
    })();

    const largeVideoBytes = (() => {
      // 700 KiB -> 3 chunks at 0.25 MiB (256 KiB) chunk size
      const buf = new Uint8Array(700 * 1024);
      for (let i = 0; i < buf.length; i++) buf[i] = (i * 13 + 7) & 0xff;
      return buf;
    })();

    beforeAll(async () => {
      tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aod-rclone-s3-"));
      const prefixDir = path.join(tmpRoot, bucket, prefix);
      fs.mkdirSync(path.join(prefixDir, "pics"), { recursive: true });
      fs.mkdirSync(path.join(prefixDir, "recordings"), { recursive: true });
      fs.mkdirSync(path.join(prefixDir, "video"), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, bucket, "vault", "media_other"), {
        recursive: true,
      });

      // Files inside bucket/prefix
      fs.writeFileSync(
        path.join(prefixDir, "pics", "photo + (1) #a.jpg"),
        smallImageBytes,
      );
      fs.writeFileSync(
        path.join(prefixDir, "recordings", "12月15日 14点17分.m4a"),
        unicodeAudioBytes,
      );
      fs.writeFileSync(
        path.join(prefixDir, "video", "clip.mp4"),
        largeVideoBytes,
      );
      // Disallowed extension inside prefix
      fs.writeFileSync(
        path.join(prefixDir, "notes.txt"),
        Buffer.from("should be ignored"),
      );
      // Sibling prefix that must NOT match "vault/media/"
      fs.writeFileSync(
        path.join(tmpRoot, bucket, "vault", "media_other", "outside.jpg"),
        smallImageBytes,
      );

      port = await allocateFreePort();
      rcloneProc = spawn(
        rcloneBin,
        [
          "serve",
          "s3",
          tmpRoot,
          "--config",
          os.devNull,
          "--addr",
          `127.0.0.1:${port}`,
          "--auth-key",
          `${accessKeyId},${secretAccessKey}`,
          "--vfs-cache-mode",
          "off",
        ],
        {
          stdio: ["ignore", "pipe", "pipe"],
        },
      );

      await waitForPort(port);

      s3Rule = {
        id: "rclone-s3",
        provider: "s3",
        localFolder: "_ignore/s3",
        enabled: true,
        endpoint: `http://127.0.0.1:${port}`,
        region: "us-east-1",
        bucket,
        prefix,
        accessKeyId,
        secretAccessKeySecretId: secretId,
        pathStyle: true,
        customHeaders: {},
      };
    }, 15_000);

    afterAll(async () => {
      if (rcloneProc) {
        rcloneProc.kill("SIGTERM");
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            rcloneProc?.kill("SIGKILL");
            resolve();
          }, 2000);
          rcloneProc?.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });
        rcloneProc = null;
      }
      if (tmpRoot) {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    it("syncs placeholders with multi-page ListObjectsV2, Unicode/special chars, prefix isolation, and stale placeholder cleanup without deleting local files", async () => {
      const { vault, files } = createMemoryVault({
        "_ignore/s3/stale.png": new Uint8Array(0),
        "_ignore/s3/local-only.jpg": new Uint8Array(1024),
      });

      const localOnly: string[] = [];
      const summary = await syncPlaceholdersForRule(
        vault,
        s3Rule,
        ["jpg", "png", "m4a", "mp4"],
        {
          requestFn: fetchAsRequestUrl,
          secrets: s3Secrets,
          maxKeysPerPage: 2, // force real multi-page ContinuationToken pagination!
          onLocalOnlyFile: (path) => localOnly.push(path),
        },
      );

      expect(summary.errors).toEqual([]);
      expect(summary.scannedDirs).toBeGreaterThanOrEqual(2);
      expect(summary.remoteMatchedFiles).toBe(3);
      expect(summary.created).toBe(3);
      expect(summary.removedPlaceholders).toBe(1);
      expect(summary.localOnlyFiles).toBe(1);
      expect(localOnly).toEqual(["_ignore/s3/local-only.jpg"]);

      expect(files.get("_ignore/s3/pics/photo + (1) #a.jpg")?.byteLength).toBe(
        0,
      );
      expect(
        files.get("_ignore/s3/recordings/12月15日 14点17分.m4a")?.byteLength,
      ).toBe(0);
      expect(files.get("_ignore/s3/video/clip.mp4")?.byteLength).toBe(0);
      expect(files.has("_ignore/s3/notes.txt")).toBe(false);
      expect(files.has("_ignore/s3/outside.jpg")).toBe(false);
      expect(files.has("_ignore/s3/stale.png")).toBe(false);
      expect(files.get("_ignore/s3/local-only.jpg")?.byteLength).toBe(1024);

      // Second run skips existing placeholders and still keeps local-only non-empty file untouched
      const secondSummary = await syncPlaceholdersForRule(
        vault,
        s3Rule,
        ["jpg", "png", "m4a", "mp4"],
        {
          requestFn: fetchAsRequestUrl,
          secrets: s3Secrets,
          maxKeysPerPage: 2,
        },
      );

      expect(secondSummary.errors).toEqual([]);
      expect(secondSummary.skippedExisting).toBe(3);
      expect(secondSummary.removedPlaceholders).toBe(0);
      expect(secondSummary.localOnlyFiles).toBe(1);
      expect(files.get("_ignore/s3/local-only.jpg")?.byteLength).toBe(1024);
    });

    it("rejects bad credentials cleanly without leaking secrets or pruning local files", async () => {
      const { vault, tfiles } = createMemoryVault({
        "_ignore/s3/keep-placeholder.png": new Uint8Array(0),
        "_ignore/s3/keep-file.jpg": new Uint8Array(512),
      });

      const badRule: S3Rule = {
        ...s3Rule,
        secretAccessKeySecretId: badSecretId,
      };

      const summary = await syncPlaceholdersForRule(
        vault,
        badRule,
        ["jpg", "png"],
        {
          requestFn: fetchAsRequestUrl,
          secrets: s3Secrets,
          onLocalOnlyFile: () => {
            throw new Error("must not report local-only on auth error");
          },
        },
      );

      expect(summary.errors.length).toBeGreaterThan(0);
      expect(summary.errors[0]).toMatch(/HTTP 403/);
      expect(summary.errors.join("\n")).not.toContain(badRule.accessKeyId);
      expect(summary.errors.join("\n")).not.toContain("WRONG_SECRET_KEY_VALUE");
      expect(summary.removedPlaceholders).toBe(0);
      expect(summary.localOnlyFiles).toBe(0);
      expect(tfiles.size).toBe(2);
    });

    it("downloads single-chunk and multi-chunk 206 Range files byte-for-byte against rclone serve s3", async () => {
      const { vault, files, tfiles } = createMemoryVault({
        "_ignore/s3/pics/photo + (1) #a.jpg": new Uint8Array(0),
        "_ignore/s3/recordings/12月15日 14点17分.m4a": new Uint8Array(0),
        "_ignore/s3/video/clip.mp4": new Uint8Array(0),
      });

      const settings: AttachmentsOnDemandSettings = {
        ...DEFAULT_SETTINGS,
        chunkSizeMB: 0.25, // 256 KiB chunks
        chunkConcurrency: 2,
      };

      // 1) Special-character filename (single 206 chunk)
      const imgRes = await downloadAndHydrateFile(
        tfiles.get("_ignore/s3/pics/photo + (1) #a.jpg")!,
        s3Provider.buildObjectUrl(s3Rule, "pics/photo + (1) #a.jpg"),
        s3Rule,
        {
          vault,
          settings,
          isCancelled: () => false,
          log: () => {},
          requestFn: fetchAsRequestUrl,
          secrets: s3Secrets,
        },
      );
      expect(imgRes).toMatchObject({
        bytesWritten: smallImageBytes.byteLength,
        streamed: false,
      });
      expect(
        Buffer.compare(
          Buffer.from(files.get("_ignore/s3/pics/photo + (1) #a.jpg")!),
          Buffer.from(smallImageBytes),
        ),
      ).toBe(0);

      // 2) Unicode filename (single 206 chunk)
      const audioRes = await downloadAndHydrateFile(
        tfiles.get("_ignore/s3/recordings/12月15日 14点17分.m4a")!,
        s3Provider.buildObjectUrl(s3Rule, "recordings/12月15日 14点17分.m4a"),
        s3Rule,
        {
          vault,
          settings,
          isCancelled: () => false,
          log: () => {},
          requestFn: fetchAsRequestUrl,
          secrets: s3Secrets,
        },
      );
      expect(audioRes).toMatchObject({
        bytesWritten: unicodeAudioBytes.byteLength,
        streamed: false,
      });
      expect(
        Buffer.compare(
          Buffer.from(
            files.get("_ignore/s3/recordings/12月15日 14点17分.m4a")!,
          ),
          Buffer.from(unicodeAudioBytes),
        ),
      ).toBe(0);

      // 3) Large multi-chunk 206 Range streaming (700 KiB across 3 signed 206 requests)
      let rangeChunkCount = 0;
      const countingFetch = async (
        req: RequestUrlParam,
      ): Promise<RequestUrlResponse> => {
        expect(req.headers?.Authorization).toContain("range");
        const res = await fetchAsRequestUrl(req);
        if (res.status === 206) rangeChunkCount++;
        return res;
      };

      const videoRes = await downloadAndHydrateFile(
        tfiles.get("_ignore/s3/video/clip.mp4")!,
        s3Provider.buildObjectUrl(s3Rule, "video/clip.mp4"),
        s3Rule,
        {
          vault,
          settings,
          isCancelled: () => false,
          log: () => {},
          requestFn: countingFetch,
          secrets: s3Secrets,
        },
      );
      expect(videoRes).toMatchObject({
        bytesWritten: largeVideoBytes.byteLength,
        streamed: true,
      });
      expect(rangeChunkCount).toBe(3);
      expect(
        Buffer.compare(
          Buffer.from(files.get("_ignore/s3/video/clip.mp4")!),
          Buffer.from(largeVideoBytes),
        ),
      ).toBe(0);
    });

    it("hydrates on demand via PlaceholderHydrator and dehydrates cleanly via dehydrateRuleFolder", async () => {
      const { app, vault, files, tfiles } = createMemoryVault({
        "_ignore/s3/pics/photo + (1) #a.jpg": new Uint8Array(0),
      });

      const hydrator = new PlaceholderHydrator(
        app,
        {
          ...DEFAULT_SETTINGS,
          rules: [s3Rule],
          showErrorNotices: false,
        },
        fetchAsRequestUrl,
        s3Secrets,
      );

      const file = tfiles.get("_ignore/s3/pics/photo + (1) #a.jpg")!;
      const orig = (f: TFile) => `app://local/${f.path}?${f.stat.mtime}`;

      const sentinel = hydrator.interceptGetResourcePath(file, orig);
      expect(sentinel.startsWith("blob:")).toBe(true);

      const deadline = Date.now() + 5000;
      while (hydrator.getStats().pending > 0 || file.stat.size === 0) {
        if (Date.now() > deadline) {
          throw new Error("Timed out waiting for S3 hydration");
        }
        await new Promise((r) => setTimeout(r, 15));
      }

      expect(file.stat.size).toBe(smallImageBytes.byteLength);
      expect(
        Buffer.compare(
          Buffer.from(files.get(file.path)!),
          Buffer.from(smallImageBytes),
        ),
      ).toBe(0);

      // Dehydrate back to 0-byte placeholder -> immediately becomes a hydration candidate again
      const deh = await dehydrateFiles(
        vault,
        vault.getFiles(),
        [s3Rule],
        ["jpg"],
      );
      expect(deh).toEqual({
        dehydratedFiles: 1,
        reclaimedBytes: smallImageBytes.byteLength,
      });
      expect(file.stat.size).toBe(0);
      expect(hydrator.isCandidate(file)).toBe(true);

      await hydrator.destroy();
    });

    it("supports virtual-host style (pathStyle: false) against live rclone serve s3 --force-path-style=false", async () => {
      const vhostPort = await allocateFreePort();
      const vhostProc = spawn(
        rcloneBin,
        [
          "serve",
          "s3",
          tmpRoot,
          "--config",
          os.devNull,
          "--addr",
          `127.0.0.1:${vhostPort}`,
          "--auth-key",
          `${accessKeyId},${secretAccessKey}`,
          "--force-path-style=false",
          "--vfs-cache-mode",
          "off",
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );

      try {
        await waitForPort(vhostPort);

        const vhostRule: S3Rule = {
          ...s3Rule,
          id: "rclone-s3-vhost",
          endpoint: `http://s3.local:${vhostPort}`,
          pathStyle: false,
        };
        const vhostRequestFn = (req: RequestUrlParam) =>
          localVhostRequestUrl(vhostPort, req);

        const { vault, files, tfiles } = createMemoryVault({});
        const syncSummary = await syncPlaceholdersForRule(
          vault,
          vhostRule,
          ["jpg", "m4a", "mp4"],
          { requestFn: vhostRequestFn, secrets: s3Secrets },
        );

        expect(syncSummary.errors).toEqual([]);
        expect(syncSummary.created).toBe(3);

        const targetPath = "_ignore/s3/pics/photo + (1) #a.jpg";
        const dlRes = await downloadAndHydrateFile(
          tfiles.get(targetPath)!,
          s3Provider.buildObjectUrl(vhostRule, "pics/photo + (1) #a.jpg"),
          vhostRule,
          {
            vault,
            settings: DEFAULT_SETTINGS,
            isCancelled: () => false,
            log: () => {},
            requestFn: vhostRequestFn,
            secrets: s3Secrets,
          },
        );
        expect(dlRes).toMatchObject({
          bytesWritten: smallImageBytes.byteLength,
          streamed: false,
        });
        expect(
          Buffer.compare(
            Buffer.from(files.get(targetPath)!),
            Buffer.from(smallImageBytes),
          ),
        ).toBe(0);
      } finally {
        vhostProc.kill("SIGTERM");
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            vhostProc.kill("SIGKILL");
            resolve();
          }, 2000);
          vhostProc.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    });

    it("uploads, stats, detects remote ETag changes, and deletes objects against live rclone serve s3", async () => {
      const ctx = {
        requestFn: fetchAsRequestUrl,
        secrets: s3Secrets,
        isCancelled: () => false,
        log: () => {},
      };
      const mediaDir = path.join(tmpRoot, bucket, prefix);

      const uploadedRel = "uploads/新文件 + (1).jpg";
      const initialBytes = Buffer.from("initial-rclone-upload-payload");
      const put1 = await s3Provider.putObject(
        s3Rule,
        uploadedRel,
        initialBytes.buffer.slice(
          initialBytes.byteOffset,
          initialBytes.byteOffset + initialBytes.byteLength,
        ),
        ctx,
      );
      expect(put1.remoteVersion).toBeTruthy();

      const diskPath = path.join(mediaDir, uploadedRel);
      expect(fs.existsSync(diskPath)).toBe(true);
      expect(Buffer.compare(fs.readFileSync(diskPath), initialBytes)).toBe(0);

      const stat1 = await s3Provider.statObject(s3Rule, uploadedRel, ctx);
      if (!stat1.exists) throw new Error("Expected uploaded object to exist");
      expect(stat1.contentLength).toBe(initialBytes.byteLength);
      expect(stat1.etag).toBeTruthy();

      // Simulate remote modification directly on disk -> ETag & size must change
      const modifiedBytes = Buffer.from("modified-remotely-payload-v2");
      fs.writeFileSync(diskPath, modifiedBytes);
      const stat2 = await s3Provider.statObject(s3Rule, uploadedRel, ctx);
      if (!stat2.exists) throw new Error("Expected modified object to exist");
      expect(stat2.contentLength).toBe(modifiedBytes.byteLength);
      expect(stat2.etag).not.toBe(stat1.etag);

      // Overwrite remote via putObject -> disk matches and ETag updates
      const overwriteBytes = Buffer.from("resolved-by-upload-payload-v3");
      await s3Provider.putObject(
        s3Rule,
        uploadedRel,
        overwriteBytes.buffer.slice(
          overwriteBytes.byteOffset,
          overwriteBytes.byteOffset + overwriteBytes.byteLength,
        ),
        ctx,
      );
      expect(Buffer.compare(fs.readFileSync(diskPath), overwriteBytes)).toBe(0);
      const stat3 = await s3Provider.statObject(s3Rule, uploadedRel, ctx);
      if (!stat3.exists)
        throw new Error("Expected overwritten object to exist");
      expect(stat3.etag).not.toBe(stat2.etag);

      // Single delete
      await s3Provider.deleteObject(s3Rule, uploadedRel, ctx);
      expect(fs.existsSync(diskPath)).toBe(false);
      expect(
        (await s3Provider.statObject(s3Rule, uploadedRel, ctx)).exists,
      ).toBe(false);

      // Batch delete (2 objects)
      const batchA = "uploads/batch-a.jpg";
      const batchB = "uploads/batch-b.jpg";
      const body = Buffer.from("batch-delete-payload");
      const ab = body.buffer.slice(
        body.byteOffset,
        body.byteOffset + body.byteLength,
      );
      await s3Provider.putObject(s3Rule, batchA, ab, ctx);
      await s3Provider.putObject(s3Rule, batchB, ab, ctx);
      expect(fs.existsSync(path.join(mediaDir, batchA))).toBe(true);
      expect(fs.existsSync(path.join(mediaDir, batchB))).toBe(true);

      const batchRes = await s3Provider.deleteObjects(
        s3Rule,
        [batchA, batchB],
        ctx,
      );
      expect(batchRes.failed).toEqual([]);
      expect(batchRes.deleted.sort()).toEqual([batchA, batchB]);
      expect(fs.existsSync(path.join(mediaDir, batchA))).toBe(false);
      expect(fs.existsSync(path.join(mediaDir, batchB))).toBe(false);
    });

    it("performs multipart upload against live rclone serve s3 when payload exceeds chunkSizeBytes", async () => {
      const mediaDir = path.join(tmpRoot, bucket, prefix);
      const relPath = "uploads/multipart-test.bin";
      const total = 300 * 1024 + 777;
      const payload = Buffer.alloc(total);
      for (let i = 0; i < total; i++) payload[i] = (i * 13) % 256;

      const seenMethods: string[] = [];
      const trackingFetch = async (
        req: RequestUrlParam,
      ): Promise<RequestUrlResponse> => {
        const url = new URL(req.url);
        if (
          url.searchParams.has("uploads") ||
          url.searchParams.has("uploadId")
        ) {
          seenMethods.push(
            `${req.method ?? "GET"}:${url.searchParams.has("partNumber") ? `part-${url.searchParams.get("partNumber")}` : url.searchParams.has("uploads") ? "init" : "complete"}`,
          );
        }
        return fetchAsRequestUrl(req);
      };

      const putRes = await s3Provider.putObject(
        s3Rule,
        relPath,
        payload.buffer.slice(
          payload.byteOffset,
          payload.byteOffset + payload.byteLength,
        ),
        {
          requestFn: trackingFetch,
          secrets: s3Secrets,
          multipart: { chunkSizeBytes: 128 * 1024, chunkConcurrency: 2 },
        },
      );

      expect(seenMethods).toContain("POST:init");
      expect(seenMethods).toContain("PUT:part-1");
      expect(seenMethods).toContain("PUT:part-2");
      expect(seenMethods).toContain("PUT:part-3");
      expect(seenMethods).toContain("POST:complete");
      expect(putRes.etag).toBeTruthy();

      const diskPath = path.join(mediaDir, relPath);
      expect(fs.existsSync(diskPath)).toBe(true);
      expect(Buffer.compare(fs.readFileSync(diskPath), payload)).toBe(0);

      await s3Provider.deleteObject(s3Rule, relPath, {
        requestFn: fetchAsRequestUrl,
        secrets: s3Secrets,
      });
      expect(fs.existsSync(diskPath)).toBe(false);
    });
  },
);
