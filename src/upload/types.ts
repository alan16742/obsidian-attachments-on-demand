export interface PendingUploadRecord {
  /** Vault-relative file path currently queued for upload. */
  path: string;
  /** Rule ID matched when the file was queued. */
  ruleId: string;
  /** Epoch ms when the record was first queued. */
  createdAt: number;
  /** Last observed local file size in bytes. */
  size: number;
  /** Last observed local file mtime in ms. */
  mtime: number;
  /** True once a PUT has been dispatched; aids crash recovery on restart. */
  inFlight: boolean;
  /** Number of failed upload attempts so far. */
  attempts: number;
  /** Redacted error message from the last failure, or null. */
  lastError: string | null;
  /** True if the failure is non-retryable automatically (e.g. exceeds max upload size). */
  blocked?: boolean;
}

export type UploadStatus =
  | "uploaded"
  | "skipped"
  | "failed"
  | "cancelled"
  | "conflict";

export type ConflictKind =
  | "both_modified"
  | "unknown_remote"
  | "weak_remote_version";

export interface ConflictRecord {
  /** Vault-relative file path currently in conflict. */
  path: string;
  /** Rule ID owning this file. */
  ruleId: string;
  /** Classification of the conflict. */
  kind: ConflictKind;
  /** Epoch ms when the conflict was detected. */
  detectedAt: number;
  /** Remote version observed when the conflict was detected (if available). */
  remoteVersion?: string;
  /** Local baseline's remoteVersion (if a baseline exists). */
  baselineRemoteVersion?: string;
  /** Optional short detail for display in the sidebar panel. */
  reason?: string;
}

export interface LocalOnlyFileRecord {
  /** Vault-relative path of the non-empty local file confirmed absent from remote. */
  path: string;
  /** Rule ID owning this file at scan time. */
  ruleId: string;
  /** File size in bytes at detection time (for UI display). */
  size: number;
  /** Epoch ms when the scan detected it. */
  detectedAt: number;
}

export interface StaleRemoteCopyRecord {
  /** Vault-relative path of the old remote object that still exists. */
  oldPath: string;
  /** Rule ID owning the old remote object. */
  ruleId: string;
  /** Rule-relative path of the old remote object. */
  relativePath: string;
  /** Deterministic remote URL at detection time (guards against rule target changes). */
  remoteUrl: string;
  /** Current vault-relative path where the local file moved. */
  newPath: string;
  /** Epoch ms when the move was detected. */
  detectedAt: number;
}

export interface UploadStats {
  pending: number;
  active: number;
  failed: number;
  blocked: number;
  /** Last IndexedDB persistence error if the upload queue failed to save, or null. */
  persistError: string | null;
}
