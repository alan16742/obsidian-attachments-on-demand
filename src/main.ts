import { around } from "monkey-around";
import {
  Notice,
  Plugin,
  type Menu,
  type TAbstractFile,
  type TFile,
  type Vault,
} from "obsidian";
import { PluginActions, registerPluginCommands } from "./commands";
import { PlaceholderHydrator } from "./download";
import {
  createObsidianSecretResolver,
  type SecretResolver,
} from "./core/secrets";
import {
  LruAccessStore,
  openObsidianLocalDb,
  UploadQueueStore,
  type LocalDatabase,
} from "./storage";
import type { AttachmentsOnDemandSettings } from "./core/types";
import {
  CONFLICTS_VIEW_TYPE,
  ConflictsView,
} from "./ui/conflicts-view";
import {
  AttachmentsOnDemandSettingTab,
  sanitizeSettings,
} from "./ui/settings";
import { UploadStatusBar } from "./ui/status-bar";
import {
  AttachmentUploader,
  resolveRemoteDeleteSelection,
} from "./upload";
import { InternalWriteSuppressor } from "./core/write-suppressor";

export default class AttachmentsOnDemandPlugin extends Plugin {
  settings!: AttachmentsOnDemandSettings;
  hydrator!: PlaceholderHydrator;
  uploader!: AttachmentUploader;
  secrets!: SecretResolver;
  actions!: PluginActions;

  private suppressor!: InternalWriteSuppressor;
  private localDb: LocalDatabase | null = null;
  private uploadQueueStore: UploadQueueStore | null = null;
  private statusBar: UploadStatusBar | null = null;
  private unpatchVault: (() => void) | null = null;
  private unloading = false;
  private saveQueue: Promise<void> = Promise.resolve();
  private startupUpdateTimer: ReturnType<typeof setTimeout> | null = null;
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
        isPendingUpload: (path) => this.uploader.isPathPending(path),
        onDownloadsChange: (_downloads, listChanged) => {
          this.renderStatusBar();
          if (listChanged) {
            this.refreshConflictsViews();
          } else {
            this.updateConflictsViewProgress();
          }
        },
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
        getBaseline: (path) => this.hydrator.getBaseline(path),
        onAdoptBaseline: (path, meta) =>
          this.hydrator.markFileManaged(path, meta),
        onQueueChange: () => {
          this.renderStatusBar();
          this.refreshConflictsViews();
        },
        onConflictsChange: () => this.refreshConflictsViews(),
        onRemoteUpdatedFile: async (file) => {
          const res = await this.hydrator.overwriteLocalFromRemote(file);
          return res.ok;
        },
        onFileRenamed: (oldPath, newPath) =>
          this.hydrator.onFileRenamed(oldPath, newPath),
        onFileUploaded: (info) =>
          this.hydrator.onFileUploaded(info.path, {
            size: info.size,
            mtime: info.mtime,
            remoteUrl: info.remoteUrl,
            remoteVersion: info.remoteVersion,
          }),
      },
    );

    this.actions = new PluginActions({
      app: this.app,
      getSettings: () => this.settings,
      hydrator: this.hydrator,
      uploader: this.uploader,
      secrets: this.secrets,
      suppressor: this.suppressor,
      isUnloading: () => this.unloading,
      onManualUpdateAll: () => this.clearStartupUpdateTimer(),
      onOpenConflictsPanel: () => this.openConflictsPanel(),
    });

    this.registerView(
      CONFLICTS_VIEW_TYPE,
      (leaf) =>
        new ConflictsView(leaf, {
          getConflicts: () => this.uploader.getConflicts(),
          getUploadStats: () => this.uploader.getStats(),
          getActiveDownloads: () => this.hydrator.getActiveDownloads(),
          getActiveUploadPaths: () => this.uploader.getActiveUploadPaths(),
          getAllowUpload: () => this.settings.allowUpload,
          onDownloadAll: () => this.actions.resolveAllConflictsByDownload(),
          onUploadAll: () => this.actions.resolveAllConflictsByUpload(),
          onResolveDownload: (path) =>
            this.actions.resolveConflictByDownload(path),
          onResolveUpload: (path) =>
            this.actions.resolveConflictByUpload(path),
        }),
    );

    this.statusBar = new UploadStatusBar(this.addStatusBarItem(), () => {
      void this.openConflictsPanel();
    });
    this.renderStatusBar();

    this.patchVaultResourcePath();
    this.registerVaultEvents();
    registerPluginCommands(this, this.actions);
    this.addSettingTab(new AttachmentsOnDemandSettingTab(this.app, this));
    this.scheduleStartupTasks();
  }

  onunload(): void {
    this.unloading = true;
    this.clearStartupUpdateTimer();
    if (this.unpatchVault) {
      this.unpatchVault();
      this.unpatchVault = null;
    }
    this.uploader?.destroy();
    const queueFlush = this.uploadQueueStore?.flush().catch(() => {});
    const hydratorDestroy = this.hydrator?.destroy().catch(() => {});
    const db = this.localDb;
    this.localDb = null;
    if (db) {
      void Promise.all([queueFlush, hydratorDestroy]).finally(() => {
        db.close();
      });
    }
    this.suppressor?.clear();
  }

  async loadSettings(): Promise<void> {
    const loaded = (await this.loadData()) as Partial<AttachmentsOnDemandSettings> | null;
    this.settings = sanitizeSettings(loaded);
  }

  async saveSettings(): Promise<void> {
    const snapshot = sanitizeSettings(this.settings);
    this.settings = snapshot;
    this.hydrator?.updateSettings(snapshot);
    this.uploader?.updateSettings(snapshot);
    this.saveQueue = this.saveQueue
      .catch(() => {})
      .then(() => this.saveData(snapshot));
    await this.saveQueue;
  }

  private clearStartupUpdateTimer(): void {
    if (this.startupUpdateTimer) {
      clearTimeout(this.startupUpdateTimer);
      this.startupUpdateTimer = null;
    }
  }

  private renderStatusBar(): void {
    if (!this.statusBar || !this.uploader) return;
    this.statusBar.render(
      this.uploader.getStats(),
      this.settings.allowUpload,
      this.hydrator?.getActiveDownloads().length ?? 0,
    );
  }

  private updateConflictsViewProgress(): void {
    if (this.unloading) return;
    for (const leaf of this.app.workspace.getLeavesOfType(CONFLICTS_VIEW_TYPE)) {
      if (leaf.view instanceof ConflictsView) {
        leaf.view.updateDownloadProgress();
      }
    }
  }

  private refreshConflictsViews(): void {
    if (this.unloading) return;
    for (const leaf of this.app.workspace.getLeavesOfType(CONFLICTS_VIEW_TYPE)) {
      if (leaf.view instanceof ConflictsView) {
        leaf.view.render();
      }
    }
  }

  async openConflictsPanel(): Promise<void> {
    if (this.unloading) return;
    await this.app.workspace.ensureSideLeaf(CONFLICTS_VIEW_TYPE, "right", {
      reveal: true,
    });
    this.refreshConflictsViews();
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
    this.renderStatusBar();
  }

  private patchVaultResourcePath(): void {
    const hydrator = this.hydrator;
    this.unpatchVault = around(this.app.vault, {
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
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        this.addRemoteDeleteMenuItem(menu, [file]);
      }),
    );
    this.registerEvent(
      this.app.workspace.on("files-menu", (menu, files) => {
        this.addRemoteDeleteMenuItem(menu, files);
      }),
    );
    if (typeof window !== "undefined") {
      this.registerDomEvent(window, "online", () => {
        if (
          !this.unloading &&
          this.settings.allowUpload &&
          this.uploader.getStats().pending > 0
        ) {
          void this.uploader.retryAllPending({ includeBlocked: false });
        }
      });
    }
  }

  private addRemoteDeleteMenuItem(
    menu: Menu,
    items: TAbstractFile[],
  ): void {
    const selection = resolveRemoteDeleteSelection(
      items,
      this.app.vault,
      this.settings,
    );
    if (!selection) return;

    const title = selection.singleSubfolder
      ? "AOD: Delete folder attachments (local & remote)"
      : selection.targets.length > 1
        ? `AOD: Delete ${selection.targets.length} files (local & remote)`
        : "AOD: Delete local & remote";

    menu.addItem((item) => {
      item
        .setTitle(title)
        .setIcon("trash-2")
        .setWarning(true)
        .setSection("danger")
        .onClick(() => {
          void this.actions.deleteLocalAndRemote(selection);
        });
    });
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

      if (this.settings.allowUpload && this.uploader.getStats().pending > 0) {
        this.hydrator.log(
          `Resuming ${this.uploader.getStats().pending} pending upload(s) after layout ready`,
        );
        void this.uploader.retryAllPending({ includeBlocked: false });
      }

      const delay = this.settings.autoUpdateDelaySeconds;
      if (delay <= 0) {
        this.hydrator.log(
          "Cleaning up stale temporary files after layout ready",
        );
        void this.hydrator.cleanupStaleTempFiles();
        return;
      }

      this.hydrator.log(
        `Scheduling startup temp cleanup and placeholder update in ${delay}s`,
      );
      this.startupUpdateTimer = setTimeout(() => {
        this.startupUpdateTimer = null;
        if (this.unloading) return;
        void this.hydrator.cleanupStaleTempFiles();
        void this.actions.refreshAllPlaceholders({ quiet: true });
      }, delay * 1000);
    });
  }
}
