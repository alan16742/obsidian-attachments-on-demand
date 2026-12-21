import type { DataAdapter } from "obsidian";

export interface FolderRule {
  id: string;
  /** Vault-relative folder path (e.g. "_ignore/assets"). */
  localFolder: string;
  /** Remote base URL mapped to localFolder (e.g. "https://example.com/dav/assets"). */
  remoteBaseUrl: string;
  /** Whether this rule participates in hydration and batch scanning. */
  enabled: boolean;
  /** Whether to send HTTP Basic Auth using username and password. */
  useBasicAuth: boolean;
  username?: string;
  password?: string;
  /** Optional custom HTTP headers sent with every request (can be combined with Basic Auth). */
  customHeaders: Record<string, string>;
}

export interface AttachmentsOnDemandSettings {
  /** Local folder -> remote base URL mapping rules. */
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
