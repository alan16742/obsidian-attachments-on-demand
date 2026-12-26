import {
  Notice,
  requestUrl,
  TFile,
  type App,
  type TAbstractFile,
} from "obsidian";
import { ConcurrencyLimiter } from "../core/concurrency-limiter";
import { getProviderForRule, type RequestUrlFn } from "../providers";
import {
  isExtensionAllowed,
  iterRuleFiles,
  normalizeFolder,
  resolveRemoteTarget,
} from "../core/rules";
import {
  createObsidianSecretResolver,
  redactRuleSecrets,
  type SecretResolver,
} from "../core/secrets";
import type {
  LruManagedEntry,
  ManagedFileFingerprint,
  UploadQueueStore,
} from "../storage";
import type { AttachmentsOnDemandSettings, FolderRule } from "../core/types";
import { InternalWriteSuppressor } from "../core/write-suppressor";
import type { RemoteEntry } from "../providers/types";
import { classifyExistingRemoteFile } from "./conflict";
import { RemoteExistenceResolver } from "./remote-existence";
import type {
  ConflictRecord,
  LocalOnlyFileRecord,
  PendingUploadRecord,
  StaleRemoteCopyRecord,
  UploadStats,
  UploadStatus,
} from "./types";
import {
  executeUploadTask,
  type UploadedFileMetadata,
  type UploadTaskContext,
} from "./upload-task";

export type { UploadedFileMetadata } from "./upload-task";

const DEFAULT_SETTLE_DELAY_MS = 400;
const MAX_SETTLE_CHECKS = 8;
const ZERO_BYTE_WATCH_TTL_MS = 10_000;

function countUploadOutcomes(outcomes: UploadStatus[]): {
  uploaded: number;
  failed: number;
} {
  let uploaded = 0;
  let failed = 0;
  for (const status of outcomes) {
    if (status === "uploaded") uploaded++;
    else if (status === "failed") failed++;
  }
  return { uploaded, failed };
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
  getBaseline?: (path: string) => LruManagedEntry | undefined;
  onAdoptBaseline?: (path: string, meta: ManagedFileFingerprint) => void;
  onQueueChange?: (stats: UploadStats) => void;
  onConflictsChange?: (conflicts: ConflictRecord[]) => void;
  onLocalOnlyFilesChange?: (entries: LocalOnlyFileRecord[]) => void;
  onStaleRemoteCopiesChange?: (entries: StaleRemoteCopyRecord[]) => void;
  onStaleRemoteCopyDetected?: (entry: StaleRemoteCopyRecord) => void;
  onPlaceholderRenamed?: (oldPath: string, newPath: string) => void;
  onRemoteUpdatedFile?: (file: TFile) => Promise<boolean>;
  onFileRenamed?: (oldPath: string, newPath: string) => void;
  onCollisionRenamed?: (oldPath: string, newPath: string) => void;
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
  private readonly getBaseline?: (path: string) => LruManagedEntry | undefined;
  private readonly onAdoptBaseline?: (
    path: string,
    meta: ManagedFileFingerprint,
  ) => void;
  private readonly onQueueChange?: (stats: UploadStats) => void;
  private readonly onConflictsChange?: (conflicts: ConflictRecord[]) => void;
  private readonly onLocalOnlyFilesChange?: (
    entries: LocalOnlyFileRecord[],
  ) => void;
  private readonly onStaleRemoteCopiesChange?: (
    entries: StaleRemoteCopyRecord[],
  ) => void;
  private readonly onStaleRemoteCopyDetected?: (
    entry: StaleRemoteCopyRecord,
  ) => void;
  private readonly onPlaceholderRenamedCb?: (
    oldPath: string,
    newPath: string,
  ) => void;
  private readonly onRemoteUpdatedFile?: (file: TFile) => Promise<boolean>;
  private readonly onFileRenamedCb?: (oldPath: string, newPath: string) => void;
  private readonly onCollisionRenamedCb?: (
    oldPath: string,
    newPath: string,
  ) => void;
  private readonly onFileUploadedCb?: (info: UploadedFileMetadata) => void;
  private readonly existenceResolver: RemoteExistenceResolver;
  private readonly taskContext: UploadTaskContext;

  private readonly activeUploads = new Map<string, Promise<UploadStatus>>();
  private readonly conflicts = new Map<string, ConflictRecord>();
  private readonly localOnlyFiles = new Map<string, LocalOnlyFileRecord>();
  private readonly staleRemoteCopies = new Map<string, StaleRemoteCopyRecord>();
  private readonly settleTimers = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; checks: number }
  >();
  private readonly recentZeroByteCreates = new Map<string, number>();
  private providerCacheScope: object = {};
  private readonly limiter: ConcurrencyLimiter;
  private wasUploadAllowed: boolean;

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
    this.getBaseline = options.getBaseline;
    this.onAdoptBaseline = options.onAdoptBaseline;
    this.onQueueChange = options.onQueueChange;
    this.onConflictsChange = options.onConflictsChange;
    this.onLocalOnlyFilesChange = options.onLocalOnlyFilesChange;
    this.onStaleRemoteCopiesChange = options.onStaleRemoteCopiesChange;
    this.onStaleRemoteCopyDetected = options.onStaleRemoteCopyDetected;
    this.onPlaceholderRenamedCb = options.onPlaceholderRenamed;
    this.onRemoteUpdatedFile = options.onRemoteUpdatedFile;
    this.onFileRenamedCb = options.onFileRenamed;
    this.onCollisionRenamedCb = options.onCollisionRenamed;
    this.onFileUploadedCb = options.onFileUploaded;
    this.wasUploadAllowed = settings.allowUpload;
    this.limiter = new ConcurrencyLimiter(
      () => this.settings.maxConcurrentFiles,
    );

    this.existenceResolver = new RemoteExistenceResolver({
      vault: this.app.vault,
      listPendingRecords: () => this.queueStore.list(),
      secrets: this.secrets,
      isDestroyed: () => this.destroyed,
      log: this.logFn,
    });

    this.taskContext = {
      app: this.app,
      getSettings: () => this.settings,
      queueStore: this.queueStore,
      suppressor: this.suppressor,
      secrets: this.secrets,
      existenceResolver: this.existenceResolver,
      activeUploads: this.activeUploads,
      requestFn: this.requestFn,
      getProviderCacheScope: () => this.providerCacheScope,
      retryDelayBaseMs: this.retryDelayBaseMs,
      now: this.now,
      isDestroyed: () => this.destroyed,
      log: this.logFn,
      getBaseline: this.getBaseline,
      onFileRenamed: this.onFileRenamedCb,
      onCollisionRenamed: this.onCollisionRenamedCb,
      onFileUploaded: this.onFileUploadedCb,
      onConflict: (conflict) => this.recordConflict(conflict),
      onConflictResolved: (path) => this.clearConflict(path),
      onErrorNotice: (fileName, reason) =>
        this.maybeShowErrorNotice(fileName, reason),
    };
  }

  updateSettings(settings: AttachmentsOnDemandSettings): void {
    const wasAllowed = this.wasUploadAllowed;
    this.settings = settings;
    this.wasUploadAllowed = settings.allowUpload;
    // Replacing the opaque cache scope resets any provider-internal session caches cleanly.
    this.providerCacheScope = {};
    this.existenceResolver.clear();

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

    const enabledRuleIds = new Set(
      settings.rules.filter((r) => r.enabled).map((r) => r.id),
    );
    let localOnlyPruned = false;
    for (const [path, rec] of Array.from(this.localOnlyFiles.entries())) {
      if (!enabledRuleIds.has(rec.ruleId)) {
        this.localOnlyFiles.delete(path);
        localOnlyPruned = true;
      }
    }
    if (localOnlyPruned) {
      this.emitLocalOnlyFilesChange();
    }

    this.emitQueueChange();
  }

  isPathPending(path: string): boolean {
    return this.queueStore.has(path) || this.activeUploads.has(path);
  }

  getActiveUploadPaths(): string[] {
    return Array.from(this.activeUploads.keys()).sort();
  }

  getPendingRecords(): PendingUploadRecord[] {
    return this.queueStore.list();
  }

  countPendingForRule(ruleId: string): number {
    let count = 0;
    for (const rec of this.queueStore.list()) {
      if (rec.ruleId === ruleId) count++;
    }
    return count;
  }

  async retryPendingUpload(path: string): Promise<UploadStatus> {
    if (!this.settings.allowUpload) return "skipped";
    const rec = this.queueStore.get(path);
    if (!rec) return "skipped";
    if (rec.blocked) {
      this.queueStore.patch(path, { blocked: undefined, inFlight: false });
      this.emitQueueChange();
    }
    return this.triggerUploadForPath(path);
  }

  removePendingUpload(path: string): boolean {
    this.cancelSettleTimer(path);
    const removed = this.queueStore.delete(path);
    if (removed) {
      this.emitQueueChange();
    }
    return removed;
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

  private emitConflictsChange(): void {
    this.onConflictsChange?.(this.getConflicts());
  }

  private emitLocalOnlyFilesChange(): void {
    this.onLocalOnlyFilesChange?.(this.getLocalOnlyFiles());
  }

  private emitStaleRemoteCopiesChange(): void {
    this.onStaleRemoteCopiesChange?.(this.getStaleRemoteCopies());
  }

  getLocalOnlyFiles(): LocalOnlyFileRecord[] {
    return Array.from(this.localOnlyFiles.values()).sort((a, b) =>
      a.path.localeCompare(b.path),
    );
  }

  setLocalOnlyFilesForRule(
    ruleId: string,
    files: ReadonlyArray<{ path: string; size: number }>,
  ): void {
    let changed = false;
    const nextByPath = new Map<string, { path: string; size: number }>();
    for (const f of files) {
      if (f.size > 0 && !this.isPathPending(f.path)) {
        nextByPath.set(f.path, f);
      }
    }
    for (const [path, rec] of Array.from(this.localOnlyFiles.entries())) {
      if (rec.ruleId === ruleId && !nextByPath.has(path)) {
        this.localOnlyFiles.delete(path);
        changed = true;
      }
    }
    const now = this.now ? this.now() : Date.now();
    for (const [path, f] of nextByPath) {
      const prev = this.localOnlyFiles.get(path);
      if (!prev || prev.ruleId !== ruleId || prev.size !== f.size) {
        this.localOnlyFiles.set(path, {
          path,
          ruleId,
          size: f.size,
          detectedAt: prev?.detectedAt ?? now,
        });
        changed = true;
      }
    }
    if (changed) {
      this.emitLocalOnlyFilesChange();
    }
  }

  dismissLocalOnlyFiles(paths: Iterable<string>): number {
    let removed = 0;
    for (const path of paths) {
      if (this.localOnlyFiles.delete(path)) removed++;
    }
    if (removed > 0) this.emitLocalOnlyFilesChange();
    return removed;
  }

  async uploadLocalOnlyFile(path: string): Promise<UploadStatus> {
    if (!this.settings.allowUpload) return "skipped";
    const abstract = this.app.vault.getAbstractFileByPath(path);
    if (!(abstract instanceof TFile) || abstract.stat.size <= 0) {
      if (this.localOnlyFiles.delete(path)) {
        this.emitLocalOnlyFilesChange();
      }
      return "skipped";
    }
    // Keep skipRemoteCheck=false so a newly arrived remote object since the last refresh
    // goes through normal collision protection rather than blind overwrite.
    const enqueued = this.enqueueFile(abstract, {
      immediate: true,
      skipRemoteCheck: false,
    });
    if (!enqueued) return "skipped";
    const task = this.activeUploads.get(path);
    return task ? await task : "skipped";
  }

  getStaleRemoteCopies(): StaleRemoteCopyRecord[] {
    return Array.from(this.staleRemoteCopies.values()).sort((a, b) =>
      a.oldPath.localeCompare(b.oldPath),
    );
  }

  dismissStaleRemoteCopies(oldPaths: Iterable<string>): number {
    let removed = 0;
    for (const oldPath of oldPaths) {
      if (this.staleRemoteCopies.delete(oldPath)) removed++;
    }
    if (removed > 0) this.emitStaleRemoteCopiesChange();
    return removed;
  }

  private updateStaleLinksOnRename(oldPath: string, newPath: string): boolean {
    let changed = false;
    let chained = false;
    for (const [key, entry] of Array.from(this.staleRemoteCopies.entries())) {
      if (entry.newPath !== oldPath) continue;
      chained = true;
      if (entry.oldPath === newPath) {
        this.staleRemoteCopies.delete(key);
      } else {
        this.staleRemoteCopies.set(key, { ...entry, newPath });
      }
      changed = true;
    }
    if (this.staleRemoteCopies.delete(newPath)) {
      changed = true;
    }
    if (changed) {
      this.emitStaleRemoteCopiesChange();
    }
    return chained;
  }

  getConflicts(): ConflictRecord[] {
    return Array.from(this.conflicts.values()).sort((a, b) =>
      a.path.localeCompare(b.path),
    );
  }

  private recordConflict(conflict: ConflictRecord): void {
    this.conflicts.set(conflict.path, conflict);
    this.emitConflictsChange();
  }

  clearConflict(path: string): boolean {
    if (!this.conflicts.delete(path)) return false;
    this.emitConflictsChange();
    return true;
  }

  async resolveConflictByUpload(path: string): Promise<UploadStatus> {
    const abstract = this.app.vault.getAbstractFileByPath(path);
    if (!(abstract instanceof TFile) || abstract.stat.size <= 0) {
      this.clearConflict(path);
      return "skipped";
    }
    const enqueued = this.enqueueFile(abstract, {
      immediate: true,
      skipRemoteCheck: true,
      forceOverwrite: true,
    });
    if (!enqueued) return "skipped";
    const task = this.activeUploads.get(path);
    if (!task) return "skipped";
    const status = await task;
    if (status === "uploaded") {
      this.clearConflict(path);
    }
    return status;
  }

  private matchRule(filePath: string): FolderRule | null {
    if (!isExtensionAllowed(filePath, this.settings.extensions)) return null;
    return resolveRemoteTarget(filePath, this.settings.rules)?.rule ?? null;
  }

  onFileCreated(file: TAbstractFile): void {
    if (this.destroyed || !(file instanceof TFile)) return;
    if (this.staleRemoteCopies.delete(file.path)) {
      this.emitStaleRemoteCopiesChange();
    }
    if (!this.settings.allowUpload) return;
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

    const localOnly = this.localOnlyFiles.get(file.path);
    if (localOnly) {
      if (file.stat.size <= 0) {
        this.localOnlyFiles.delete(file.path);
        this.emitLocalOnlyFilesChange();
      } else if (localOnly.size !== file.stat.size) {
        this.localOnlyFiles.set(file.path, {
          ...localOnly,
          size: file.stat.size,
        });
        this.emitLocalOnlyFilesChange();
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
      return;
    }

    // For files with a known remote baseline, enqueue in-place edits so executeUploadTask
    // can fast-forward when remoteVersion matches or surface a conflict otherwise.
    if (
      this.settings.allowUpload &&
      file.stat.size > 0 &&
      this.matchRule(file.path) &&
      this.getBaseline?.(file.path)
    ) {
      this.enqueueFile(file);
    }
  }

  onFileDeleted(path: string): void {
    this.recentZeroByteCreates.delete(path);
    this.cancelSettleTimer(path);
    this.clearConflict(path);
    if (this.localOnlyFiles.delete(path)) {
      this.emitLocalOnlyFilesChange();
    }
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
    this.clearConflict(oldPath);
    this.clearConflict(file.path);
    if (!(file instanceof TFile)) return;

    const hadPending = this.queueStore.has(oldPath);
    this.cancelSettleTimer(oldPath);

    const newRule = this.matchRule(file.path);
    if (oldPath !== file.path) {
      this.updateStaleLinksOnRename(oldPath, file.path);
      const prevLocalOnly = this.localOnlyFiles.get(oldPath);
      if (prevLocalOnly) {
        this.localOnlyFiles.delete(oldPath);
        if (!this.settings.allowUpload && newRule && file.stat.size > 0) {
          this.localOnlyFiles.set(file.path, {
            ...prevLocalOnly,
            path: file.path,
            ruleId: newRule.id,
            size: file.stat.size,
          });
        }
        this.emitLocalOnlyFilesChange();
      }
    }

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

    if (
      oldPath !== file.path &&
      file.stat.size === 0 &&
      !this.suppressor.isSuppressed(oldPath) &&
      !this.suppressor.isSuppressed(file.path) &&
      isExtensionAllowed(oldPath, this.settings.extensions) &&
      resolveRemoteTarget(oldPath, this.settings.rules)
    ) {
      this.onPlaceholderRenamedCb?.(oldPath, file.path);
      return;
    }

    // Track old remote copy after moving a confirmed remote-backed non-empty file.
    // Never creates a placeholder at oldPath and never auto-deletes remote storage.
    if (
      this.settings.allowUpload &&
      oldPath !== file.path &&
      file.stat.size > 0 &&
      !this.suppressor.isSuppressed(file.path) &&
      isExtensionAllowed(oldPath, this.settings.extensions)
    ) {
      const oldTarget = resolveRemoteTarget(oldPath, this.settings.rules);
      const oldBaseline = oldTarget ? this.getBaseline?.(oldPath) : undefined;
      if (
        oldTarget &&
        oldBaseline &&
        oldBaseline.remoteUrl === oldTarget.remoteUrl
      ) {
        const staleEntry: StaleRemoteCopyRecord = {
          oldPath,
          ruleId: oldTarget.rule.id,
          relativePath: oldTarget.relativePath,
          remoteUrl: oldTarget.remoteUrl,
          newPath: file.path,
          detectedAt: this.now ? this.now() : Date.now(),
        };
        this.staleRemoteCopies.set(oldPath, staleEntry);
        this.emitStaleRemoteCopiesChange();
        this.onStaleRemoteCopyDetected?.(staleEntry);
      }
    }

    // Moved or renamed non-empty file into/within a rule folder while uploads are allowed.
    if (
      this.settings.allowUpload &&
      newRule &&
      oldPath !== file.path &&
      file.stat.size > 0 &&
      !this.suppressor.isSuppressed(file.path)
    ) {
      this.enqueueFile(file);
    }
  }

  enqueueFile(
    file: TFile,
    options: {
      immediate?: boolean;
      skipRemoteCheck?: boolean;
      forceOverwrite?: boolean;
    } = {},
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

    if (this.localOnlyFiles.delete(file.path)) {
      this.emitLocalOnlyFilesChange();
    }
    this.emitQueueChange();

    if (options.immediate || this.settleDelayMs === 0) {
      void this.triggerUploadForPath(file.path, {
        skipRemoteCheck: options.skipRemoteCheck,
        forceOverwrite: options.forceOverwrite,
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

      if (abstract.stat.size <= 0 || !this.settings.allowUpload) {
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

  private triggerUploadForPath(
    path: string,
    options: { skipRemoteCheck?: boolean; forceOverwrite?: boolean } = {},
  ): Promise<UploadStatus> {
    const existing = this.activeUploads.get(path);
    if (existing) return existing;

    const trackedPaths = new Set<string>([path]);
    let requeuePath: string | null = null;

    const runWithSlot = async (): Promise<UploadStatus> => {
      if (this.destroyed) return "cancelled";
      await this.limiter.acquire();
      try {
        return await executeUploadTask(this.taskContext, path, options, {
          onActivePathAdded: (extraPath) => {
            trackedPaths.add(extraPath);
            if (!this.activeUploads.has(extraPath)) {
              this.activeUploads.set(extraPath, task);
            }
          },
          requestRequeue: (nextPath) => {
            requeuePath = nextPath;
          },
        });
      } finally {
        this.limiter.release();
      }
    };

    const task = runWithSlot().finally(() => {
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
        this.existenceResolver.clear();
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
    const records = this.queueStore
      .list()
      .filter((rec) => includeBlocked || !rec.blocked);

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
    return { attempted: records.length, ...countUploadOutcomes(outcomes) };
  }

  private clearConflictsForRule(ruleId: string): void {
    for (const [conflictPath, rec] of this.conflicts) {
      if (rec.ruleId === ruleId) this.conflicts.delete(conflictPath);
    }
  }

  private scanRuleAgainstRemote(
    rule: FolderRule,
    remoteByPath: ReadonlyMap<string, RemoteEntry>,
    handlers: {
      onPending?: () => void;
      onMissingRemote?: (file: TFile) => void;
      onExistingClassified?: (
        file: TFile,
        kind: Exclude<
          ReturnType<typeof classifyExistingRemoteFile>["kind"],
          "adopt_baseline" | "conflict"
        >,
      ) => void;
    } = {},
  ): { conflicts: number; adopted: number } {
    this.clearConflictsForRule(rule.id);
    let conflicts = 0;
    let adopted = 0;

    for (const { file } of iterRuleFiles(
      this.app.vault.getFiles(),
      rule,
      this.settings.extensions,
      this.settings.rules,
    )) {
      if (this.destroyed) break;
      if (file.stat.size <= 0) continue;
      if (this.isPathPending(file.path)) {
        handlers.onPending?.();
        continue;
      }

      const remoteEntry = remoteByPath.get(file.path);
      if (!remoteEntry) {
        handlers.onMissingRemote?.(file);
        continue;
      }

      const target = resolveRemoteTarget(file.path, this.settings.rules);
      if (!target) continue;

      const classification = classifyExistingRemoteFile({
        path: file.path,
        ruleId: rule.id,
        localStat: file.stat,
        remoteUrl: target.remoteUrl,
        remoteEntry,
        baseline: this.getBaseline?.(file.path),
        now: this.now ? this.now() : Date.now(),
      });

      if (classification.kind === "adopt_baseline") {
        this.onAdoptBaseline?.(file.path, {
          size: file.stat.size,
          mtime: file.stat.mtime,
          remoteUrl: target.remoteUrl,
          remoteVersion: classification.remoteVersion,
        });
        adopted++;
      } else if (classification.kind === "conflict") {
        this.conflicts.set(file.path, classification.conflict);
        conflicts++;
      } else {
        handlers.onExistingClassified?.(file, classification.kind);
      }
    }

    return { conflicts, adopted };
  }

  /**
   * Read-only conflict detection using a completed remote listing (e.g. from placeholder sync).
   * Never uploads or overwrites files; adopts same-size baseline matches and refreshes conflicts.
   */
  reconcileConflictsForRule(
    rule: FolderRule,
    remoteByPath: ReadonlyMap<string, RemoteEntry>,
  ): { conflicts: number; adopted: number } {
    const res = this.scanRuleAgainstRemote(rule, remoteByPath);
    this.emitConflictsChange();
    return res;
  }

  /**
   * Scans enabled rules against remote listings:
   * - Uploads local-only files missing on remote (without redundant stat RTT).
   * - Adopts same-size matches when no local baseline exists yet.
   * - Fast-forwards offline local edits when remoteVersion matches a strong baseline.
   * - Silently refreshes local files when remote changed and local is untouched.
   * - Records conflicts (both_modified, unknown_remote, weak_remote_version) without overwriting.
   */
  async scanAndEnqueueLocalOnlyFiles(): Promise<{
    enqueued: number;
    uploaded: number;
    failed: number;
    refreshed: number;
    conflicts: number;
    skippedRemoteExisting: number;
    skippedPending: number;
    errors: string[];
  }> {
    let enqueued = 0;
    let refreshed = 0;
    let skippedRemoteExisting = 0;
    let skippedPending = 0;
    const errors: string[] = [];

    if (!this.settings.allowUpload) {
      return {
        enqueued,
        uploaded: 0,
        failed: 0,
        refreshed,
        conflicts: this.conflicts.size,
        skippedRemoteExisting,
        skippedPending,
        errors,
      };
    }

    const enabledRules = this.settings.rules.filter((r) => r.enabled);
    const tasks: Array<Promise<UploadStatus>> = [];
    const refreshTasks: Array<Promise<void>> = [];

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

      const remoteByPath = new Map<string, RemoteEntry>();
      for (const entry of listResult.entries) {
        remoteByPath.set(`${localFolder}/${entry.relativePath}`, entry);
      }

      const enqueueImmediate = (file: TFile, forceOverwrite = false) => {
        if (
          this.enqueueFile(file, {
            immediate: true,
            skipRemoteCheck: true,
            forceOverwrite,
          })
        ) {
          enqueued++;
          const active = this.activeUploads.get(file.path);
          if (active) tasks.push(active);
        }
      };

      const { adopted } = this.scanRuleAgainstRemote(rule, remoteByPath, {
        onPending: () => {
          skippedPending++;
        },
        onMissingRemote: (file) => enqueueImmediate(file),
        onExistingClassified: (file, kind) => {
          if (kind === "synced") {
            skippedRemoteExisting++;
          } else if (kind === "remote_updated") {
            if (this.onRemoteUpdatedFile) {
              refreshTasks.push(
                this.onRemoteUpdatedFile(file).then((ok) => {
                  if (ok) refreshed++;
                }),
              );
            } else {
              skippedRemoteExisting++;
            }
          } else if (kind === "fast_forward_upload") {
            enqueueImmediate(file, true);
          }
        },
      });
      skippedRemoteExisting += adopted;
      this.setLocalOnlyFilesForRule(rule.id, []);
    }

    this.emitConflictsChange();
    const [outcomes] = await Promise.all([
      Promise.all(tasks),
      Promise.all(refreshTasks),
    ]);
    return {
      enqueued,
      ...countUploadOutcomes(outcomes),
      refreshed,
      conflicts: this.conflicts.size,
      skippedRemoteExisting,
      skippedPending,
      errors,
    };
  }

  clearPendingQueue(): number {
    for (const path of Array.from(this.settleTimers.keys())) {
      this.cancelSettleTimer(path);
    }
    this.existenceResolver.clear();
    const cleared = this.queueStore.clear();
    this.emitQueueChange();
    return cleared;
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
    this.existenceResolver.clear();
    this.limiter.drain();
  }
}
