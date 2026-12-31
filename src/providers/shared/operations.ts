import { ConcurrencyLimiter } from "../../core/concurrency-limiter";
import { errorMessage } from "../../core/rules";
import type { SecretResolver } from "../../core/secrets";
import type { FolderRule } from "../../core/types";
import { redactRuleSecrets } from "../descriptors";
import type {
  PutObjectResult,
  RemoteEntry,
  RemoteListResult,
} from "../types";
import { TransferCancelledError } from "./http";

export interface CrawlDirectoryTreeOptions {
  concurrency: number;
  isCancelled: () => boolean;
  scanDir: (
    relDir: string,
    enqueueDir: (subDir: string) => void,
    entriesByPath: Map<string, RemoteEntry>,
    errors: string[],
  ) => Promise<boolean>;
  formatError: (relDir: string, err: unknown) => string;
}

/**
 * Breadth-first concurrent directory scanner shared by directory-based providers
 * (WebDAV, OpenList). Collects entries into a sorted `RemoteListResult`.
 */
export async function crawlDirectoryTree(
  options: CrawlDirectoryTreeOptions,
): Promise<RemoteListResult> {
  const { concurrency, isCancelled, scanDir, formatError } = options;
  const maxConcurrency = Math.max(1, Math.floor(concurrency));
  const errors: string[] = [];
  const visitedDirs = new Set<string>([""]);
  const dirQueue: string[] = [""];
  const entriesByPath = new Map<string, RemoteEntry>();
  let scannedDirs = 0;

  const enqueueDir = (subDir: string): void => {
    if (!visitedDirs.has(subDir)) {
      visitedDirs.add(subDir);
      dirQueue.push(subDir);
    }
  };

  let inFlight = 0;
  await new Promise<void>((resolve) => {
    const pump = (): void => {
      if (isCancelled()) {
        if (inFlight === 0) resolve();
        return;
      }
      while (inFlight < maxConcurrency && dirQueue.length > 0) {
        const nextDir = dirQueue.shift()!;
        inFlight++;
        void scanDir(nextDir, enqueueDir, entriesByPath, errors)
          .then((counted) => {
            if (counted) scannedDirs++;
          })
          .catch((err) => {
            if (err instanceof TransferCancelledError || isCancelled()) return;
            errors.push(formatError(nextDir, err));
          })
          .finally(() => {
            inFlight--;
            if (dirQueue.length === 0 && inFlight === 0) {
              resolve();
            } else {
              pump();
            }
          });
      }
      if (dirQueue.length === 0 && inFlight === 0) {
        resolve();
      }
    };
    pump();
  });

  const entries = Array.from(entriesByPath.values()).sort((a, b) =>
    a.relativePath.localeCompare(b.relativePath),
  );

  return {
    entries,
    scannedDirs,
    complete: !isCancelled() && errors.length === 0,
    errors,
  };
}

export interface MultipartPartSlice {
  index: number;
  partNumber: number;
  body: ArrayBuffer;
}

export interface MultipartUploadProgress {
  uploadedBytes: number;
  totalBytes: number;
}

export interface RunMultipartUploadOptions<TPart> {
  body: ArrayBuffer;
  chunkSizeBytes: number;
  chunkConcurrency?: number;
  partCount?: number;
  isCancelled?: () => boolean;
  log?: (msg: string, ...args: unknown[]) => void;
  onProgress?: (progress: MultipartUploadProgress) => void;
  rule: FolderRule;
  secrets?: SecretResolver;
  abortErrorLabel: string;
  uploadPart: (part: MultipartPartSlice) => Promise<TPart>;
  finalize: (parts: TPart[]) => Promise<PutObjectResult>;
  abort: () => Promise<void>;
}

/**
 * Shared multipart upload orchestrator: slices `body`, uploads parts concurrently
 * with cancellation checks, finalizes in part order, and best-effort aborts on failure.
 */
export async function runMultipartUpload<TPart>(
  options: RunMultipartUploadOptions<TPart>,
): Promise<PutObjectResult> {
  const {
    body,
    chunkSizeBytes,
    chunkConcurrency,
    isCancelled,
    log,
    rule,
    secrets,
    abortErrorLabel,
    uploadPart,
    finalize,
    abort,
  } = options;
  const effectiveChunkSize = Math.floor(chunkSizeBytes);
  const partCount =
    options.partCount && options.partCount > 0
      ? Math.floor(options.partCount)
      : Math.ceil(body.byteLength / effectiveChunkSize);
  const concurrency = Math.max(1, Math.floor(chunkConcurrency ?? 3));
  const limiter = new ConcurrencyLimiter(() => concurrency);

  try {
    let uploadedBytes = 0;
    const partTasks: Array<Promise<TPart>> = [];
    for (let i = 0; i < partCount; i++) {
      const start = i * effectiveChunkSize;
      const end = Math.min(body.byteLength, start + effectiveChunkSize);
      if (start >= end) continue;
      const partIndex = i;
      const partNumber = i + 1;
      partTasks.push(
        (async () => {
          await limiter.acquire();
          try {
            if (isCancelled?.()) throw new TransferCancelledError();
            // Slice lazily inside the concurrency slot so at most `concurrency` chunk copies exist in memory at once.
            const partBody = body.slice(start, end);
            const result = await uploadPart({
              index: partIndex,
              partNumber,
              body: partBody,
            });
            uploadedBytes += partBody.byteLength;
            options.onProgress?.({
              uploadedBytes,
              totalBytes: body.byteLength,
            });
            return result;
          } finally {
            limiter.release();
          }
        })(),
      );
    }

    const parts = await Promise.all(partTasks);
    if (isCancelled?.()) throw new TransferCancelledError();
    return await finalize(parts);
  } catch (err) {
    try {
      await abort();
    } catch (abortErr) {
      log?.(
        `${abortErrorLabel}:`,
        redactRuleSecrets(errorMessage(abortErr), rule, secrets),
      );
    }
    throw err;
  }
}
