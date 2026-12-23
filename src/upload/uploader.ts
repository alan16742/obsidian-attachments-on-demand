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
import type { UploadQueueStore } from "../storage";
import type { AttachmentsOnDemandSettings, FolderRule } from "../core/types";
import { InternalWriteSuppressor } from "../core/write-suppressor";
import { RemoteExistenceResolver } from "./remote-existence";
import type { UploadStats, UploadStatus } from "./types";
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
  private readonly existenceResolver: RemoteExistenceResolver;
  private readonly taskContext: UploadTaskContext;

  private readonly activeUploads = new Map<string, Promise<UploadStatus>>();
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
    this.onQueueChange = options.onQueueChange;
    this.onFileRenamedCb = options.onFileRenamed;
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
      onFileRenamed: this.onFileRenamedCb,
      onFileUploaded: this.onFileUploadedCb,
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

    this.emitQueueChange();
  }

  isPathPending(path: string): boolean {
    return this.queueStore.has(path) || this.activeUploads.has(path);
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
    return resolveRemoteTarget(filePath, this.settings.rules)?.rule ?? null;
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
      return;
    }

    // When overwriteExisting is enabled, in-place edits (or overwriting a 0-byte placeholder)
    // can safely overwrite the remote object without renaming the file under an open editor.
    if (
      this.settings.allowUpload &&
      this.settings.overwriteExisting &&
      file.stat.size > 0 &&
      this.matchRule(file.path)
    ) {
      this.enqueueFile(file);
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
    options: { skipRemoteCheck?: boolean } = {},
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

  /**
   * Scans enabled rules against remote listings and enqueues non-empty
   * local-only files that do not yet exist on remote when allowUpload is enabled.
   */
  async scanAndEnqueueLocalOnlyFiles(): Promise<{
    enqueued: number;
    uploaded: number;
    failed: number;
    skippedRemoteExisting: number;
    errors: string[];
  }> {
    let enqueued = 0;
    let skippedRemoteExisting = 0;
    const errors: string[] = [];

    if (!this.settings.allowUpload) {
      return {
        enqueued,
        uploaded: 0,
        failed: 0,
        skippedRemoteExisting,
        errors,
      };
    }

    const enabledRules = this.settings.rules.filter((r) => r.enabled);
    const tasks: Array<Promise<UploadStatus>> = [];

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

      for (const { file } of iterRuleFiles(
        this.app.vault.getFiles(),
        rule,
        this.settings.extensions,
        this.settings.rules,
      )) {
        if (this.destroyed) break;
        if (file.stat.size <= 0) continue;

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

    const outcomes = await Promise.all(tasks);
    return {
      enqueued,
      ...countUploadOutcomes(outcomes),
      skippedRemoteExisting,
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
