import type { DataAdapter } from "obsidian";

export type RemoteProviderId = "webdav" | "s3" | "openlist";

export type DirectLinkCategory = "image" | "audio" | "video" | "pdf";

export interface BaseRule {
  id: string;
  provider: RemoteProviderId;
  /** Vault-relative folder path (e.g. "assets"). */
  localFolder: string;
  /** Whether this rule is active for hydration, sync, uploads, dehydration, cache accounting, and remote delete. */
  enabled: boolean;
  /** Optional custom HTTP headers sent with every request. */
  customHeaders: Record<string, string>;
}

export interface WebDavRule extends BaseRule {
  provider: "webdav";
  /** Remote base URL mapped to localFolder (e.g. "https://example.com/assets"). */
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

export interface OpenListRule extends BaseRule {
  provider: "openlist";
  /** OpenList server base URL (e.g. "https://openlist.example.com" or "http://127.0.0.1:5244"). */
  baseUrl: string;
  /** Remote folder path inside OpenList (e.g. "/assets" or "/"). */
  remotePath: string;
  /** Obsidian SecretStorage ID storing the OpenList API token (sent as raw Authorization header). */
  tokenSecretId: string;
  /** Optional Obsidian SecretStorage ID storing the folder access password. */
  passwordSecretId?: string;
}

export type FolderRule = WebDavRule | S3Rule | OpenListRule;

export interface AttachmentsOnDemandSettings {
  /** Local folder -> remote storage mapping rules. */
  rules: FolderRule[];
  /** File extensions eligible for placeholder sync, hydration, uploads, dehydration, and remote delete (lowercase, no leading dot). */
  extensions: string[];
  /** File categories loaded directly via remote HTTP(S) URLs instead of downloading to local disk first (empty = disabled). */
  directLinkCategories: DirectLinkCategory[];
  /** Chunk size in MiB for HTTP Range streaming downloads. */
  chunkSizeMB: number;
  /** Max concurrent Range chunk requests per large file. */
  chunkConcurrency: number;
  /** Max concurrent files transferring (hydration, upload, or per-file remote delete) across the vault. */
  maxConcurrentFiles: number;
  /** Max file size in MiB accepted when a server ignores Range and returns 200 OK. */
  maxNonRangeFallbackMB: number;
  /** Max total managed cache size in MiB across all enabled rule folders (0 = unlimited). */
  maxLocalCacheMB: number;
  /** Max single file size in MiB allowed for upload (loaded into memory for requestUrl). */
  maxUploadSizeMB: number;
  /** Allow uploading attachments across enabled rules (auto-upload, manual upload, and queue execution; default: false). */
  allowUpload: boolean;
  /** Delay in seconds after startup before automatically running placeholder refresh once (0 = disabled). */
  autoUpdateDelaySeconds: number;
  /** Minimum cooldown in seconds before a failed hydration can be retried on next view. */
  failureCooldownSeconds: number;
  /** Show Obsidian Notices when hydration, upload, or a quiet placeholder refresh fails. */
  showErrorNotices: boolean;
  /** Emit debug logs to DevTools console. */
  debugLogging: boolean;
}

export interface ResolvedRemoteTarget {
  rule: FolderRule;
  relativePath: string;
  remoteUrl: string;
}

export interface SyncRuleSummary {
  localFolder: string;
  scannedDirs: number;
  remoteMatchedFiles: number;
  created: number;
  skippedExisting: number;
  removedPlaceholders: number;
  localOnlyFiles: number;
  errors: string[];
}

export interface DehydrateSummary {
  dehydratedFiles: number;
  reclaimedBytes: number;
}

export interface ActiveTransferInfo {
  path: string;
  name: string;
  transferredBytes: number;
  totalBytes: number;
}

export interface ExtendedDataAdapter extends DataAdapter {
  getFullPath?: (normalizedPath: string) => string;
  reconcileInternalFile?: (normalizedPath: string) => Promise<void>;
  fs?: {
    rename?: (oldFullPath: string, newFullPath: string) => Promise<void>;
  };
}
