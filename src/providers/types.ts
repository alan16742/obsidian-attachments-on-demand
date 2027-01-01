import type { RequestUrlParam, RequestUrlResponse } from "obsidian";
import type { SecretResolver } from "../core/secrets";
import type { FolderRule } from "../core/types";

export type RequestUrlFn = (
  request: RequestUrlParam,
) => Promise<RequestUrlResponse>;

export interface RemoteEntry {
  relativePath: string;
  size?: number;
  etag?: string;
  lastModified?: string;
}

export interface PutObjectResult {
  etag?: string;
  lastModified?: string;
  remoteVersion?: string;
}

export interface PreparedRequest {
  url: string;
  headers: Record<string, string>;
}

export interface PrepareRequestInput {
  url: string;
  method: string;
  headers: Record<string, string>;
  /** Optional raw binary payload (used by S3 SigV4 to compute x-amz-content-sha256). */
  body?: ArrayBuffer | Uint8Array;
}

export interface ListContext {
  extensions: string[];
  requestFn: RequestUrlFn;
  secrets: SecretResolver;
  isCancelled: () => boolean;
  log: (msg: string, ...args: unknown[]) => void;
  /** Optional max-keys per ListObjectsV2 page (primarily for S3 pagination testing). */
  maxKeysPerPage?: number;
  /** Base retry delay in ms (default 400). */
  retryDelayBaseMs?: number;
}

export interface RemoteListResult {
  entries: RemoteEntry[];
  /** Number of scanned directories (WebDAV) or pages (S3). */
  scannedDirs: number;
  /** True only when the entire remote tree/listing completed cleanly with no errors. */
  complete: boolean;
  errors: string[];
}

export type RemoteObjectStat =
  | {
      exists: true;
      contentLength?: number;
      etag?: string;
      lastModified?: string;
    }
  | { exists: false };

export interface ObjectTransferContext {
  requestFn?: RequestUrlFn;
  secrets?: SecretResolver;
  isCancelled?: () => boolean;
  log?: (msg: string, ...args: unknown[]) => void;
  /** Opaque per-session cache scope object owned by the caller (e.g. uploader) for provider-internal caching. */
  cacheScope?: object;
  /** Base retry delay in ms (default 400). */
  retryDelayBaseMs?: number;
}

export interface MultipartUploadConfig {
  /** Target part size in bytes. */
  chunkSizeBytes: number;
  /** Maximum concurrent multipart part uploads per file (default: 3). */
  chunkConcurrency?: number;
}

export interface PutObjectOptions extends ObjectTransferContext {
  /**
   * When set, the caller requests multipart/chunked upload for this payload.
   * Providers that support it use it; others may fall back to a regular single PUT.
   */
  multipart?: MultipartUploadConfig;
  /** Optional progress callback invoked as multipart chunks complete. */
  onProgress?: (progress: {
    uploadedBytes: number;
    totalBytes: number;
  }) => void;
}

export interface DirectoryListContext extends ObjectTransferContext {
  /** Safety limit on maximum pages fetched in paginated directory listings; returns null if exceeded. */
  maxPages?: number;
  /** Optional max-keys per page (primarily for S3 pagination testing). */
  maxKeysPerPage?: number;
}

export interface RemoteDeleteBatchResult {
  /** Rule-relative paths confirmed deleted (including 404 / already absent). */
  deleted: string[];
  /** Per-path failures with redacted error messages. */
  failed: Array<{ relativePath: string; error: string }>;
}

export interface DeleteObjectsOptions extends ObjectTransferContext {
  /**
   * Optional rule-relative subfolder path (e.g. "2025-trip") when deleting a single
   * subfolder. Providers such as WebDAV may verify remote contents first and issue a
   * single collection DELETE when all remote entries belong to `relativePaths`.
   */
  folderRelativePath?: string;
  /** Max concurrent per-file DELETE requests when deleting individually (default: 4). */
  concurrency?: number;
}

export interface DirectUrlResult {
  url: string;
  /** Epoch ms when the resolved direct URL should be refreshed (undefined = does not expire). */
  expiresAt?: number;
}

export interface RemoteProvider<TRule extends FolderRule = FolderRule> {
  /** Deterministically derives the remote object URL for a vault-relative file path under the rule. */
  buildObjectUrl(rule: TRule, relativePath: string): string;

  /** Lists all matching remote files under the rule; failure/incomplete MUST throw or return complete: false. */
  list(rule: TRule, ctx: ListContext): Promise<RemoteListResult>;

  /** Queries whether a single remote object exists at relativePath (and returns size/etag if available). */
  statObject(
    rule: TRule,
    relativePath: string,
    ctx?: ObjectTransferContext,
  ): Promise<RemoteObjectStat>;

  /**
   * Shallowly lists direct remote files inside `relativeDir` ("" for rule root) for batch collision checks.
   * Returns a Map keyed by rule-relative file path (empty Map if directory does not exist),
   * or null when a paginated listing exceeds `ctx.maxPages` (caller should fall back to per-file statObject).
   */
  listDirectory(
    rule: TRule,
    relativeDir: string,
    ctx?: DirectoryListContext,
  ): Promise<Map<string, RemoteObjectStat> | null>;

  /**
   * Uploads raw binary bytes to relativePath, handling provider-specific prerequisites
   * (e.g. WebDAV MKCOL) and optionally using multipart upload when `ctx.multipart` is set.
   */
  putObject(
    rule: TRule,
    relativePath: string,
    body: ArrayBuffer,
    ctx?: PutObjectOptions,
  ): Promise<PutObjectResult>;

  /** Deletes a single remote object at relativePath (idempotent: 404 is treated as success). */
  deleteObject(
    rule: TRule,
    relativePath: string,
    ctx?: ObjectTransferContext,
  ): Promise<void>;

  /** Deletes one or more remote objects under the rule, using provider batch/folder optimizations when safe. */
  deleteObjects(
    rule: TRule,
    relativePaths: string[],
    ctx?: DeleteObjectsOptions,
  ): Promise<RemoteDeleteBatchResult>;

  /** Prepares URL and auth/signed headers for an HTTP request (async for S3 SigV4). */
  prepareRequest(
    rule: TRule,
    request: PrepareRequestInput,
    secrets: SecretResolver,
  ): Promise<PreparedRequest>;

  /**
   * Resolves a direct HTTP(S) URL playable by browser media/img/PDF elements.
   * Returns null when the rule cannot serve direct URLs (caller falls back to local download).
   */
  resolveDirectUrl(
    rule: TRule,
    relativePath: string,
    ctx?: ObjectTransferContext,
  ): Promise<DirectUrlResult | null>;
}
