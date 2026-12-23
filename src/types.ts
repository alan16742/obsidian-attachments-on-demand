import type { DataAdapter } from "obsidian";

export type RemoteProviderId = "webdav" | "s3";

export interface BaseRule {
  id: string;
  provider: RemoteProviderId;
  /** Vault-relative folder path (e.g. "_ignore/assets"). */
  localFolder: string;
  /** Whether this rule participates in hydration and batch scanning. */
  enabled: boolean;
  /** Optional custom HTTP headers sent with every request. */
  customHeaders: Record<string, string>;
}

export interface WebDavRule extends BaseRule {
  provider: "webdav";
  /** Remote base URL mapped to localFolder (e.g. "https://example.com/dav/assets"). */
  remoteBaseUrl: string;
  /** Whether to send HTTP Basic Auth using username and passwordSecretId. */
  useBasicAuth: boolean;
  username?: string;
  /** Obsidian SecretStorage ID storing the Basic Auth password. */
  passwordSecretId?: string;
}

export interface S3Rule extends BaseRule {
  provider: "s3";
  /** S3-compatible endpoint URL (e.g. "https://s3.us-east-1.amazonaws.com" or "http://127.0.0.1:9000"). */
  endpoint: string;
  /** AWS region (e.g. "us-east-1" or "auto" for Cloudflare R2). */
  region: string;
  /** S3 bucket name. */
  bucket: string;
  /** Optional key prefix inside the bucket (normalized without leading/trailing slashes). */
  prefix: string;
  /** AWS Access Key ID. */
  accessKeyId: string;
  /** Obsidian SecretStorage ID storing the AWS Secret Access Key. */
  secretAccessKeySecretId: string;
  /** Optional Obsidian SecretStorage ID storing the AWS Session Token (STS). */
  sessionTokenSecretId?: string;
  /** Use path-style URLs (endpoint/bucket/key) instead of virtual-host style (bucket.endpoint/key). */
  pathStyle: boolean;
}

export type FolderRule = WebDavRule | S3Rule;

export interface AttachmentsOnDemandSettings {
  /** Local folder -> remote storage mapping rules. */
  rules: FolderRule[];
  /** File extensions eligible for placeholder creation & hydration (lowercase, no leading dot). */
  extensions: string[];
  /** Chunk size in MiB for HTTP Range streaming downloads. */
  chunkSizeMB: number;
  /** Max concurrent Range chunk requests per large file. */
  chunkConcurrency: number;
  /** Max concurrent files being hydrated across the vault. */
  maxConcurrentFiles: number;
  /** Max file size in MiB accepted when a server ignores Range and returns 200 OK. */
  maxNonRangeFallbackMB: number;
  /** Max total hydrated cache size in MiB across all enabled rule folders (0 = unlimited). */
  maxLocalCacheMB: number;
  /** Max single file size in MiB allowed for upload (loaded into memory for requestUrl). */
  maxUploadSizeMB: number;
  /** Allow uploading attachments across enabled rules (auto-upload, manual upload, and queue execution; default: false). */
  allowUpload: boolean;
  /** Overwrite remote object on name collision instead of auto-renaming local file (default: false). */
  overwriteExisting: boolean;
  /** Delay in seconds after startup before automatically running placeholder update once (0 = disabled). */
  autoUpdateDelaySeconds: number;
  /** Cooldown in seconds before automatically retrying a failed hydration. */
  failureCooldownSeconds: number;
  /** Show Obsidian Notices when hydration fails. */
  showErrorNotices: boolean;
  /** Emit debug logs to DevTools console. */
  debugLogging: boolean;
}

export interface ResolvedRemoteTarget {
  rule: FolderRule;
  relativePath: string;
  remoteUrl: string;
}

export interface HydrateOutcome {
  status: "hydrated" | "skipped" | "failed" | "cancelled";
  bytesWritten?: number;
  streamed?: boolean;
  reason?: string;
}

export interface SyncRuleSummary {
  localFolder: string;
  scannedDirs: number;
  remoteMatchedFiles: number;
  created: number;
  skippedExisting: number;
  removedPlaceholders: number;
  removedLocalFiles: number;
  protectedSkipped: number;
  errors: string[];
}

export interface DehydrateSummary {
  dehydratedFiles: number;
  reclaimedBytes: number;
}

export interface ExtendedDataAdapter extends DataAdapter {
  getFullPath?: (normalizedPath: string) => string;
  reconcileInternalFile?: (normalizedPath: string) => Promise<void>;
  fs?: {
    rename?: (oldFullPath: string, newFullPath: string) => Promise<void>;
  };
}
