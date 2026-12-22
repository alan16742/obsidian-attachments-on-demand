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

export interface UploadOutcome {
  status: "uploaded" | "skipped" | "failed" | "cancelled";
  path: string;
  renamedFrom?: string;
  alreadyExisted?: boolean;
  bytesUploaded?: number;
  reason?: string;
}

export interface UploadStats {
  pending: number;
  active: number;
  failed: number;
  blocked: number;
  /** Last localStorage persistence error if the upload queue failed to save, or null. */
  persistError: string | null;
}
