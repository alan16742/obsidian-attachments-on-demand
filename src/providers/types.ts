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
}

export interface RemoteListResult {
  entries: RemoteEntry[];
  /** Number of scanned directories (WebDAV) or pages (S3). */
  scannedDirs: number;
  /** True only when the entire remote tree/listing completed cleanly with no errors. */
  complete: boolean;
  errors: string[];
}

export interface RemoteProvider<TRule extends FolderRule = FolderRule> {
  readonly id: RemoteProviderId;

  /** Returns true if the rule has valid remote configuration to sync/hydrate/dehydrate. */
  isRuleConfigured(rule: TRule, secrets?: SecretResolver): boolean;

  /** Deterministically derives the remote object URL for a vault-relative file path under the rule. */
  buildObjectUrl(rule: TRule, relativePath: string): string;

  /** Lists all matching remote files under the rule; failure/incomplete MUST throw or return complete: false. */
  list(rule: TRule, ctx: ListContext): Promise<RemoteListResult>;

  /** Prepares URL and auth/signed headers for an HTTP request (async for S3 SigV4). */
  prepareRequest(
    rule: TRule,
    request: { url: string; method: string; headers: Record<string, string> },
    secrets: SecretResolver,
  ): Promise<PreparedRequest>;
}
