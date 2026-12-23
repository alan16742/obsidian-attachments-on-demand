import type { RequestUrlParam, RequestUrlResponse } from "obsidian";
import type { SecretResolver } from "../secrets";
import type { FolderRule, RemoteProviderId } from "../types";

export type RequestUrlFn = (
  request: RequestUrlParam,
) => Promise<RequestUrlResponse>;

export interface RemoteEntry {
  relativePath: string;
  size?: number;
  etag?: string;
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
  dirConcurrency?: number;
  /** Optional max-keys per ListObjectsV2 page (primarily for S3 pagination testing). */
  maxKeysPerPage?: number;
  /** Safety limit on maximum pages fetched in paginated listings. */
  maxPages?: number;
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
  | { exists: true; contentLength?: number; etag?: string }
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

export interface DirectoryListContext extends ObjectTransferContext {
  /** Safety limit on maximum pages fetched in paginated directory listings; returns null if exceeded. */
  maxPages?: number;
  /** Optional max-keys per page (primarily for S3 pagination testing). */
  maxKeysPerPage?: number;
}

export interface RemoteProvider<TRule extends FolderRule = FolderRule> {
  readonly id: RemoteProviderId;

  /** Returns true if the rule has valid remote configuration to sync/hydrate/dehydrate. */
  isRuleConfigured(rule: TRule, secrets?: SecretResolver): boolean;

  /** Returns a human-readable validation error if the rule is not properly configured, or null if valid. */
  getConfigError(rule: TRule, secrets?: SecretResolver): string | null;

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
  listDirectory?(
    rule: TRule,
    relativeDir: string,
    ctx?: DirectoryListContext,
  ): Promise<Map<string, RemoteObjectStat> | null>;

  /** Uploads raw binary bytes to relativePath, handling any provider-specific prerequisites (e.g. WebDAV MKCOL). */
  putObject(
    rule: TRule,
    relativePath: string,
    body: ArrayBuffer,
    ctx?: ObjectTransferContext,
  ): Promise<void>;

  /** Prepares URL and auth/signed headers for an HTTP request (async for S3 SigV4). */
  prepareRequest(
    rule: TRule,
    request: PrepareRequestInput,
    secrets: SecretResolver,
  ): Promise<PreparedRequest>;
}
