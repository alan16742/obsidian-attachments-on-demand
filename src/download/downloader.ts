import {
  Platform,
  requestUrl,
  type RequestUrlParam,
  type TFile,
  type Vault,
} from "obsidian";
import {
  getHeaderIgnoreCase,
  getProviderForRule,
  parseContentRange,
  requestWithRetry,
  type RequestUrlFn,
} from "../providers";
import {
  buildRemoteVersion,
  normalizeFolder,
  RULE_TMP_DIR_NAME,
} from "../core/rules";
import type { SecretResolver } from "../core/secrets";
import type {
  AttachmentsOnDemandSettings,
  ExtendedDataAdapter,
  FolderRule,
} from "../core/types";
import type { InternalWriteSuppressor } from "../core/write-suppressor";
import { validateDownloadPayload } from "./payload";

export interface DownloadProgress {
  downloadedBytes: number;
  totalBytes: number;
}

export interface DownloadContext {
  vault: Vault;
  settings: AttachmentsOnDemandSettings;
  isCancelled: () => boolean;
  log: (msg: string, ...args: unknown[]) => void;
  secrets: SecretResolver;
  onProgress?: (progress: DownloadProgress) => void;
  requestFn?: RequestUrlFn;
  /** Live set of in-flight .part paths so startup temp cleanup never deletes active downloads. */
  activeTempPaths?: Set<string>;
  /** Optional internal write suppressor so hydration writes never trigger upload listeners. */
  suppressor?: InternalWriteSuppressor;
}

export interface DownloadResult {
  bytesWritten: number;
  streamed: boolean;
  remoteVersion?: string;
}

export class HydrationCancelledError extends Error {
  constructor() {
    super("Hydration cancelled");
    this.name = "HydrationCancelledError";
  }
}

export function getRuleTempDir(ruleLocalFolder: string): string {
  const normalized = normalizeFolder(ruleLocalFolder);
  return normalized ? `${normalized}/${RULE_TMP_DIR_NAME}` : "";
}

function hasActiveTempInDir(
  dirPath: string,
  activePaths?: ReadonlySet<string>,
): boolean {
  if (!activePaths || activePaths.size === 0) return false;
  const prefix = `${dirPath}/`;
  for (const p of activePaths) {
    if (p.startsWith(prefix)) return true;
  }
  return false;
}

async function removeEmptyDirQuietly(
  adapter: ExtendedDataAdapter,
  dirPath: string,
): Promise<void> {
  try {
    const listed = await adapter.list(dirPath);
    if (listed.files.length === 0 && listed.folders.length === 0) {
      await adapter.rmdir(dirPath, false);
    }
  } catch {
    // Ignore cleanup errors.
  }
}

function makeTempPartPath(tmpDir: string, filePath: string): string {
  const safeBase = filePath.replace(/[^a-zA-Z0-9._-]/g, "_").slice(-48);
  const rand = Math.random().toString(36).slice(2, 10);
  return `${tmpDir}/${Date.now()}-${rand}-${safeBase}.part`;
}

async function ensureDirExists(
  adapter: ExtendedDataAdapter,
  dirPath: string,
): Promise<void> {
  const parts = dirPath.split("/").filter(Boolean);
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    if (!(await adapter.exists(current))) {
      await adapter.mkdir(current);
    }
  }
}

async function removeQuietly(
  adapter: ExtendedDataAdapter,
  path: string,
): Promise<void> {
  try {
    await adapter.remove(path);
  } catch {
    // Ignore cleanup errors.
  }
}

function getInternalRename(
  adapter: ExtendedDataAdapter,
): { label: string; rename: (from: string, to: string) => Promise<void> } | null {
  if (typeof adapter.getFullPath !== "function") return null;
  if (Platform.isDesktop) {
    const fsPromises = (
      globalThis as unknown as {
        require?: (id: string) => {
          promises?: { rename?: (a: string, b: string) => Promise<void> };
        };
      }
    ).require?.("fs")?.promises;
    if (typeof fsPromises?.rename === "function") {
      return {
        label: "desktop fs.rename",
        rename: fsPromises.rename.bind(fsPromises),
      };
    }
  }
  if (typeof adapter.fs?.rename === "function") {
    return {
      label: "mobile fs.rename",
      rename: adapter.fs.rename.bind(adapter.fs),
    };
  }
  return null;
}

/**
 * Commits a fully downloaded temp .part file onto targetPath.
 * Prefers atomic in-place rename (preserving TFile identity and firing "modify"),
 * and falls back to remove + rename with 0-byte placeholder rollback if needed.
 */
async function commitPartFile(
  adapter: ExtendedDataAdapter,
  tmpPath: string,
  targetPath: string,
  expectedSize: number,
  log: (msg: string, ...args: unknown[]) => void,
): Promise<void> {
  const internal = getInternalRename(adapter);
  if (internal) {
    let renamed = false;
    try {
      await internal.rename(
        adapter.getFullPath!(tmpPath),
        adapter.getFullPath!(targetPath),
      );
      renamed = true;
    } catch (err) {
      log(`Atomic ${internal.label} fallback:`, err);
    }
    if (renamed) {
      if (typeof adapter.reconcileInternalFile === "function") {
        await adapter.reconcileInternalFile(targetPath);
      }
      const st = await adapter.stat(targetPath);
      if (st && st.size !== expectedSize) {
        throw new Error(
          `Committed file size mismatch after ${internal.label}: expected ${expectedSize}, got ${st.size}`,
        );
      }
      log(`Committed via ${internal.label}:`, targetPath);
      return;
    }
  }

  // Fallback: Public DataAdapter API (remove target then rename .part -> target).
  // Restores the 0-byte empty placeholder if rename fails after remove.
  if (!(await adapter.exists(tmpPath))) {
    throw new Error("Temp .part file missing before fallback commit");
  }
  await adapter.remove(targetPath);
  try {
    await adapter.rename(tmpPath, targetPath);
    log("Committed via adapter.remove + adapter.rename:", targetPath);
  } catch (err) {
    try {
      await adapter.writeBinary(targetPath, new ArrayBuffer(0));
    } catch {
      // Best-effort rollback to 0-byte placeholder.
    }
    throw err;
  }
}

export async function downloadAndHydrateFile(
  file: TFile,
  url: string,
  rule: FolderRule,
  ctx: DownloadContext,
): Promise<DownloadResult> {
  const { vault, settings, isCancelled, log, secrets } = ctx;
  const doRequest = ctx.requestFn ?? requestUrl;
  const provider = getProviderForRule(rule);
  const adapter = vault.adapter as ExtendedDataAdapter;

  if (isCancelled()) {
    throw new HydrationCancelledError();
  }

  const chunkSize = Math.floor(settings.chunkSizeMB * 1024 * 1024);
  const chunkConcurrency = Math.floor(settings.chunkConcurrency);
  const maxFallbackBytes = Math.floor(
    settings.maxNonRangeFallbackMB * 1024 * 1024,
  );

  const runSuppressed = <T>(fn: () => Promise<T>): Promise<T> =>
    ctx.suppressor ? ctx.suppressor.withSuppression(file.path, fn) : fn();

  const buildRangeRequest = async (rangeHeader: string): Promise<RequestUrlParam> => {
    const prepared = await provider.prepareRequest(
      rule,
      {
        url,
        method: "GET",
        headers: {
          "Accept-Encoding": "identity",
          Range: rangeHeader,
        },
      },
      secrets,
    );
    return {
      url: prepared.url,
      method: "GET",
      headers: prepared.headers,
      throw: false,
    };
  };

  log("Starting Range probe:", file.path, "->", url);

  const firstRes = await requestWithRetry({
    doRequest,
    buildParam: () => buildRangeRequest(`bytes=0-${chunkSize - 1}`),
    rule,
    secrets,
    isCancelled,
    log,
    label: `${file.name} chunk 0`,
    createCancelError: () => new HydrationCancelledError(),
  });

  if (isCancelled()) {
    throw new HydrationCancelledError();
  }

  // Handle 200 OK (server ignored Range and sent entire file).
  if (firstRes.status === 200) {
    const buf = firstRes.arrayBuffer;
    const validation = validateDownloadPayload(
      firstRes.status,
      firstRes.headers,
      buf,
      file.path,
    );
    if (!validation.ok) {
      throw new Error(validation.reason ?? "Invalid download payload");
    }
    if (buf.byteLength > maxFallbackBytes) {
      throw new Error(
        `Server ignored Range header and file (${(buf.byteLength / 1024 / 1024).toFixed(1)} MiB) exceeds Non-Range fallback limit (${settings.maxNonRangeFallbackMB} MiB)`,
      );
    }
    await runSuppressed(() => vault.modifyBinary(file, buf));
    const etag = getHeaderIgnoreCase(firstRes.headers, "etag")?.trim() || undefined;
    const lastModified =
      getHeaderIgnoreCase(firstRes.headers, "last-modified")?.trim() || undefined;
    return {
      bytesWritten: buf.byteLength,
      streamed: false,
      remoteVersion: buildRemoteVersion({
        etag,
        size: buf.byteLength,
        lastModified,
      }),
    };
  }

  if (firstRes.status !== 206) {
    throw new Error(`HTTP ${firstRes.status} while downloading ${file.path}`);
  }

  const firstBuf = firstRes.arrayBuffer;
  const validation = validateDownloadPayload(
    firstRes.status,
    firstRes.headers,
    firstBuf,
    file.path,
  );
  if (!validation.ok) {
    throw new Error(validation.reason ?? "Invalid Range payload");
  }

  const contentRangeHeader = getHeaderIgnoreCase(
    firstRes.headers,
    "content-range",
  );
  const rangeInfo = parseContentRange(contentRangeHeader);
  if (!rangeInfo || rangeInfo.start !== 0) {
    throw new Error(
      `Invalid or missing Content-Range header: ${contentRangeHeader ?? "(none)"}`,
    );
  }

  const expectedFirstLen = rangeInfo.end - rangeInfo.start + 1;
  if (firstBuf.byteLength !== expectedFirstLen) {
    throw new Error(
      `Chunk 0 length mismatch: expected ${expectedFirstLen}, got ${firstBuf.byteLength}`,
    );
  }

  const firstEtag =
    getHeaderIgnoreCase(firstRes.headers, "etag")?.trim() || undefined;
  const firstLastModified =
    getHeaderIgnoreCase(firstRes.headers, "last-modified")?.trim() || undefined;

  // Fast path: entire file arrived in the very first Range request.
  if (rangeInfo.end + 1 === rangeInfo.total) {
    await runSuppressed(() => vault.modifyBinary(file, firstBuf));
    log("Hydrated single-chunk:", file.path, firstBuf.byteLength, "bytes");
    return {
      bytesWritten: firstBuf.byteLength,
      streamed: false,
      remoteVersion: buildRemoteVersion({
        etag: firstEtag,
        size: firstBuf.byteLength,
        lastModified: firstLastModified,
      }),
    };
  }

  const totalSize = rangeInfo.total;
  const ranges: Array<{ index: number; start: number; end: number }> = [];
  let offset = rangeInfo.end + 1;
  let chunkIndex = 1;
  while (offset < totalSize) {
    const end = Math.min(offset + chunkSize - 1, totalSize - 1);
    ranges.push({ index: chunkIndex++, start: offset, end });
    offset = end + 1;
  }

  log(
    `Streaming ${file.path}: total=${totalSize} bytes, totalChunks=${ranges.length + 1}, concurrency=${chunkConcurrency}`,
  );

  ctx.onProgress?.({
    downloadedBytes: firstBuf.byteLength,
    totalBytes: totalSize,
  });

  const tmpDir = getRuleTempDir(rule.localFolder);
  if (!tmpDir) throw new Error("Rule has empty localFolder");
  const tmpPath = makeTempPartPath(tmpDir, file.path);
  ctx.activeTempPaths?.add(tmpPath);
  let committed = false;

  try {
    await ensureDirExists(adapter, tmpDir);
    await adapter.writeBinary(tmpPath, firstBuf);
    let bytesWritten = firstBuf.byteLength;
    let downloadedBytes = firstBuf.byteLength;

    const completed = new Map<number, ArrayBuffer>();
    let nextToWrite = 1;
    let nextToDispatch = 0;
    let firstError: unknown = null;
    let flushChain: Promise<void> = Promise.resolve();

    const flushReady = (): Promise<void> => {
      flushChain = flushChain.then(async () => {
        while (completed.has(nextToWrite)) {
          if (firstError || isCancelled()) return;
          const chunkBuf = completed.get(nextToWrite)!;
          completed.delete(nextToWrite);
          await adapter.appendBinary!(tmpPath, chunkBuf);
          bytesWritten += chunkBuf.byteLength;
          nextToWrite++;
        }
      });
      return flushChain;
    };

    const worker = async (): Promise<void> => {
      while (!firstError && !isCancelled()) {
        while (
          !firstError &&
          !isCancelled() &&
          completed.size >= chunkConcurrency * 2
        ) {
          await flushChain;
          if (completed.size >= chunkConcurrency * 2) {
            await new Promise((r) => setTimeout(r, 20));
          }
        }
        if (firstError || isCancelled()) break;

        const jobIdx = nextToDispatch++;
        if (jobIdx >= ranges.length) break;
        const job = ranges[jobIdx];

        try {
          const res = await requestWithRetry({
            doRequest,
            buildParam: () => buildRangeRequest(`bytes=${job.start}-${job.end}`),
            rule,
            secrets,
            isCancelled,
            log,
            label: `${file.name} chunk ${job.index}`,
            createCancelError: () => new HydrationCancelledError(),
          });
          if (isCancelled()) {
            firstError = new HydrationCancelledError();
            break;
          }
          if (res.status !== 206) {
            throw new Error(
              `HTTP ${res.status} on chunk ${job.index} (${job.start}-${job.end})`,
            );
          }
          const chunkRangeHeader = getHeaderIgnoreCase(
            res.headers,
            "content-range",
          );
          const chunkRange = parseContentRange(chunkRangeHeader);
          if (
            !chunkRange ||
            chunkRange.start !== job.start ||
            chunkRange.end !== job.end ||
            chunkRange.total !== totalSize
          ) {
            throw new Error(
              `Chunk ${job.index} Content-Range mismatch: expected bytes ${job.start}-${job.end}/${totalSize}, got ${chunkRangeHeader ?? "(none)"}`,
            );
          }
          const expectedLen = job.end - job.start + 1;
          if (res.arrayBuffer.byteLength !== expectedLen) {
            throw new Error(
              `Chunk ${job.index} length mismatch: expected ${expectedLen}, got ${res.arrayBuffer.byteLength}`,
            );
          }
          downloadedBytes += res.arrayBuffer.byteLength;
          ctx.onProgress?.({
            downloadedBytes,
            totalBytes: totalSize,
          });
          completed.set(job.index, res.arrayBuffer);
          await flushReady();
        } catch (err) {
          if (!firstError) {
            firstError = err;
          }
          break;
        }
      }
    };

    const workerCount = Math.min(chunkConcurrency, ranges.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    await flushChain;

    if (isCancelled()) {
      throw new HydrationCancelledError();
    }
    if (firstError) {
      throw firstError;
    }
    if (bytesWritten !== totalSize) {
      throw new Error(
        `Streamed size mismatch: wrote ${bytesWritten}, expected ${totalSize}`,
      );
    }

    await runSuppressed(() =>
      commitPartFile(adapter, tmpPath, file.path, totalSize, log),
    );
    committed = true;

    return {
      bytesWritten: totalSize,
      streamed: true,
      remoteVersion: buildRemoteVersion({
        etag: firstEtag,
        size: totalSize,
        lastModified: firstLastModified,
      }),
    };
  } finally {
    if (!committed) {
      await removeQuietly(adapter, tmpPath);
    }
    ctx.activeTempPaths?.delete(tmpPath);
    if (ctx.activeTempPaths && !hasActiveTempInDir(tmpDir, ctx.activeTempPaths)) {
      await removeEmptyDirQuietly(adapter, tmpDir);
    }
  }
}

export async function cleanupTempDir(
  vault: Vault,
  tmpDir: string,
  excludePaths?: ReadonlySet<string>,
): Promise<void> {
  if (!tmpDir) return;
  const adapter = vault.adapter as ExtendedDataAdapter;
  try {
    const listed = await adapter.list(tmpDir);
    for (const file of listed.files) {
      if (!file.endsWith(".part") || excludePaths?.has(file)) continue;
      await removeQuietly(adapter, file);
    }
    if (!hasActiveTempInDir(tmpDir, excludePaths)) {
      await removeEmptyDirQuietly(adapter, tmpDir);
    }
  } catch {
    // Ignore cleanup errors.
  }
}
