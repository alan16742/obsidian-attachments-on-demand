import { errorMessage } from "../../core/rules";
import type { SecretResolver } from "../../core/secrets";
import type { FolderRule } from "../../core/types";
import { redactRuleSecrets } from "../descriptors";
import type { PutObjectResult, RemoteEntry, RemoteListResult } from "../types";
import { TransferCancelledError } from "./http";

interface CrawlDirectoryTreeOptions {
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
    const runDir = async (dir: string): Promise<void> => {
      try {
        if (await scanDir(dir, enqueueDir, entriesByPath, errors)) {
          scannedDirs++;
        }
      } catch (err) {
        if (!(err instanceof TransferCancelledError) && !isCancelled()) {
          errors.push(formatError(dir, err));
        }
      } finally {
        inFlight--;
        pump();
      }
    };

    const pump = (): void => {
      if (isCancelled()) {
        if (inFlight === 0) resolve();
        return;
      }
      while (inFlight < maxConcurrency && dirQueue.length > 0) {
        inFlight++;
        void runDir(dirQueue.shift()!);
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

interface MultipartPartSlice {
  index: number;
  partNumber: number;
  body: ArrayBuffer;
}

interface RunMultipartUploadOptions<TPart> {
  body: ArrayBuffer;
  chunkSizeBytes: number;
  chunkConcurrency?: number;
  partCount?: number;
  isCancelled?: () => boolean;
  log?: (msg: string, ...args: unknown[]) => void;
  onProgress?: (progress: {
    uploadedBytes: number;
    totalBytes: number;
  }) => void;
  rule: FolderRule;
  secrets?: SecretResolver;
  abortErrorLabel: string;
  uploadPart: (part: MultipartPartSlice) => Promise<TPart>;
  finalize: (parts: TPart[]) => Promise<PutObjectResult>;
  abort: () => Promise<void>;
}

/**
 * Shared multipart upload orchestrator: slices `body`, uploads parts concurrently
 * via a fixed worker pool with immediate stop-on-error semantics, waits for in-flight
 * parts before best-effort abort on failure, and finalizes in part order.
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
  const requiredPartCount = Math.ceil(body.byteLength / effectiveChunkSize);
  if (
    options.partCount !== undefined &&
    Math.floor(options.partCount) < requiredPartCount
  ) {
    throw new Error(
      `Server multipart part count (${options.partCount}) is too small for ${body.byteLength} bytes`,
    );
  }
  const partCount =
    options.partCount && options.partCount > 0
      ? Math.floor(options.partCount)
      : requiredPartCount;
  const concurrency = Math.max(1, Math.floor(chunkConcurrency ?? 3));

  try {
    let uploadedBytes = 0;
    let nextIndex = 0;
    let firstError: unknown = null;
    const parts: TPart[] = [];

    const worker = async (): Promise<void> => {
      while (!firstError && !isCancelled?.()) {
        const partIndex = nextIndex++;
        if (partIndex >= partCount) break;
        const start = partIndex * effectiveChunkSize;
        const end = Math.min(body.byteLength, start + effectiveChunkSize);
        if (start >= end) continue;

        try {
          // Slice lazily inside the worker so at most `concurrency` chunk copies exist in memory at once.
          const partBody = body.slice(start, end);
          const result = await uploadPart({
            index: partIndex,
            partNumber: partIndex + 1,
            body: partBody,
          });
          parts[partIndex] = result;
          if (!firstError && !isCancelled?.()) {
            uploadedBytes += partBody.byteLength;
            options.onProgress?.({
              uploadedBytes,
              totalBytes: body.byteLength,
            });
          }
        } catch (err) {
          if (!firstError) firstError = err;
          break;
        }
      }
    };

    const workerCount = Math.min(concurrency, Math.max(1, partCount));
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    if (isCancelled?.()) throw new TransferCancelledError();
    if (firstError) {
      throw firstError instanceof Error
        ? firstError
        : new Error(errorMessage(firstError));
    }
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
