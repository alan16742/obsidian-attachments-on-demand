import { around } from "monkey-around";
import { Notice, Plugin, type TFile, type Vault } from "obsidian";
import {
  dehydrateAllRules,
  dehydrateRuleFolder,
  PlaceholderHydrator,
} from "./download";
import {
  promptConfirmClearUploads,
  promptConfirmManualUpdate,
} from "./ui/confirm-modal";
import {
  createObsidianLocalDeletePolicy,
  getLocalDeleteMode,
} from "./sync/local-delete";
import { isRuleConfigured } from "./rules";
import {
  createObsidianSecretResolver,
  type SecretResolver,
} from "./secrets";
import {
  AttachmentsOnDemandSettingTab,
  formatBytes,
  sanitizeSettings,
} from "./ui/settings";
import {
  LruAccessStore,
  openObsidianLocalDb,
  UploadQueueStore,
  type LocalDatabase,
} from "./storage";
import { syncPlaceholdersForRule } from "./sync/placeholder-sync";
import type {
  AttachmentsOnDemandSettings,
  DehydrateSummary,
  FolderRule,
  SyncRuleSummary,
} from "./types";
import { AttachmentUploader } from "./upload";
import { InternalWriteSuppressor } from "./write-suppressor";

export default class AttachmentsOnDemandPlugin extends Plugin {
  settings!: AttachmentsOnDemandSettings;
  hydrator!: PlaceholderHydrator;
  uploader!: AttachmentUploader;
  secrets!: SecretResolver;
  private suppressor!: InternalWriteSuppressor;
  private localDb: LocalDatabase | null = null;
  private uploadQueueStore: UploadQueueStore | null = null;
  private statusBarEl: HTMLElement | null = null;
  private unpatchVault: (() => void) | null = null;
  private unloading = false;
  private saveQueue: Promise<void> = Promise.resolve();
  private startupUpdateTimer: ReturnType<typeof setTimeout> | null = null;
  private isSyncingPlaceholders = false;
  private lastPersistNoticeAt = 0;

  async onload(): Promise<void> {
    this.unloading = false;
    await this.loadSettings();
    if (this.unloading) return;

    this.secrets = createObsidianSecretResolver(this.app);
    const localDb = await openObsidianLocalDb(this.app, {
      onOpenError: (err) => this.handleUploadQueuePersistError(err),
    });
    if (this.unloading) {
      localDb.close();
      return;
    }
    this.localDb = localDb;

    const lruStore = new LruAccessStore(localDb.lruTable, {
      log: (m, ...a) => this.hydrator?.log(m, ...a),
    });
    const uploadQueueStore = new UploadQueueStore(localDb.uploadQueueTable, {
      onPersistError: (err) => this.handleUploadQueuePersistError(err),
    });
    this.uploadQueueStore = uploadQueueStore;

    await Promise.all([lruStore.load(), uploadQueueStore.load()]);
    if (this.unloading) {
      localDb.close();
      this.localDb = null;
      return;
    }

    this.suppressor = new InternalWriteSuppressor();

    this.hydrator = new PlaceholderHydrator(
      this.app,
      this.settings,
      undefined,
      this.secrets,
      {
        lruStore,
        suppressor: this.suppressor,
        isExternalProtected: (path) => this.uploader.isPathPending(path),
        isExcludedFromCacheUsage: (path) => this.uploader.isPathPending(path),
      },
    );

    this.uploader = new AttachmentUploader(
      this.app,
      this.settings,
      uploadQueueStore,
      {
        secrets: this.secrets,
        suppressor: this.suppressor,
        log: (m, ...a) => this.hydrator.log(m, ...a),
        onQueueChange: () => this.updateStatusBar(),
        onFileRenamed: (oldPath, newPath) =>
          this.hydrator.onFileRenamed(oldPath, newPath),
        onFileUploaded: (info) =>
          this.hydrator.markFileManaged(info.path, {
            size: info.size,
            mtime: info.mtime,
            remoteUrl: info.remoteUrl,
          }),
      },
    );

    this.statusBarEl = this.addStatusBarItem();
    this.statusBarEl.addClass("aod-status-bar");
    this.statusBarEl.addEventListener("click", () => {
      void this.retryPendingUploadsWithNotice();
    });
    this.updateStatusBar();

    this.patchVaultResourcePath();
    this.registerVaultEvents();
    this.registerCommands();
    this.addSettingTab(new AttachmentsOnDemandSettingTab(this.app, this));
    this.scheduleStartupTasks();
  }

  onunload(): void {
    this.unloading = true;
    if (this.startupUpdateTimer) {
      clearTimeout(this.startupUpdateTimer);
      this.startupUpdateTimer = null;
    }
    if (this.unpatchVault) {
      this.unpatchVault();
      this.unpatchVault = null;
    }
    if (this.uploader) {
      this.uploader.destroy();
    }
    const queueFlush = this.uploadQueueStore?.flush().catch(() => {});
    const hydratorDestroy = this.hydrator?.destroy().catch(() => {});
    const db = this.localDb;
    this.localDb = null;
    if (db) {
      void Promise.all([queueFlush, hydratorDestroy]).finally(() => {
        db.close();
      });
    }
    if (this.suppressor) {
      this.suppressor.clear();
    }
  }

  async loadSettings(): Promise<void> {
    const loaded = (await this.loadData()) as Partial<AttachmentsOnDemandSettings> | null;
    this.settings = sanitizeSettings(loaded);
  }

  async saveSettings(): Promise<void> {
    const snapshot = sanitizeSettings(this.settings);
    this.hydrator?.updateSettings(snapshot);
    this.uploader?.updateSettings(snapshot);
    this.saveQueue = this.saveQueue
      .catch(() => {})
      .then(() => this.saveData(snapshot));
    await this.saveQueue;
  }

  private isPathProtected(path: string): boolean {
    return (
      this.hydrator.isPathPending(path) || this.uploader.isPathPending(path)
    );
  }

  private handleUploadQueuePersistError(err: Error): void {
    console.warn(
      "[AttachmentsOnDemand] Failed to persist pending upload queue:",
      err.message,
    );
    if (Date.now() - this.lastPersistNoticeAt > 5000) {
      this.lastPersistNoticeAt = Date.now();
      new Notice(
        `Attachments On-Demand: failed to save pending upload queue (${err.message}). Pending uploads remain active in memory until Obsidian restarts.`,
      );
    }
    this.updateStatusBar();
  }

  private updateStatusBar(): void {
    if (!this.statusBarEl || !this.uploader) return;
    const stats = this.uploader.getStats();
    if (stats.pending === 0 && stats.active === 0 && !stats.persistError) {
      this.statusBarEl.setText("");
      this.statusBarEl.style.display = "none";
      return;
    }
    this.statusBarEl.style.display = "";
    const failedTotal = stats.failed + stats.blocked;
    if (stats.persistError) {
      this.statusBarEl.setText(`AOD ↑ ${stats.pending} (save failed)`);
      this.statusBarEl.setAttribute(
        "title",
        `Attachments On-Demand: failed to save upload queue (${stats.persistError}). Click to retry.`,
      );
    } else if (!this.settings.allowUpload && stats.active === 0) {
      this.statusBarEl.setText(`AOD ↑ ${stats.pending} (paused)`);
      this.statusBarEl.setAttribute(
        "title",
        "Attachments On-Demand: uploads paused (enable Allow uploads or clear pending queue)",
      );
    } else if (failedTotal > 0) {
      this.statusBarEl.setText(
        `AOD ↑ ${stats.pending} (${failedTotal} failed)`,
      );
      this.statusBarEl.setAttribute(
        "title",
        "Attachments On-Demand: click to retry pending uploads",
      );
    } else {
      this.statusBarEl.setText(`AOD ↑ ${stats.pending}`);
      this.statusBarEl.setAttribute(
        "title",
        "Attachments On-Demand: uploading attachments (click to retry)",
      );
    }
  }

  private async retryPendingUploadsWithNotice(): Promise<void> {
    const statsBefore = this.uploader.getStats();
    if (statsBefore.pending === 0 && !statsBefore.persistError) {
      new Notice("Attachments On-Demand: no pending uploads.");
      return;
    }
    const res = await this.uploader.retryAllPending({ includeBlocked: true });
    if (res.attempted === 0) {
      const statsAfter = this.uploader.getStats();
      new Notice(
        statsAfter.persistError
          ? `Attachments On-Demand: upload queue still failed to save (${statsAfter.persistError}).`
          : !this.settings.allowUpload
            ? `Attachments On-Demand: ${statsAfter.pending} pending upload(s) paused (Allow uploads is disabled).`
            : "Attachments On-Demand: upload queue state saved.",
      );
      return;
    }
    new Notice(
      `Attachments On-Demand: retried ${res.attempted} upload(s) (${res.uploaded} uploaded, ${res.failed} failed).`,
    );
  }

  private scheduleStartupTasks(): void {
    this.app.workspace.onLayoutReady(() => {
      if (this.unloading) return;

      // Reconcile persisted managed-cache records against the indexed vault
      // so files deleted, dehydrated, or overwritten offline drop stale marks.
      this.hydrator.reconcileManagedCache();

      // Register create/modify listeners ONLY after layout ready so initial vault indexing never triggers uploads.
      this.registerEvent(
        this.app.vault.on("create", (file) => {
          this.uploader.onFileCreated(file);
        }),
      );
      this.registerEvent(
        this.app.vault.on("modify", (file) => {
          this.hydrator.onFileModified(file);
          this.uploader.onFileModified(file);
        }),
      );

      // Resume any pending uploads persisted from a previous session.
      if (this.uploader.getStats().pending > 0) {
        this.hydrator.log(
          `Resuming ${this.uploader.getStats().pending} pending upload(s) after layout ready`,
        );
        void this.uploader.retryAllPending({ includeBlocked: false });
      }

      const latestDelay = this.settings.autoUpdateDelaySeconds;
      const hasDelay = Number.isFinite(latestDelay) && latestDelay > 0;

      if (!hasDelay) {
        this.hydrator.log(
          "Cleaning up stale temporary files after layout ready",
        );
        void this.hydrator.cleanupStaleTempFiles();
        return;
      }

      this.hydrator.log(
        `Scheduling startup temp cleanup and placeholder update in ${latestDelay}s`,
      );
      this.startupUpdateTimer = setTimeout(() => {
        this.startupUpdateTimer = null;
        if (this.unloading) return;
        void this.hydrator.cleanupStaleTempFiles();
        void this.updateAllPlaceholders({ quiet: true });
      }, latestDelay * 1000);
    });
  }

  private formatSyncSummaryNotice(
    label: string,
    summary: SyncRuleSummary,
  ): string {
    const parts: string[] = [
      `${summary.created} created`,
      `${summary.skippedExisting} skipped existing`,
    ];
    if (summary.removedPlaceholders > 0) {
      parts.push(
        `${summary.removedPlaceholders} stale ${summary.removedPlaceholders === 1 ? "placeholder" : "placeholders"} deleted`,
      );
    }
    if (summary.removedLocalFiles > 0) {
      parts.push(
        `${summary.removedLocalFiles} local ${summary.removedLocalFiles === 1 ? "file" : "files"} removed`,
      );
    }
    if (summary.protectedSkipped > 0) {
      parts.push(
        `${summary.protectedSkipped} pending ${summary.protectedSkipped === 1 ? "upload" : "uploads"} preserved`,
      );
    }
    if (summary.errors.length > 0) {
      parts.push(
        `${summary.errors.length} ${summary.errors.length === 1 ? "error" : "errors"}`,
      );
    }
    return `Attachments On-Demand ("${summary.localFolder || label}"): ${parts.join(", ")}.`;
  }

  async updateRulePlaceholders(
    rule: FolderRule,
    options: { quiet?: boolean; skipConfirm?: boolean } = {},
  ): Promise<SyncRuleSummary | null> {
    const quiet = Boolean(options.quiet);
    const skipConfirm = Boolean(options.skipConfirm);
    if (!quiet && !skipConfirm) {
      const confirmed = await promptConfirmManualUpdate(
        this.app,
        getLocalDeleteMode(this.app),
      );
      if (!confirmed || this.unloading) return null;
    }

    const label = rule.localFolder || rule.id;
    if (!quiet) {
      new Notice(`Attachments On-Demand: updating placeholders for "${label}"...`);
    }
    const deletePolicy = createObsidianLocalDeletePolicy(this.app, {
      pruneLocalFiles: !quiet,
    });
    const summary = await syncPlaceholdersForRule(
      this.app.vault,
      rule,
      this.settings.extensions,
      {
        isCancelled: () => this.unloading,
        log: (m, ...a) => this.hydrator.log(m, ...a),
        allRules: this.settings.rules,
        isProtected: (path) => this.isPathProtected(path),
        suppressor: this.suppressor,
        secrets: this.secrets,
        deletePolicy,
      },
    );

    const hasChanges =
      summary.created > 0 ||
      summary.removedPlaceholders > 0 ||
      summary.removedLocalFiles > 0;
    const hasErrors = summary.errors.length > 0;

    if (
      !quiet ||
      hasChanges ||
      (hasErrors && this.settings.showErrorNotices)
    ) {
      new Notice(this.formatSyncSummaryNotice(label, summary));
    }
    if (hasErrors) {
      console.warn("[AttachmentsOnDemand] Update errors:", summary.errors);
    }
    return summary;
  }

  async updateAllPlaceholders(
    options: { quiet?: boolean } = {},
  ): Promise<SyncRuleSummary[]> {
    const quiet = Boolean(options.quiet);
    if (this.isSyncingPlaceholders) {
      if (!quiet) {
        new Notice("Attachments On-Demand: placeholder update already in progress.");
      }
      return [];
    }
    const enabledRules = this.settings.rules.filter(
      (r) => r.enabled && isRuleConfigured(r, this.secrets),
    );
    if (enabledRules.length === 0) {
      if (!quiet) {
        new Notice(
          "Attachments On-Demand: no enabled, fully configured folder mapping rules.",
        );
      }
      return [];
    }

    if (!quiet) {
      const confirmed = await promptConfirmManualUpdate(
        this.app,
        getLocalDeleteMode(this.app),
      );
      if (!confirmed || this.unloading) return [];
    }

    this.isSyncingPlaceholders = true;
    try {
      const results: SyncRuleSummary[] = [];
      for (const rule of enabledRules) {
        if (this.unloading) break;
        const summary = await this.updateRulePlaceholders(rule, {
          quiet,
          skipConfirm: true,
        });
        if (summary) results.push(summary);
      }
      return results;
    } finally {
      this.isSyncingPlaceholders = false;
    }
  }

  async dehydrateRule(rule: FolderRule): Promise<DehydrateSummary> {
    const label = rule.localFolder || rule.id;
    if (!isRuleConfigured(rule, this.secrets)) {
      new Notice(
        `Attachments On-Demand ("${label}"): rule needs valid local folder, remote settings, and configured secrets before dehydrating.`,
      );
      return { dehydratedFiles: 0, reclaimedBytes: 0 };
    }
    const summary = await dehydrateRuleFolder(
      this.app.vault,
      rule,
      this.settings.extensions,
      {
        allRules: this.settings.rules,
        isProtected: (path) => this.isPathProtected(path),
        suppressor: this.suppressor,
        onDehydrated: (path) => this.hydrator.onFileDehydrated(path),
        secrets: this.secrets,
        log: (m, ...a) => this.hydrator.log(m, ...a),
      },
    );
    new Notice(
      `Attachments On-Demand ("${label}"): dehydrated ${summary.dehydratedFiles} file(s), reclaimed ${formatBytes(summary.reclaimedBytes)}.`,
    );
    return summary;
  }

  private patchVaultResourcePath(): void {
    const hydrator = this.hydrator;
    const vault = this.app.vault;

    this.unpatchVault = around(vault, {
      getResourcePath: (old: Vault["getResourcePath"]) => {
        return function (this: Vault, file: TFile): string {
          return hydrator.interceptGetResourcePath(file, (f) =>
            old.call(this, f),
          );
        };
      },
    });
  }

  private registerVaultEvents(): void {
    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        this.hydrator.onFileDeleted(file.path);
        this.uploader.onFileDeleted(file.path);
      }),
    );

    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        this.hydrator.onFileRenamed(oldPath, file.path);
        this.uploader.onFileRenamed(file, oldPath);
      }),
    );

    this.registerEvent(
      this.app.workspace.on("file-open", (file) => {
        this.hydrator.onFileOpened(file);
      }),
    );
  }

  private registerCommands(): void {
    this.addCommand({
      id: "update-all-placeholders",
      name: "Update all placeholders",
      callback: async () => {
        await this.updateAllPlaceholders();
      },
    });

    this.addCommand({
      id: "retry-pending-uploads",
      name: "Retry pending uploads",
      callback: async () => {
        await this.retryPendingUploadsWithNotice();
      },
    });

    this.addCommand({
      id: "upload-local-only-files",
      name: "Upload local-only files",
      callback: async () => {
        if (!this.settings.allowUpload) {
          new Notice(
            "Attachments On-Demand: uploads are disabled. Enable Allow uploads in settings first.",
          );
          return;
        }
        new Notice(
          "Attachments On-Demand: scanning for local-only attachments to upload...",
        );
        const res = await this.uploader.scanAndEnqueueLocalOnlyFiles();
        const errPart =
          res.errors.length > 0 ? `, ${res.errors.length} error(s)` : "";
        new Notice(
          `Attachments On-Demand: uploaded/queued ${res.enqueued} local-only file(s), skipped ${res.skippedRemoteExisting} already on remote${errPart}.`,
        );
      },
    });

    this.addCommand({
      id: "clear-pending-uploads",
      name: "Clear pending upload queue",
      callback: async () => {
        const count = this.uploader.getStats().pending;
        if (count === 0) {
          new Notice("Attachments On-Demand: pending upload queue is already empty.");
          return;
        }
        const confirmed = await promptConfirmClearUploads(this.app, count);
        if (!confirmed || this.unloading) return;
        const cleared = this.uploader.clearPendingQueue();
        new Notice(
          `Attachments On-Demand: cleared ${cleared} pending upload ${cleared === 1 ? "record" : "records"}.`,
        );
      },
    });

    this.addCommand({
      id: "dehydrate-all-folders",
      name: "Dehydrate all folders",
      callback: async () => {
        const res = await dehydrateAllRules(
          this.app.vault,
          this.settings.rules,
          this.settings.extensions,
          {
            isProtected: (path) => this.isPathProtected(path),
            suppressor: this.suppressor,
            onDehydrated: (path) => this.hydrator.onFileDehydrated(path),
            secrets: this.secrets,
            log: (m, ...a) => this.hydrator.log(m, ...a),
          },
        );
        if (res.configuredRules === 0) {
          new Notice(
            "Attachments On-Demand: no enabled, fully configured folder mapping rules.",
          );
          return;
        }
        new Notice(
          `Attachments On-Demand: dehydrated ${res.dehydratedFiles} file(s), reclaimed ${formatBytes(res.reclaimedBytes)}.`,
        );
      },
    });
  }
}
