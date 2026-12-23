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
  type RemoteProvider,
  type RequestUrlFn,
} from "../providers";
import { normalizeFolder } from "../rules";
import { EMPTY_SECRET_RESOLVER, type SecretResolver } from "../secrets";
import type {
  ExtendedDataAdapter,
  FolderRule,
  AttachmentsOnDemandSettings,
} from "../types";
import type { InternalWriteSuppressor } from "../write-suppressor";
import { validateDownloadPayload } from "./payload";

export interface DownloadProgress {
  downloadedBytes: number;
  totalBytes: number;
  chunkIndex: number;
  totalChunks: number;
}

export interface DownloadContext {
  vault: Vault;
  settings: AttachmentsOnDemandSettings;
  isCancelled: () => boolean;
  log: (msg: string, ...args: unknown[]) => void;
  onProgress?: (progress: DownloadProgress) => void;
  requestFn?: RequestUrlFn;
  provider?: RemoteProvider;
  secrets?: SecretResolver;
  /** Live set of in-flight .part paths so startup temp cleanup never deletes active downloads. */
  activeTempPaths?: Set<string>;
  /** Optional internal write suppressor so hydration writes never trigger upload listeners. */
  suppressor?: InternalWriteSuppressor;
}

export interface DownloadResult {
  bytesWritten: number;
  streamed: boolean;
}

export class HydrationCancelledError extends Error {
  constructor() {
    super("Hydration cancelled");
    this.name = "HydrationCancelledError";
  }
}

export const RULE_TMP_DIR_NAME = ".aod-tmp";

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
  if (typeof adapter.rmdir !== "function") return;
  try {
    if (!(await adapter.exists(dirPath))) return;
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
    if (await adapter.exists(path)) {
      await adapter.remove(path);
    }
  } catch {
    // Ignore cleanup errors.
  }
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
  // Strategy 1: Desktop Node fs.promises.rename (atomic overwrite in place).
  if (Platform.isDesktop && typeof adapter.getFullPath === "function") {
    try {
      const fsPromises = (
        globalThis as unknown as {
          require?: (id: string) => {
            promises: { rename: (a: string, b: string) => Promise<void> };
          };
        }
      ).require?.("fs")?.promises;
      if (fsPromises?.rename) {
        const fullTmp = adapter.getFullPath(tmpPath);
        const fullTarget = adapter.getFullPath(targetPath);
        await fsPromises.rename(fullTmp, fullTarget);
        if (typeof adapter.reconcileInternalFile === "function") {
          await adapter.reconcileInternalFile(targetPath);
        }
        const st = await adapter.stat(targetPath);
        if (st && st.size === expectedSize) {
          log("Committed via desktop fs.rename:", targetPath);
          return;
        }
      }
    } catch (err) {
      log("Desktop atomic rename fallback:", err);
    }
  }

  // Strategy 2: Mobile CapacitorAdapter internal fs.rename (atomic overwrite without deleting TFile).
  if (
    typeof adapter.fs?.rename === "function" &&
    typeof adapter.getFullPath === "function"
  ) {
    try {
      const fullTmp = adapter.getFullPath(tmpPath);
      const fullTarget = adapter.getFullPath(targetPath);
      await adapter.fs.rename(fullTmp, fullTarget);
      if (typeof adapter.reconcileInternalFile === "function") {
        await adapter.reconcileInternalFile(targetPath);
      }
      const st = await adapter.stat(targetPath);
      if (st && st.size === expectedSize) {
        log("Committed via mobile fs.rename:", targetPath);
        return;
      }
    } catch (err) {
      log("Mobile atomic fs.rename fallback:", err);
    }
  }

  // Strategy 3: Public DataAdapter API (remove target then rename .part -> target).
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
  const { vault, settings, isCancelled, log } = ctx;
  const doRequest = ctx.requestFn ?? requestUrl;
  const provider = ctx.provider ?? getProviderForRule(rule);
  const secrets = ctx.secrets ?? EMPTY_SECRET_RESOLVER;
  const adapter = vault.adapter as ExtendedDataAdapter;

  if (isCancelled()) {
    throw new HydrationCancelledError();
  }

  const chunkSize = Math.max(
    256 * 1024,
    Math.floor(settings.chunkSizeMB * 1024 * 1024),
  );
  const chunkConcurrency = Math.max(
    1,
    Math.min(8, Math.floor(settings.chunkConcurrency)),
  );
  const maxFallbackBytes = Math.max(
    1024 * 1024,
    Math.floor(settings.maxNonRangeFallbackMB * 1024 * 1024),
  );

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
        `Server ignored Range header and file (${(buf.byteLength / 1024 / 1024).toFixed(1)} MiB) exceeds maxNonRangeFallbackMB (${settings.maxNonRangeFallbackMB} MiB)`,
      );
    }
    if (ctx.suppressor) {
      await ctx.suppressor.withSuppression(file.path, () =>
        vault.modifyBinary(file, buf),
      );
    } else {
      await vault.modifyBinary(file, buf);
    }
    return { bytesWritten: buf.byteLength, streamed: false };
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

  // Fast path: entire file arrived in the very first Range request.
  if (rangeInfo.end + 1 >= rangeInfo.total) {
    if (ctx.suppressor) {
      await ctx.suppressor.withSuppression(file.path, () =>
        vault.modifyBinary(file, firstBuf),
      );
    } else {
      await vault.modifyBinary(file, firstBuf);
    }
    log("Hydrated single-chunk:", file.path, firstBuf.byteLength, "bytes");
    return { bytesWritten: firstBuf.byteLength, streamed: false };
  }

  // Multi-chunk streaming path: requires adapter.appendBinary.
  if (typeof adapter.appendBinary !== "function") {
    throw new Error(
      "Large multi-chunk file requires vault.adapter.appendBinary (not available on this Obsidian version)",
    );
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

  const totalChunks = ranges.length + 1;
  log(
    `Streaming ${file.path}: total=${totalSize} bytes, totalChunks=${totalChunks}, concurrency=${chunkConcurrency}`,
  );

  ctx.onProgress?.({
    downloadedBytes: firstBuf.byteLength,
    totalBytes: totalSize,
    chunkIndex: 1,
    totalChunks,
  });

  const tmpDir = getRuleTempDir(rule.localFolder);
  if (!tmpDir) {
    throw new Error("Rule has empty localFolder");
  }
  const tmpPath = makeTempPartPath(tmpDir, file.path);
  ctx.activeTempPaths?.add(tmpPath);

  try {
    await ensureDirExists(adapter, tmpDir);
    await adapter.writeBinary(tmpPath, firstBuf);
    let bytesWritten = firstBuf.byteLength;
    let downloadedBytes = firstBuf.byteLength;
    let completedChunks = 1;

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
          completedChunks++;
          ctx.onProgress?.({
            downloadedBytes,
            totalBytes: totalSize,
            chunkIndex: completedChunks,
            totalChunks,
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

    if (ctx.suppressor) {
      await ctx.suppressor.withSuppression(file.path, () =>
        commitPartFile(adapter, tmpPath, file.path, totalSize, log),
      );
    } else {
      await commitPartFile(adapter, tmpPath, file.path, totalSize, log);
    }

    return { bytesWritten: totalSize, streamed: true };
  } finally {
    await removeQuietly(adapter, tmpPath);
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
    if (!(await adapter.exists(tmpDir))) return;
    const listed = await adapter.list(tmpDir);
    for (const file of listed.files) {
      if (!file.endsWith(".part")) continue;
      if (excludePaths?.has(file)) continue;
      await removeQuietly(adapter, file);
    }
    if (!hasActiveTempInDir(tmpDir, excludePaths)) {
      await removeEmptyDirQuietly(adapter, tmpDir);
    }
  } catch {
    // Ignore cleanup errors.
  }
}
