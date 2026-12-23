import {
  Notice,
  requestUrl,
  TFile,
  type App,
  type TAbstractFile,
} from "obsidian";
import {
  isExtensionAllowed,
  isRuleConfigured,
  normalizeFolder,
  resolveRemoteTarget,
} from "../rules";
import {
  getProviderForRule,
  TransferCancelledError,
  type ObjectTransferContext,
  type RemoteObjectStat,
  type RemoteProvider,
  type RequestUrlFn,
} from "../providers";
import {
  createObsidianSecretResolver,
  redactRuleSecrets,
  type SecretResolver,
} from "../secrets";
import type { UploadQueueStore } from "../storage";
import type {
  AttachmentsOnDemandSettings,
  FolderRule,
} from "../types";
import { InternalWriteSuppressor } from "../write-suppressor";
import { buildCollisionRenameTarget, isCrashRecoveryMatch } from "./conflict";
import type {
  PendingUploadRecord,
  UploadOutcome,
  UploadStats,
} from "./types";

const DEFAULT_SETTLE_DELAY_MS = 400;
const MAX_SETTLE_CHECKS = 8;
const ZERO_BYTE_WATCH_TTL_MS = 10_000;
const DIR_SNAPSHOT_TTL_MS = 30_000;
const BATCH_LIST_MIN_FILES = 3;
const BATCH_LIST_PAGE_ESTIMATE = 200;
const BATCH_LIST_PAGE_MULTIPLIER = 2;

function getParentRelativeDir(relativePath: string): string {
  const clean = relativePath.replace(/^\/+|\/+$/g, "");
  const slash = clean.lastIndexOf("/");
  return slash > 0 ? clean.slice(0, slash) : "";
}

/**
 * Minimum batch size in a directory before switching from per-file `statObject`
 * to a single shallow `listDirectory`. Uses a conservative 200-item/page estimate
 * (accounting for OneDrive-backed WebDAV internal pagination and larger XML payloads).
 */
export function computeBatchListThreshold(existingLocalFilesInDir: number): number {
  const safeExisting = Math.max(0, existingLocalFilesInDir);
  if (safeExisting === 0) return BATCH_LIST_MIN_FILES;
  return Math.max(
    BATCH_LIST_MIN_FILES,
    Math.ceil(safeExisting / BATCH_LIST_PAGE_ESTIMATE) *
      BATCH_LIST_PAGE_MULTIPLIER,
  );
}

export interface UploadedFileMetadata {
  path: string;
  size: number;
  mtime: number;
  remoteUrl: string;
}

export interface AttachmentUploaderOptions {
  requestFn?: RequestUrlFn;
  secrets?: SecretResolver;
  suppressor?: InternalWriteSuppressor;
  settleDelayMs?: number;
  retryDelayBaseMs?: number;
  /** Optional clock override for deterministic conflict timestamp testing. */
  now?: () => number;
  log?: (msg: string, ...args: unknown[]) => void;
  onQueueChange?: (stats: UploadStats) => void;
  onFileRenamed?: (oldPath: string, newPath: string) => void;
  onFileUploaded?: (info: UploadedFileMetadata) => void;
}

export class AttachmentUploader {
  private readonly app: App;
  private settings: AttachmentsOnDemandSettings;
  private readonly queueStore: UploadQueueStore;
  private readonly suppressor: InternalWriteSuppressor;
  private readonly secrets: SecretResolver;
  private readonly requestFn?: RequestUrlFn;
  private readonly settleDelayMs: number;
  private readonly retryDelayBaseMs?: number;
  private readonly now?: () => number;
  private readonly logFn: (msg: string, ...args: unknown[]) => void;
  private readonly onQueueChange?: (stats: UploadStats) => void;
  private readonly onFileRenamedCb?: (oldPath: string, newPath: string) => void;
  private readonly onFileUploadedCb?: (info: UploadedFileMetadata) => void;

  private readonly activeUploads = new Map<string, Promise<UploadOutcome>>();
  private readonly settleTimers = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; checks: number }
  >();
  private readonly recentZeroByteCreates = new Map<string, number>();
  private readonly dirSnapshots = new Map<
    string,
    { entries: Map<string, RemoteObjectStat> | null; expiresAt: number }
  >();
  private readonly inFlightDirLists = new Map<
    string,
    Promise<Map<string, RemoteObjectStat> | null>
  >();
  private providerCacheScope: object = {};
  private readonly waitQueue: Array<() => void> = [];
  private wasUploadAllowed: boolean;

  private activeSlots = 0;
  private destroyed = false;
  private lastErrorNoticeAt = 0;

  constructor(
    app: App,
    settings: AttachmentsOnDemandSettings,
    queueStore: UploadQueueStore,
    options: AttachmentUploaderOptions = {},
  ) {
    this.app = app;
    this.settings = settings;
    this.queueStore = queueStore;
    this.suppressor = options.suppressor ?? new InternalWriteSuppressor();
    this.secrets = options.secrets ?? createObsidianSecretResolver(app);
    this.requestFn = options.requestFn;
    this.settleDelayMs = Math.max(
      0,
      options.settleDelayMs ?? DEFAULT_SETTLE_DELAY_MS,
    );
    this.retryDelayBaseMs = options.retryDelayBaseMs;
    this.now = options.now;
    this.logFn = options.log ?? (() => {});
    this.onQueueChange = options.onQueueChange;
    this.onFileRenamedCb = options.onFileRenamed;
    this.onFileUploadedCb = options.onFileUploaded;
    this.wasUploadAllowed = settings.allowUpload;
  }

  getSuppressor(): InternalWriteSuppressor {
    return this.suppressor;
  }

  updateSettings(settings: AttachmentsOnDemandSettings): void {
    const wasAllowed = this.wasUploadAllowed;
    this.settings = settings;
    this.wasUploadAllowed = settings.allowUpload;
    // Replacing the opaque cache scope resets any provider-internal session caches cleanly.
    this.providerCacheScope = {};
    this.dirSnapshots.clear();

    if (!settings.allowUpload) {
      for (const path of Array.from(this.settleTimers.keys())) {
        this.cancelSettleTimer(path);
      }
    } else if (!wasAllowed && !this.destroyed) {
      for (const rec of this.queueStore.list()) {
        if (!rec.blocked && !this.activeUploads.has(rec.path)) {
          this.scheduleSettle(rec.path, 0);
        }
      }
    }

    this.emitQueueChange();
  }

  isPathPending(path: string): boolean {
    return this.queueStore.has(path) || this.activeUploads.has(path);
  }

  getPendingPaths(): ReadonlySet<string> {
    const set = new Set<string>(this.queueStore.paths());
    for (const p of this.activeUploads.keys()) {
      set.add(p);
    }
    return set;
  }

  getStats(): UploadStats {
    const records = this.queueStore.list();
    let failed = 0;
    let blocked = 0;
    for (const rec of records) {
      if (rec.blocked) {
        blocked++;
      } else if (rec.attempts > 0 && rec.lastError) {
        failed++;
      }
    }
    return {
      pending: records.length,
      active: this.activeUploads.size,
      failed,
      blocked,
      persistError: this.queueStore.getLastPersistError(),
    };
  }

  private emitQueueChange(): void {
    this.onQueueChange?.(this.getStats());
  }

  private matchRule(filePath: string): FolderRule | null {
    if (!isExtensionAllowed(filePath, this.settings.extensions)) return null;
    return (
      resolveRemoteTarget(filePath, this.settings.rules, this.secrets)?.rule ??
      null
    );
  }

  onFileCreated(file: TAbstractFile): void {
    if (this.destroyed || !this.settings.allowUpload || !(file instanceof TFile))
      return;
    if (this.suppressor.isSuppressed(file.path)) return;
    if (!this.matchRule(file.path)) return;

    if (file.stat.size <= 0) {
      // External apps may create a 0-byte file first and write bytes moments later.
      this.recentZeroByteCreates.set(
        file.path,
        Date.now() + ZERO_BYTE_WATCH_TTL_MS,
      );
      return;
    }

    this.recentZeroByteCreates.delete(file.path);
    this.enqueueFile(file);
  }

  onFileModified(file: TAbstractFile): void {
    if (this.destroyed || !(file instanceof TFile)) return;
    if (this.suppressor.isSuppressed(file.path)) return;

    const now = Date.now();
    const watchUntil = this.recentZeroByteCreates.get(file.path);
    if (watchUntil !== undefined) {
      if (now <= watchUntil && file.stat.size > 0) {
        this.recentZeroByteCreates.delete(file.path);
        if (this.settings.allowUpload && this.matchRule(file.path)) {
          this.enqueueFile(file);
        }
        return;
      }
      if (now > watchUntil) {
        this.recentZeroByteCreates.delete(file.path);
      }
    }

    // If a previously blocked/pending file changed locally, refresh its snapshot and retry when uploads are enabled.
    const existing = this.queueStore.get(file.path);
    if (existing && file.stat.size > 0) {
      this.queueStore.patch(file.path, {
        size: file.stat.size,
        mtime: file.stat.mtime,
        inFlight: false,
        blocked: undefined,
      });
      if (this.settings.allowUpload) {
        this.scheduleSettle(file.path, 0);
      }
      this.emitQueueChange();
    }
  }

  onFileDeleted(path: string): void {
    this.recentZeroByteCreates.delete(path);
    this.cancelSettleTimer(path);
    if (this.queueStore.delete(path)) {
      this.logFn("Removed pending upload record for deleted file:", path);
      this.emitQueueChange();
    }
  }

  onFileRenamed(file: TAbstractFile, oldPath: string): void {
    if (this.destroyed) return;
    this.recentZeroByteCreates.delete(oldPath);
    if (
      this.suppressor.isSuppressed(oldPath) &&
      this.suppressor.isSuppressed(file.path)
    ) {
      return;
    }
    if (!(file instanceof TFile)) return;

    const hadPending = this.queueStore.has(oldPath);
    this.cancelSettleTimer(oldPath);

    const newRule = this.matchRule(file.path);

    if (hadPending) {
      if (newRule) {
        this.queueStore.rename(oldPath, file.path, newRule.id);
        this.queueStore.patch(file.path, {
          size: file.stat.size,
          mtime: file.stat.mtime,
          inFlight: false,
          blocked: undefined,
        });
        if (this.settings.allowUpload) {
          this.scheduleSettle(file.path, 0);
        }
      } else {
        this.queueStore.delete(oldPath);
      }
      this.emitQueueChange();
      return;
    }

    // Moved from outside any rule folder (or from a different rule) into a rule folder while uploads are allowed.
    if (
      this.settings.allowUpload &&
      newRule &&
      file.stat.size > 0 &&
      !this.suppressor.isSuppressed(file.path)
    ) {
      const oldTarget = resolveRemoteTarget(
        oldPath,
        this.settings.rules,
        this.secrets,
      );
      if (!oldTarget || oldTarget.rule.id !== newRule.id) {
        this.enqueueFile(file);
      }
    }
  }

  enqueueFile(
    file: TFile,
    options: { immediate?: boolean; skipRemoteCheck?: boolean } = {},
  ): boolean {
    if (this.destroyed || !this.settings.allowUpload || file.stat.size <= 0)
      return false;
    const rule = this.matchRule(file.path);
    if (!rule) return false;

    const existing = this.queueStore.get(file.path);
    if (existing) {
      this.queueStore.patch(file.path, {
        ruleId: rule.id,
        size: file.stat.size,
        mtime: file.stat.mtime,
        inFlight: false,
        blocked: undefined,
      });
    } else {
      this.queueStore.upsert({
        path: file.path,
        ruleId: rule.id,
        createdAt: Date.now(),
        size: file.stat.size,
        mtime: file.stat.mtime,
        inFlight: false,
        attempts: 0,
        lastError: null,
      });
    }

    this.emitQueueChange();

    if (options.immediate || this.settleDelayMs === 0) {
      void this.triggerUploadForPath(file.path, {
        skipRemoteCheck: options.skipRemoteCheck,
      });
    } else {
      this.scheduleSettle(file.path, 0);
    }
    return true;
  }

  private cancelSettleTimer(path: string): void {
    const entry = this.settleTimers.get(path);
    if (entry) {
      clearTimeout(entry.timer);
      this.settleTimers.delete(path);
    }
  }

  private scheduleSettle(path: string, checks: number): void {
    this.cancelSettleTimer(path);
    if (this.destroyed) return;
    if (this.settleDelayMs === 0) {
      void this.triggerUploadForPath(path);
      return;
    }

    const timer = setTimeout(() => {
      this.settleTimers.delete(path);
      if (this.destroyed) return;
      const rec = this.queueStore.get(path);
      if (!rec) return;

      const abstract = this.app.vault.getAbstractFileByPath(path);
      if (!(abstract instanceof TFile)) {
        this.queueStore.delete(path);
        this.emitQueueChange();
        return;
      }

      if (abstract.stat.size <= 0) {
        return;
      }

      if (!this.settings.allowUpload) {
        return;
      }

      if (
        (abstract.stat.size !== rec.size ||
          abstract.stat.mtime !== rec.mtime) &&
        checks < MAX_SETTLE_CHECKS
      ) {
        this.queueStore.patch(path, {
          size: abstract.stat.size,
          mtime: abstract.stat.mtime,
        });
        this.scheduleSettle(path, checks + 1);
        return;
      }

      void this.triggerUploadForPath(path);
    }, this.settleDelayMs);

    this.settleTimers.set(path, { timer, checks });
  }

  private async acquireSlot(): Promise<void> {
    const limit = Math.max(1, Math.floor(this.settings.maxConcurrentFiles));
    if (this.activeSlots < limit) {
      this.activeSlots++;
      return;
    }
    await new Promise<void>((resolve) => {
      this.waitQueue.push(resolve);
    });
    this.activeSlots++;
  }

  private releaseSlot(): void {
    this.activeSlots = Math.max(0, this.activeSlots - 1);
    const next = this.waitQueue.shift();
    if (next) {
      next();
    }
  }

  private triggerUploadForPath(
    path: string,
    options: { skipRemoteCheck?: boolean } = {},
  ): Promise<UploadOutcome> {
    const existing = this.activeUploads.get(path);
    if (existing) return existing;

    const trackedPaths = new Set<string>([path]);
    let requeuePath: string | null = null;

    const task = this.uploadRecordPath(path, options, {
      onActivePathAdded: (extraPath) => {
        trackedPaths.add(extraPath);
        if (!this.activeUploads.has(extraPath)) {
          this.activeUploads.set(extraPath, task);
        }
      },
      requestRequeue: (nextPath) => {
        requeuePath = nextPath;
      },
    }).finally(() => {
      for (const p of trackedPaths) {
        if (this.activeUploads.get(p) === task) {
          this.activeUploads.delete(p);
        }
      }
      this.emitQueueChange();
      if (
        requeuePath &&
        !this.destroyed &&
        this.settings.allowUpload &&
        this.queueStore.has(requeuePath)
      ) {
        this.scheduleSettle(requeuePath, 0);
      } else if (
        this.activeUploads.size === 0 &&
        this.settleTimers.size === 0
      ) {
        // Clear short-lived batch directory snapshots as soon as no upload is active or settling,
        // even if unrelated failed/blocked records remain in queueStore.
        this.dirSnapshots.clear();
      }
    });
    this.activeUploads.set(path, task);
    this.emitQueueChange();
    return task;
  }

  async retryAllPending(
    options: { includeBlocked?: boolean } = {},
  ): Promise<{ attempted: number; uploaded: number; failed: number }> {
    if (this.queueStore.isDirty()) {
      await this.queueStore.flush();
      this.emitQueueChange();
    }

    if (!this.settings.allowUpload) {
      return { attempted: 0, uploaded: 0, failed: 0 };
    }

    const includeBlocked = Boolean(options.includeBlocked);
    const records = this.queueStore.list().filter((rec) => {
      if (!includeBlocked && rec.blocked) return false;
      return true;
    });

    if (includeBlocked) {
      for (const rec of records) {
        if (rec.blocked) {
          this.queueStore.patch(rec.path, { blocked: undefined });
        }
      }
    }

    const outcomes = await Promise.all(
      records.map((rec) => this.triggerUploadForPath(rec.path)),
    );

    let uploaded = 0;
    let failed = 0;
    for (const o of outcomes) {
      if (o.status === "uploaded") uploaded++;
      else if (o.status === "failed") failed++;
    }
    return { attempted: records.length, uploaded, failed };
  }

  /**
   * Scans enabled rules against remote listings and enqueues non-empty
   * local-only files that do not yet exist on remote when allowUpload is enabled.
   */
  async scanAndEnqueueLocalOnlyFiles(): Promise<{
    enqueued: number;
    skippedRemoteExisting: number;
    errors: string[];
  }> {
    let enqueued = 0;
    let skippedRemoteExisting = 0;
    const errors: string[] = [];

    if (!this.settings.allowUpload) {
      return { enqueued, skippedRemoteExisting, errors };
    }

    const enabledRules = this.settings.rules.filter(
      (r) => r.enabled && isRuleConfigured(r, this.secrets),
    );

    const tasks: Array<Promise<UploadOutcome>> = [];

    for (const rule of enabledRules) {
      if (this.destroyed) break;
      const localFolder = normalizeFolder(rule.localFolder);
      if (!localFolder) continue;

      const provider = getProviderForRule(rule);
      const listResult = await provider.list(rule, {
        extensions: this.settings.extensions,
        requestFn: this.requestFn ?? requestUrl,
        secrets: this.secrets,
        isCancelled: () => this.destroyed,
        log: this.logFn,
        retryDelayBaseMs: this.retryDelayBaseMs,
      });

      if (!listResult.complete) {
        for (const err of listResult.errors) {
          errors.push(redactRuleSecrets(err, rule, this.secrets));
        }
        continue;
      }

      const remotePaths = new Set(
        listResult.entries.map((e) => `${localFolder}/${e.relativePath}`),
      );
      const prefix = `${localFolder}/`;

      for (const file of this.app.vault.getFiles()) {
        if (this.destroyed) break;
        if (!file.path.startsWith(prefix)) continue;
        if (file.stat.size <= 0) continue;
        if (!isExtensionAllowed(file.path, this.settings.extensions)) continue;

        const owner = resolveRemoteTarget(
          file.path,
          this.settings.rules,
          this.secrets,
        );
        if (!owner || owner.rule.id !== rule.id) continue;

        if (remotePaths.has(file.path)) {
          skippedRemoteExisting++;
          continue;
        }
        if (this.isPathPending(file.path)) continue;

        // Remote absence was just confirmed by a complete provider.list() — skip redundant stat RTT.
        if (
          this.enqueueFile(file, { immediate: true, skipRemoteCheck: true })
        ) {
          enqueued++;
          const active = this.activeUploads.get(file.path);
          if (active) tasks.push(active);
        }
      }
    }

    await Promise.all(tasks);
    return { enqueued, skippedRemoteExisting, errors };
  }

  clearPendingQueue(): number {
    for (const path of Array.from(this.settleTimers.keys())) {
      this.cancelSettleTimer(path);
    }
    this.dirSnapshots.clear();
    const cleared = this.queueStore.clear();
    this.emitQueueChange();
    return cleared;
  }

  private getDirSnapshotKey(ruleId: string, parentDir: string): string {
    return `${ruleId}:${parentDir}`;
  }

  private recordUploadedInDirSnapshot(
    ruleId: string,
    relativePath: string,
    byteLength: number,
  ): void {
    const parentDir = getParentRelativeDir(relativePath);
    const snap = this.dirSnapshots.get(this.getDirSnapshotKey(ruleId, parentDir));
    if (snap && snap.entries && Date.now() <= snap.expiresAt) {
      snap.entries.set(relativePath, {
        exists: true,
        contentLength: byteLength,
      });
    }
  }

  private async resolveRemoteExistence(
    rule: FolderRule,
    provider: RemoteProvider<FolderRule>,
    targetRelativePath: string,
    transferCtx: ObjectTransferContext,
  ): Promise<RemoteObjectStat> {
    const parentDir = getParentRelativeDir(targetRelativePath);
    const dirKey = this.getDirSnapshotKey(rule.id, parentDir);
    const now = Date.now();

    const cached = this.dirSnapshots.get(dirKey);
    if (cached) {
      if (now <= cached.expiresAt) {
        if (cached.entries !== null) {
          return cached.entries.get(targetRelativePath) ?? { exists: false };
        }
        // Negative batch marker (e.g. page budget exceeded or list error): go straight to per-file statObject.
        return provider.statObject(rule, targetRelativePath, transferCtx);
      }
      this.dirSnapshots.delete(dirKey);
    }

    const existingInFlight = this.inFlightDirLists.get(dirKey);
    if (existingInFlight) {
      const map = await existingInFlight;
      if (map !== null) {
        return map.get(targetRelativePath) ?? { exists: false };
      }
      return provider.statObject(rule, targetRelativePath, transferCtx);
    }

    if (typeof provider.listDirectory === "function") {
      const localFolder = normalizeFolder(rule.localFolder);
      const dirVaultPrefix = parentDir
        ? `${localFolder}/${parentDir}/`
        : `${localFolder}/`;

      let batchCount = 0;
      for (const rec of this.queueStore.list()) {
        if (rec.blocked || rec.ruleId !== rule.id) continue;
        if (!rec.path.startsWith(dirVaultPrefix)) continue;
        if (rec.path.slice(dirVaultPrefix.length).includes("/")) continue;
        batchCount++;
      }

      let localTotalInDir = 0;
      for (const f of this.app.vault.getFiles()) {
        if (!f.path.startsWith(dirVaultPrefix)) continue;
        if (f.path.slice(dirVaultPrefix.length).includes("/")) continue;
        localTotalInDir++;
      }
      const existingLocalInDir = Math.max(0, localTotalInDir - batchCount);
      const threshold = computeBatchListThreshold(existingLocalInDir);

      if (batchCount >= threshold) {
        const maxPages = Math.max(1, Math.floor(batchCount / 3));
        this.logFn(
          `Using batch directory list for "${parentDir || "/"}" (batch=${batchCount}, existingLocal=${existingLocalInDir}, threshold=${threshold}, maxPages=${maxPages})`,
        );

        const listPromise = provider
          .listDirectory(rule, parentDir, {
            ...transferCtx,
            maxPages,
          })
          .catch((err) => {
            if (err instanceof TransferCancelledError || this.destroyed) {
              throw err;
            }
            const rawMsg = err instanceof Error ? err.message : String(err);
            this.logFn(
              `Batch directory list for "${parentDir || "/"}" failed (${redactRuleSecrets(rawMsg, rule, this.secrets)}); falling back to per-file stat`,
            );
            return null;
          });

        this.inFlightDirLists.set(dirKey, listPromise);
        let map: Map<string, RemoteObjectStat> | null = null;
        try {
          map = await listPromise;
        } finally {
          if (this.inFlightDirLists.get(dirKey) === listPromise) {
            this.inFlightDirLists.delete(dirKey);
          }
        }

        if (!this.destroyed) {
          this.dirSnapshots.set(dirKey, {
            entries: map,
            expiresAt: Date.now() + DIR_SNAPSHOT_TTL_MS,
          });
        }
        if (map !== null) {
          return map.get(targetRelativePath) ?? { exists: false };
        }
      }
    }

    return provider.statObject(rule, targetRelativePath, transferCtx);
  }

  private async renameLocalFileWithLinkUpdate(
    file: TFile,
    newPath: string,
  ): Promise<void> {
    const fileManager = this.app.fileManager as Partial<{
      renameFile: (f: TAbstractFile, path: string) => Promise<void>;
    }>;
    if (typeof fileManager?.renameFile === "function") {
      await fileManager.renameFile(file, newPath);
      return;
    }
    await this.app.vault.rename(file, newPath);
  }

  private async uploadRecordPath(
    initialPath: string,
    options: { skipRemoteCheck?: boolean } = {},
    hooks: {
      onActivePathAdded: (extraPath: string) => void;
      requestRequeue: (nextPath: string) => void;
    },
  ): Promise<UploadOutcome> {
    if (this.destroyed) {
      return { status: "cancelled", path: initialPath };
    }

    let currentPath = initialPath;
    let renamedFrom: string | undefined;

    await this.acquireSlot();
    try {
      if (this.destroyed) {
        return { status: "cancelled", path: currentPath };
      }
      if (!this.settings.allowUpload) {
        return {
          status: "skipped",
          path: currentPath,
          reason: "Uploads disabled",
        };
      }

      let record = this.queueStore.get(currentPath);
      if (!record) {
        return {
          status: "skipped",
          path: currentPath,
          reason: "No longer queued",
        };
      }

      const abstract = this.app.vault.getAbstractFileByPath(currentPath);
      if (!(abstract instanceof TFile)) {
        this.queueStore.delete(currentPath);
        return {
          status: "skipped",
          path: currentPath,
          reason: "Local file no longer exists",
        };
      }
      let currentFile = abstract;

      if (currentFile.stat.size <= 0) {
        this.queueStore.delete(currentPath);
        return {
          status: "skipped",
          path: currentPath,
          reason: "File is 0-byte placeholder",
        };
      }

      const resolved = resolveRemoteTarget(
        currentPath,
        this.settings.rules,
        this.secrets,
      );
      if (!resolved) {
        this.queueStore.patch(currentPath, {
          attempts: record.attempts + 1,
          lastError: "Matching rule is disabled or incomplete",
          blocked: true,
        });
        return {
          status: "failed",
          path: currentPath,
          reason: "Matching rule is disabled or incomplete",
        };
      }

      const rule = resolved.rule;
      if (record.ruleId !== rule.id) {
        const prevRuleId = record.ruleId;
        const oldRuleStillExists = this.settings.rules.some(
          (r) => r.id === prevRuleId,
        );
        if (oldRuleStillExists) {
          this.queueStore.patch(currentPath, {
            attempts: record.attempts + 1,
            lastError: `Rule changed (${prevRuleId} -> ${rule.id}); please clear queue if intentional`,
            blocked: true,
          });
          return {
            status: "failed",
            path: currentPath,
            reason: "Rule changed since file was queued",
          };
        }
        // Previous rule was deleted and replaced for the same folder: adopt the new rule ID cleanly.
        record =
          this.queueStore.patch(currentPath, {
            ruleId: rule.id,
            inFlight: false,
            blocked: undefined,
          }) ?? record;
      }

      const maxUploadBytes = Math.max(
        1024 * 1024,
        Math.floor(this.settings.maxUploadSizeMB * 1024 * 1024),
      );
      if (currentFile.stat.size > maxUploadBytes) {
        const msg = `File (${(currentFile.stat.size / 1024 / 1024).toFixed(1)} MiB) exceeds maxUploadSizeMB (${this.settings.maxUploadSizeMB} MiB)`;
        this.queueStore.patch(currentPath, {
          size: currentFile.stat.size,
          mtime: currentFile.stat.mtime,
          attempts: record.attempts + 1,
          lastError: msg,
          blocked: true,
        });
        this.maybeShowErrorNotice(currentFile.name, msg);
        return { status: "failed", path: currentPath, reason: msg };
      }

      const provider = getProviderForRule(rule);
      const transferCtx: ObjectTransferContext = {
        requestFn: this.requestFn,
        secrets: this.secrets,
        isCancelled: () => this.destroyed,
        log: this.logFn,
        cacheScope: this.providerCacheScope,
        retryDelayBaseMs: this.retryDelayBaseMs,
      };

      let targetRelativePath = resolved.relativePath;
      let uploadedRemoteUrl = resolved.remoteUrl;

      // Default mode (overwriteExisting === false): check remote existence first (unless freshly verified absent by list()).
      if (!this.settings.overwriteExisting && !options.skipRemoteCheck) {
        const remoteStat = await this.resolveRemoteExistence(
          rule,
          provider,
          targetRelativePath,
          transferCtx,
        );
        if (remoteStat.exists) {
          if (
            isCrashRecoveryMatch(
              record,
              { size: currentFile.stat.size, mtime: currentFile.stat.mtime },
              remoteStat,
            )
          ) {
            this.queueStore.delete(currentPath);
            this.onFileUploadedCb?.({
              path: currentPath,
              size: currentFile.stat.size,
              mtime: currentFile.stat.mtime,
              remoteUrl: uploadedRemoteUrl,
            });
            this.logFn(
              "Crash recovery: remote object already matches uploaded size, clearing pending mark:",
              currentPath,
            );
            return {
              status: "uploaded",
              path: currentPath,
              alreadyExisted: true,
              bytesUploaded: 0,
            };
          }

          if (!this.settings.allowUpload) {
            return {
              status: "skipped",
              path: currentPath,
              reason: "Uploads disabled",
            };
          }

          // Remote name collision: rename local file with millisecond timestamp
          // (0 extra remote RTTs), restore 0-byte placeholder at old path, and upload under new name.
          let renamed = buildCollisionRenameTarget(
            currentPath,
            rule,
            this.now?.(),
          );
          if (
            this.queueStore.has(renamed.vaultPath) ||
            this.activeUploads.has(renamed.vaultPath) ||
            (await this.app.vault.adapter.exists(renamed.vaultPath))
          ) {
            let foundFree = false;
            const baseNow = this.now?.();
            for (let attempt = 1; attempt <= 10; attempt++) {
              const candidate = buildCollisionRenameTarget(
                currentPath,
                rule,
                baseNow !== undefined ? baseNow + attempt : undefined,
              );
              if (
                !this.queueStore.has(candidate.vaultPath) &&
                !this.activeUploads.has(candidate.vaultPath) &&
                !(await this.app.vault.adapter.exists(candidate.vaultPath))
              ) {
                renamed = candidate;
                foundFree = true;
                break;
              }
            }
            if (!foundFree) {
              throw new Error(
                `Collision rename target already occupied locally: ${renamed.vaultPath}`,
              );
            }
          }
          const oldPath = currentPath;
          const newPath = renamed.vaultPath;

          this.suppressor.begin(oldPath);
          this.suppressor.begin(newPath);
          let renamedLocally = false;
          try {
            // Migrate queue record BEFORE rename so newPath is immediately protected.
            // newPath was verified unoccupied in queueStore above.
            this.queueStore.rename(oldPath, newPath, rule.id);
            this.queueStore.patch(newPath, { inFlight: false });
            hooks.onActivePathAdded(newPath);

            await this.renameLocalFileWithLinkUpdate(currentFile, newPath);
            renamedLocally = true;
            this.onFileRenamedCb?.(oldPath, newPath);

            // Restore 0-byte placeholder at the old path representing the existing remote object.
            if (!(await this.app.vault.adapter.exists(oldPath))) {
              await this.app.vault.createBinary(oldPath, new ArrayBuffer(0));
            }
          } catch (renameErr) {
            // Roll back queue path if local rename did not complete.
            if (!renamedLocally && this.queueStore.has(newPath)) {
              this.queueStore.rename(newPath, oldPath, rule.id);
            }
            throw renameErr;
          } finally {
            this.suppressor.end(oldPath);
            this.suppressor.end(newPath);
          }

          renamedFrom = oldPath;
          currentPath = newPath;
          targetRelativePath = renamed.relativePath;
          uploadedRemoteUrl = renamed.remoteUrl;

          const movedAbstract = this.app.vault.getAbstractFileByPath(newPath);
          if (movedAbstract instanceof TFile) {
            currentFile = movedAbstract;
          }
          record = this.queueStore.get(currentPath) ?? record;
          this.logFn(
            `Resolved remote name collision: renamed "${oldPath}" -> "${newPath}" and restored 0-byte placeholder`,
          );
        }
      }

      // Read local bytes and mark record inFlight before dispatching PUT.
      const snapshotSize = currentFile.stat.size;
      const snapshotMtime = currentFile.stat.mtime;
      const bytes = await this.app.vault.readBinary(currentFile);
      if (bytes.byteLength === 0) {
        this.queueStore.delete(currentPath);
        return {
          status: "skipped",
          path: currentPath,
          reason: "File became 0 bytes before upload",
        };
      }
      if (bytes.byteLength > maxUploadBytes) {
        const msg = `File (${(bytes.byteLength / 1024 / 1024).toFixed(1)} MiB) exceeds maxUploadSizeMB (${this.settings.maxUploadSizeMB} MiB)`;
        this.queueStore.patch(currentPath, {
          size: bytes.byteLength,
          attempts: record.attempts + 1,
          lastError: msg,
          blocked: true,
        });
        this.maybeShowErrorNotice(currentFile.name, msg);
        return { status: "failed", path: currentPath, reason: msg };
      }

      this.queueStore.patch(currentPath, {
        size: bytes.byteLength,
        mtime: snapshotMtime,
        inFlight: true,
      });
      // Ensure inFlight=true hits IndexedDB before dispatching PUT for crash recovery.
      await this.queueStore.whenPersisted();
      if (this.destroyed) {
        return { status: "cancelled", path: currentPath };
      }
      if (!this.settings.allowUpload) {
        this.queueStore.patch(currentPath, { inFlight: false });
        return {
          status: "skipped",
          path: currentPath,
          reason: "Uploads disabled",
        };
      }

      this.logFn(
        "Uploading attachment:",
        currentPath,
        "->",
        provider.buildObjectUrl(rule, targetRelativePath),
      );
      await provider.putObject(rule, targetRelativePath, bytes, transferCtx);
      this.recordUploadedInDirSnapshot(rule.id, targetRelativePath, bytes.byteLength);

      // Verify both the local file stat and the queue record still match the uploaded snapshot.
      // An older upload task must never delete a queue record for a newer local version,
      // regardless of overwriteExisting policy.
      const latestAbstract = this.app.vault.getAbstractFileByPath(currentPath);
      const latestFile =
        latestAbstract instanceof TFile ? latestAbstract : null;
      const latestRecord = this.queueStore.get(currentPath);

      const fileChangedDuringUpload =
        latestFile !== null &&
        latestFile.stat.size > 0 &&
        (latestFile.stat.size !== snapshotSize ||
          latestFile.stat.size !== bytes.byteLength ||
          latestFile.stat.mtime !== snapshotMtime);

      const recordMovedForward =
        latestRecord !== undefined &&
        (latestRecord.size !== bytes.byteLength ||
          latestRecord.mtime !== snapshotMtime ||
          !latestRecord.inFlight);

      if (fileChangedDuringUpload || recordMovedForward) {
        if (latestRecord) {
          this.queueStore.patch(currentPath, {
            size:
              latestFile && latestFile.stat.size > 0
                ? latestFile.stat.size
                : latestRecord.size,
            mtime:
              latestFile && latestFile.stat.size > 0
                ? latestFile.stat.mtime
                : latestRecord.mtime,
            inFlight: false,
            lastError: null,
            blocked: undefined,
          });
          if (!this.destroyed) {
            hooks.requestRequeue(currentPath);
          }
        }
        this.logFn(
          `Uploaded ${currentPath} (${bytes.byteLength} bytes${renamedFrom ? `, renamed from ${renamedFrom}` : ""}); newer local changes detected, re-queued`,
        );
        return {
          status: "uploaded",
          path: currentPath,
          renamedFrom,
          bytesUploaded: bytes.byteLength,
        };
      }

      // Snapshot matches both local file and queue record; safe to clear pending mark.
      if (latestRecord) {
        this.queueStore.delete(currentPath);
      }
      if (
        latestFile !== null &&
        latestFile.stat.size > 0 &&
        latestFile.stat.size === bytes.byteLength &&
        latestFile.stat.mtime === snapshotMtime &&
        uploadedRemoteUrl
      ) {
        this.onFileUploadedCb?.({
          path: currentPath,
          size: latestFile.stat.size,
          mtime: latestFile.stat.mtime,
          remoteUrl: uploadedRemoteUrl,
        });
      }
      this.logFn(
        `Uploaded ${currentPath} (${bytes.byteLength} bytes${renamedFrom ? `, renamed from ${renamedFrom}` : ""})`,
      );

      return {
        status: "uploaded",
        path: currentPath,
        renamedFrom,
        bytesUploaded: bytes.byteLength,
      };
    } catch (err) {
      if (err instanceof TransferCancelledError || this.destroyed) {
        return { status: "cancelled", path: currentPath };
      }

      const matched = resolveRemoteTarget(
        currentPath,
        this.settings.rules,
        this.secrets,
      );
      const rawReason = err instanceof Error ? err.message : String(err);
      const safeReason = matched
        ? redactRuleSecrets(rawReason, matched.rule, this.secrets)
        : rawReason;

      const cur = this.queueStore.get(currentPath);
      if (cur) {
        this.queueStore.patch(currentPath, {
          attempts: cur.attempts + 1,
          lastError: safeReason,
        });
      }

      console.warn(
        "[AttachmentsOnDemand] Failed to upload",
        currentPath,
        safeReason,
      );
      this.maybeShowErrorNotice(
        currentPath.split("/").pop() ?? currentPath,
        safeReason,
      );
      return { status: "failed", path: currentPath, reason: safeReason };
    } finally {
      this.releaseSlot();
    }
  }

  private maybeShowErrorNotice(fileName: string, reason: string): void {
    if (
      this.settings.showErrorNotices &&
      Date.now() - this.lastErrorNoticeAt > 3000
    ) {
      this.lastErrorNoticeAt = Date.now();
      new Notice(
        `Attachments On-Demand: failed to upload ${fileName} (${reason})`,
      );
    }
  }

  destroy(): void {
    this.destroyed = true;
    for (const path of Array.from(this.settleTimers.keys())) {
      this.cancelSettleTimer(path);
    }
    this.recentZeroByteCreates.clear();
    this.dirSnapshots.clear();
    while (this.waitQueue.length > 0) {
      const next = this.waitQueue.shift();
      next?.();
    }
  }
}
