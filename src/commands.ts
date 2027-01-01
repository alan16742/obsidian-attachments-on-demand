import {
  Notice,
  TFile,
  TFolder,
  type App,
  type Menu,
  type Plugin,
  type TAbstractFile,
} from "obsidian";
import {
  dehydrateFiles,
  previewDehydrateFiles,
  type PlaceholderHydrator,
} from "./download";
import {
  baseName,
  errorMessage,
  findMatchingRuleForFolder,
  formatBytes,
  isExtensionAllowed,
  parseRuleFolder,
} from "./core/rules";
import { getRuleConfigWarning } from "./core/settings";
import type { SecretResolver } from "./core/secrets";
import { syncPlaceholdersForRule } from "./download/placeholder-sync";
import {
  collectRuleTargetsFromSelection,
  getProviderForRule,
  redactRuleSecrets,
  resolveRemoteTarget,
} from "./providers";
import type {
  AttachmentsOnDemandSettings,
  DehydrateSummary,
  FolderRule,
  SyncRuleSummary,
} from "./core/types";
import {
  countReferencingNotes,
  executeDeleteStaleRemoteCopies,
  executeRemoteDelete,
  MAX_REMOTE_DELETE_FILES,
  resolveRemoteDeleteSelection,
  type AttachmentUploader,
  type RemoteDeleteSelection,
} from "./upload";
import { confirmDialog } from "./ui/confirm-modal";
import type { PanelFocusSection } from "./ui/conflicts-view";
import type { InternalWriteSuppressor } from "./core/write-suppressor";
import { t, tn } from "./i18n";

interface PluginActionsContext {
  app: App;
  getSettings: () => AttachmentsOnDemandSettings;
  hydrator: PlaceholderHydrator;
  uploader: AttachmentUploader;
  secrets: SecretResolver;
  suppressor: InternalWriteSuppressor;
  isUnloading: () => boolean;
  onManualUpdateAll?: () => void;
  onOpenConflictsPanel?: (
    focusSection?: PanelFocusSection,
  ) => Promise<void> | void;
}

function formatOutcomeNotice(
  okCount: number,
  verbKey: "action.outcome.uploaded" | "action.outcome.downloaded",
  failedCount: number,
): string {
  const parts = [t(verbKey, { count: okCount })];
  if (failedCount > 0)
    parts.push(t("action.outcome.failed", { count: failedCount }));
  return t("action.outcome", { parts: parts.join(", ") });
}

interface DebouncedPathBatch {
  add: (path: string) => void;
  clear: () => void;
}

function createDebouncedPathBatch(
  isDisabled: () => boolean,
  onFlush: (paths: string[]) => void,
  delayMs = 500,
): DebouncedPathBatch {
  let timer: number | null = null;
  const paths = new Set<string>();
  return {
    add(path: string) {
      if (isDisabled()) return;
      paths.add(path);
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        const batch = Array.from(paths);
        paths.clear();
        if (!isDisabled() && batch.length > 0) onFlush(batch);
      }, delayMs);
    },
    clear() {
      if (timer) window.clearTimeout(timer);
      timer = null;
      paths.clear();
    },
  };
}

function showClickableNotice(
  message: string,
  onClick?: () => void,
  timeout?: number,
): Notice {
  const notice = new Notice(message, onClick ? (timeout ?? 8000) : timeout);
  if (onClick) {
    const el = (notice as unknown as { noticeEl?: HTMLElement }).noticeEl;
    if (el && typeof el.addEventListener === "function") {
      el.addEventListener("click", () => {
        notice.hide();
        onClick();
      });
    }
  }
  return notice;
}

function formatSyncSummaryNotice(
  label: string,
  summary: SyncRuleSummary,
  conflictCount = 0,
): string {
  const parts: string[] = [
    t("action.syncPart.created", { count: summary.created }),
    t("action.syncPart.skippedExisting", { count: summary.skippedExisting }),
  ];
  if (summary.removedPlaceholders > 0) {
    parts.push(tn("action.syncPart.removed", summary.removedPlaceholders));
  }
  if (summary.localOnlyFiles > 0) {
    parts.push(tn("action.syncPart.localOnly", summary.localOnlyFiles));
  }
  if (conflictCount > 0) {
    parts.push(tn("action.syncPart.conflict", conflictCount));
  }
  if (summary.errors.length > 0) {
    parts.push(tn("action.syncPart.error", summary.errors.length));
  }
  return t("action.syncSummary", {
    label: summary.localFolder || label,
    parts: parts.join(", "),
  });
}

export class PluginActions {
  private readonly ctx: PluginActionsContext;
  private isSyncingPlaceholders = false;
  private readonly staleCopyNotifier: DebouncedPathBatch;
  private readonly placeholderRenameNotifier: DebouncedPathBatch;

  constructor(ctx: PluginActionsContext) {
    this.ctx = ctx;
    this.staleCopyNotifier = createDebouncedPathBatch(
      () => this.ctx.isUnloading() || !this.ctx.getSettings().allowUpload,
      (paths) =>
        showClickableNotice(
          paths.length === 1
            ? t("action.staleCopy.one", { name: baseName(paths[0]) })
            : t("action.staleCopy.other", { count: paths.length }),
          () => void this.openConflictsPanel("stale-copies"),
        ),
    );
    this.placeholderRenameNotifier = createDebouncedPathBatch(
      () => this.ctx.isUnloading(),
      (paths) =>
        new Notice(
          paths.length === 1
            ? t("action.placeholderRenamed.one", { name: baseName(paths[0]) })
            : t("action.placeholderRenamed.other", { count: paths.length }),
          8000,
        ),
    );
  }

  destroy(): void {
    this.staleCopyNotifier.clear();
    this.placeholderRenameNotifier.clear();
  }

  private isPathProtected(path: string): boolean {
    return (
      this.ctx.hydrator.isPathPending(path) ||
      this.ctx.uploader.isPathPending(path)
    );
  }

  private requireUploadsEnabled(forRemoteDelete = false): boolean {
    if (this.ctx.getSettings().allowUpload) return true;
    new Notice(
      t(
        forRemoteDelete
          ? "action.uploadsDisabledForDelete"
          : "action.uploadsDisabled",
      ),
    );
    return false;
  }

  private getEnabledRules(
    options: { quiet?: boolean; requireFolder?: boolean } = {},
  ): FolderRule[] | null {
    const enabledRules = this.ctx
      .getSettings()
      .rules.filter(
        (r) =>
          r.enabled &&
          (!options.requireFolder || parseRuleFolder(r.localFolder) !== null),
      );
    if (enabledRules.length === 0) {
      if (!options.quiet) {
        new Notice(t("action.noEnabledRules"));
      }
      return null;
    }
    return enabledRules;
  }

  notifyCollisionRenamed(oldPath: string, newPath: string): void {
    if (this.ctx.isUnloading()) return;
    showClickableNotice(
      t("action.collisionRenamed", {
        oldName: baseName(oldPath),
        newName: baseName(newPath),
      }),
      () => {
        const abs = this.ctx.app.vault.getAbstractFileByPath(newPath);
        if (abs instanceof TFile) {
          void this.ctx.app.workspace.getLeaf(false).openFile(abs);
        }
      },
    );
  }

  notifyStaleRemoteCopy(oldPath: string): void {
    this.staleCopyNotifier.add(oldPath);
  }

  notifyPlaceholderRenamed(oldPath: string): void {
    this.placeholderRenameNotifier.add(oldPath);
  }

  populateContextMenu(menu: Menu, items: TAbstractFile[]): void {
    const settings = this.ctx.getSettings();
    const single = items.length === 1 ? items[0] : null;
    const add = (
      title: string,
      icon: string,
      run: () => Promise<unknown> | void,
      danger = false,
    ): void => {
      menu.addItem((item) => {
        item
          .setTitle(title)
          .setIcon(icon)
          .setSection(danger ? "danger" : "action")
          .onClick(() => void run());
        if (danger) item.setWarning(true);
      });
    };

    if (single instanceof TFile) {
      const target = isExtensionAllowed(single.path, settings.extensions)
        ? resolveRemoteTarget(single.path, settings.rules)
        : null;
      if (target) {
        add(t("menu.refreshPlaceholders"), "refresh-cw", () =>
          this.refreshRulePlaceholders(target.rule),
        );
        add(t("menu.copyRemoteUrl"), "link", () => this.copyRemoteUrl(single));
      }
    } else if (single instanceof TFolder) {
      const rule = findMatchingRuleForFolder(single.path, settings.rules);
      if (rule) {
        add(t("menu.refreshPlaceholders"), "refresh-cw", () =>
          this.refreshRulePlaceholders(rule),
        );
      }
    }

    const vaultFiles = items.some((item) => item instanceof TFolder)
      ? this.ctx.app.vault.getFiles()
      : undefined;
    const selectedRuleFiles = this.collectSelectedRuleFiles(items, vaultFiles);
    const downloadTargets = selectedRuleFiles.filter((f) => f.stat.size === 0);
    if (downloadTargets.length > 0) {
      const title =
        single instanceof TFolder
          ? t("menu.downloadFolder")
          : downloadTargets.length > 1
            ? t("menu.downloadFiles", { count: downloadTargets.length })
            : t("menu.download");
      add(title, "download", () => this.downloadSelection(downloadTargets));
    }

    const dehydrateTargets = selectedRuleFiles.filter((f) => f.stat.size > 0);
    if (dehydrateTargets.length > 0) {
      const label =
        single instanceof TFolder || single instanceof TFile
          ? `"${single.name}"`
          : tn("action.dehydrate.selectedFiles", dehydrateTargets.length);
      const title =
        single instanceof TFolder
          ? t("menu.dehydrateFolder")
          : dehydrateTargets.length > 1
            ? t("menu.dehydrateFiles", { count: dehydrateTargets.length })
            : t("menu.dehydrate");
      add(title, "cloud-off", () =>
        this.dehydrateSelection(dehydrateTargets, label),
      );
    }

    const delSelection = resolveRemoteDeleteSelection(
      items,
      this.ctx.app.vault,
      settings,
      vaultFiles,
    );
    if (delSelection) {
      const delTitle = delSelection.singleSubfolder
        ? t("menu.deleteFolder")
        : delSelection.targets.length > 1
          ? t("menu.deleteFiles", { count: delSelection.targets.length })
          : t("menu.delete");
      add(
        delTitle,
        "trash-2",
        () => this.deleteLocalAndRemote(delSelection),
        true,
      );
    }
  }

  private collectSelectedRuleFiles(
    items: TAbstractFile[],
    vaultFiles?: TFile[],
  ): TFile[] {
    const settings = this.ctx.getSettings();
    return collectRuleTargetsFromSelection(
      items,
      this.ctx.app.vault,
      settings,
      (folderPath) => {
        const rule = findMatchingRuleForFolder(folderPath, settings.rules);
        return rule ? { rule, relativePath: "" } : null;
      },
      vaultFiles,
    ).targets.map((t) => t.file);
  }

  private async refreshRulePlaceholders(
    rule: FolderRule,
    options: { quiet?: boolean; bypassLock?: boolean } = {},
  ): Promise<SyncRuleSummary | null> {
    const { app, hydrator, secrets, suppressor, isUnloading } = this.ctx;
    const settings = this.ctx.getSettings();
    const quiet = Boolean(options.quiet);
    const label = rule.localFolder || rule.id;

    if (!options.bypassLock && this.isSyncingPlaceholders) {
      if (!quiet) new Notice(t("action.refreshInProgress"));
      return null;
    }

    if (!rule.enabled) {
      if (!quiet) {
        new Notice(t("action.ruleDisabled", { label }));
      }
      return null;
    }

    if (!options.bypassLock) this.isSyncingPlaceholders = true;
    try {
      if (!quiet) {
        new Notice(t("action.refreshingRule", { label }));
      }
      let detectedConflicts = 0;
      const summary = await syncPlaceholdersForRule(
        app.vault,
        rule,
        settings.extensions,
        {
          isCancelled: isUnloading,
          log: (m, ...a) => hydrator.log(m, ...a),
          allRules: settings.rules,
          isProtected: (path) => this.isPathProtected(path),
          suppressor,
          secrets,
          onLocalOnlyFile: (path) => hydrator.unmarkManaged(path),
          onCompleteLocalOnlyFiles: (files) => {
            this.ctx.uploader.setLocalOnlyFilesForRule(
              rule.id,
              files.map((f) => ({ path: f.path, size: f.stat.size })),
            );
          },
          onCompleteRemoteEntries: (entriesByPath) => {
            detectedConflicts = this.ctx.uploader.reconcileConflictsForRule(
              rule,
              entriesByPath,
            ).conflicts;
          },
        },
      );

      if (isUnloading()) return summary;

      const hasChanges =
        summary.created > 0 ||
        summary.removedPlaceholders > 0 ||
        detectedConflicts > 0;
      const hasErrors = summary.errors.length > 0;
      const canOpenPanel = detectedConflicts > 0 || summary.localOnlyFiles > 0;
      const focusSection: PanelFocusSection =
        detectedConflicts > 0 ? "conflicts" : "local-only";

      if (!quiet || hasChanges || (hasErrors && settings.showErrorNotices)) {
        const msg =
          formatSyncSummaryNotice(label, summary, detectedConflicts) +
          (canOpenPanel ? t("action.clickToOpenPanel") : "");
        showClickableNotice(
          msg,
          canOpenPanel
            ? () => void this.openConflictsPanel(focusSection)
            : undefined,
        );
      }
      if (hasErrors) {
        console.warn("[AttachmentsOnDemand] Update errors:", summary.errors);
      }
      return summary;
    } finally {
      if (!options.bypassLock) this.isSyncingPlaceholders = false;
    }
  }

  async refreshAllPlaceholders(
    options: { quiet?: boolean } = {},
  ): Promise<SyncRuleSummary[]> {
    const { isUnloading } = this.ctx;
    const quiet = Boolean(options.quiet);

    if (this.isSyncingPlaceholders) {
      if (!quiet) {
        new Notice(t("action.refreshInProgress"));
      }
      return [];
    }
    const enabledRules = this.getEnabledRules({ quiet });
    if (!enabledRules) return [];

    this.isSyncingPlaceholders = true;
    try {
      if (!quiet) this.ctx.onManualUpdateAll?.();

      const results: SyncRuleSummary[] = [];
      for (const rule of enabledRules) {
        if (isUnloading()) break;
        const summary = await this.refreshRulePlaceholders(rule, {
          quiet,
          bypassLock: true,
        });
        if (summary) results.push(summary);
      }
      if (!quiet && this.ctx.uploader.getConflicts().length > 0) {
        await this.openConflictsPanel("conflicts");
      }
      return results;
    } finally {
      this.isSyncingPlaceholders = false;
    }
  }

  private async dehydrateSelection(
    files: Iterable<TFile>,
    confirmLabel?: string,
  ): Promise<DehydrateSummary> {
    const { app, hydrator, suppressor, isUnloading } = this.ctx;
    const settings = this.ctx.getSettings();
    const managedEntries = hydrator.getManagedEntries();
    const isProtected = (path: string) => this.isPathProtected(path);
    const targetFiles = Array.from(files);

    const preview = previewDehydrateFiles(
      targetFiles,
      settings.rules,
      settings.extensions,
      { isProtected, managedEntries },
    );
    if (preview.managedFiles === 0) {
      new Notice(
        preview.unmanagedFiles > 0
          ? tn("action.dehydrate.noneUnmanaged", preview.unmanagedFiles)
          : t("action.dehydrate.none"),
      );
      return { dehydratedFiles: 0, reclaimedBytes: 0 };
    }

    const confirmed = await confirmDialog(app, {
      title: confirmLabel
        ? t("action.dehydrate.title", { label: confirmLabel })
        : t("action.dehydrate.titleAll"),
      message: tn("action.dehydrate.message", preview.managedFiles, {
        bytes: formatBytes(preview.managedBytes),
      }),
      notice:
        preview.unmanagedFiles > 0
          ? {
              text: tn(
                "action.dehydrate.unmanagedNotice",
                preview.unmanagedFiles,
                { bytes: formatBytes(preview.unmanagedBytes) },
              ),
            }
          : undefined,
      confirmText: t("common.dehydrate"),
      confirmClass: "mod-cta",
    });
    if (!confirmed || isUnloading()) {
      return { dehydratedFiles: 0, reclaimedBytes: 0 };
    }

    const summary = await dehydrateFiles(
      app.vault,
      targetFiles,
      settings.rules,
      settings.extensions,
      {
        isProtected,
        suppressor,
        onDehydrated: (path) => hydrator.unmarkManaged(path),
        managedEntries,
        log: (m, ...a) => hydrator.log(m, ...a),
      },
    );
    new Notice(
      tn("action.dehydrate.done", summary.dehydratedFiles, {
        bytes: formatBytes(summary.reclaimedBytes),
      }),
    );
    return summary;
  }

  private async dehydrateAll(): Promise<void> {
    if (!this.getEnabledRules({ requireFolder: true })) return;
    await this.dehydrateSelection(this.ctx.app.vault.getFiles());
  }

  async testRuleConnection(
    rule: FolderRule,
  ): Promise<{ ok: boolean; message: string }> {
    const { secrets, isUnloading, hydrator } = this.ctx;
    const warning = getRuleConfigWarning(rule, secrets);
    if (warning) return { ok: false, message: warning };

    try {
      const result = await getProviderForRule(rule).listDirectory(rule, "", {
        maxPages: 1,
        secrets,
        isCancelled: isUnloading,
        log: (m, ...a) => hydrator.log(m, ...a),
      });
      return {
        ok: true,
        message:
          result === null
            ? t("action.testConnection.moreThanOnePage")
            : tn("action.testConnection.ok", result.size),
      };
    } catch (err) {
      return {
        ok: false,
        message: redactRuleSecrets(errorMessage(err), rule, secrets),
      };
    }
  }

  private async downloadWithNotice(
    file: TFile,
    fromRemote = false,
    onOk?: () => void,
  ): Promise<void> {
    const res = await this.ctx.hydrator.overwriteLocalFromRemote(file);
    if (res.ok) {
      onOk?.();
      new Notice(
        t(fromRemote ? "action.downloadedFromRemote" : "action.downloaded", {
          name: file.name,
        }),
      );
    } else {
      new Notice(
        t("action.downloadFailed", {
          name: file.name,
          error: res.error ?? t("action.unknownError"),
        }),
      );
    }
  }

  private async runSingleUploadAction(
    path: string,
    run: () => Promise<string>,
    toRemote = false,
  ): Promise<void> {
    if (!this.requireUploadsEnabled()) return;
    const status = await run();
    if (status === "uploaded") {
      new Notice(
        t(toRemote ? "action.uploadedToRemote" : "action.uploaded", {
          name: baseName(path),
        }),
      );
    } else if (
      status === "failed" &&
      !this.ctx.getSettings().showErrorNotices
    ) {
      new Notice(t("action.uploadFailed", { name: baseName(path) }));
    }
  }

  private async downloadSelection(files: TFile[]): Promise<void> {
    if (files.length === 0) return;
    if (files.length === 1) {
      this.ctx.hydrator.retryFailedPath(files[0].path);
      await this.downloadWithNotice(files[0]);
      return;
    }

    const { ok, failed } = await this.runParallelOutcomes(
      files,
      async (file) => {
        this.ctx.hydrator.retryFailedPath(file.path);
        const res = await this.ctx.hydrator.overwriteLocalFromRemote(file);
        return res.ok ? "ok" : "failed";
      },
    );
    new Notice(formatOutcomeNotice(ok, "action.outcome.downloaded", failed));
  }

  private async copyRemoteUrl(file: TFile): Promise<void> {
    const target = resolveRemoteTarget(file.path, this.ctx.getSettings().rules);
    if (!target) {
      new Notice(t("action.noMatchingRule"));
      return;
    }
    try {
      if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
        throw new Error(t("action.clipboardUnavailable"));
      }
      await navigator.clipboard.writeText(target.remoteUrl);
      new Notice(t("action.copiedUrl", { name: file.name }));
    } catch (err) {
      new Notice(t("action.copyUrlFailed", { error: errorMessage(err) }));
    }
  }

  async retryPendingUpload(path: string): Promise<void> {
    await this.runSingleUploadAction(path, () =>
      this.ctx.uploader.retryPendingUpload(path),
    );
  }

  async uploadNonConflictingFiles(): Promise<void> {
    const { uploader } = this.ctx;
    if (!this.ctx.getSettings().allowUpload) {
      const { pending } = uploader.getStats();
      new Notice(
        pending > 0
          ? tn("action.uploadsDisabledWithPending", pending)
          : t("action.uploadsDisabled"),
      );
      return;
    }
    if (!this.getEnabledRules({ requireFolder: true })) return;

    const retryRes = await uploader.retryAllPending({ includeBlocked: false });
    const scanRes = await uploader.scanAndEnqueueLocalOnlyFiles();
    const totalUploaded = retryRes.uploaded + scanRes.uploaded;
    const totalFailed = retryRes.failed + scanRes.failed;
    const blockedCount = uploader.getStats().blocked;

    if (scanRes.conflicts > 0) {
      await this.openConflictsPanel("conflicts");
    }

    const skipped = [
      scanRes.skippedPending > 0 &&
        t("action.upload.skippedPending", { count: scanRes.skippedPending }),
      scanRes.skippedRemoteExisting > 0 &&
        t("action.upload.skippedExisting", {
          count: scanRes.skippedRemoteExisting,
        }),
    ].filter(Boolean) as string[];

    if (
      totalUploaded === 0 &&
      scanRes.refreshed === 0 &&
      scanRes.conflicts === 0 &&
      totalFailed === 0 &&
      blockedCount === 0 &&
      scanRes.errors.length === 0
    ) {
      new Notice(
        skipped.length > 0
          ? t("action.upload.noNewWithSkipped", {
              skipped: skipped.join(", "),
            })
          : t("action.upload.noLocalFiles"),
      );
      return;
    }

    const parts = [
      (totalUploaded > 0 || scanRes.errors.length === 0) &&
        t("action.outcome.uploaded", { count: totalUploaded }),
      scanRes.refreshed > 0 &&
        t("action.outcome.downloaded", { count: scanRes.refreshed }),
      scanRes.conflicts > 0 &&
        tn("action.syncPart.conflict", scanRes.conflicts),
      ...skipped,
      blockedCount > 0 && t("action.upload.blocked", { count: blockedCount }),
      totalFailed > 0 && t("action.outcome.failed", { count: totalFailed }),
      scanRes.errors.length > 0 &&
        tn("action.upload.scanError", scanRes.errors.length),
    ].filter(Boolean);
    new Notice(t("action.outcome", { parts: parts.join(", ") }));
  }

  private async openConflictsPanel(
    focusSection?: PanelFocusSection,
  ): Promise<void> {
    await this.ctx.onOpenConflictsPanel?.(focusSection);
  }

  async uploadLocalOnlyFile(path: string): Promise<void> {
    await this.runSingleUploadAction(path, () =>
      this.ctx.uploader.uploadLocalOnlyFile(path),
    );
  }

  private async runParallelOutcomes<T>(
    items: readonly T[],
    runOne: (item: T) => Promise<"ok" | "failed" | "skip">,
  ): Promise<{ ok: number; failed: number }> {
    const results = await Promise.all(
      items.map((item) =>
        this.ctx.isUnloading()
          ? Promise.resolve("skip" as const)
          : runOne(item),
      ),
    );
    let ok = 0;
    let failed = 0;
    for (const r of results) {
      if (r === "ok") ok++;
      else if (r === "failed") failed++;
    }
    return { ok, failed };
  }

  async uploadLocalOnlyFiles(paths: string[]): Promise<void> {
    if (!this.requireUploadsEnabled() || paths.length === 0) return;

    const { ok: uploaded, failed } = await this.runParallelOutcomes(
      paths,
      async (path) => {
        const s = await this.ctx.uploader.uploadLocalOnlyFile(path);
        return s === "uploaded" ? "ok" : s === "failed" ? "failed" : "skip";
      },
    );
    if (uploaded === 0 && failed === 0) {
      new Notice(t("action.upload.noLocalOnlyFiles"));
      return;
    }
    new Notice(
      formatOutcomeNotice(uploaded, "action.outcome.uploaded", failed),
    );
  }

  async resolveConflictByDownload(path: string): Promise<void> {
    const abs = this.ctx.app.vault.getAbstractFileByPath(path);
    if (!(abs instanceof TFile)) {
      this.ctx.uploader.clearConflict(path);
      return;
    }
    await this.downloadWithNotice(abs, true, () =>
      this.ctx.uploader.clearConflict(path),
    );
  }

  async resolveConflictByUpload(path: string): Promise<void> {
    await this.runSingleUploadAction(
      path,
      () => this.ctx.uploader.resolveConflictByUpload(path),
      true,
    );
  }

  private async resolveAllConflicts(
    title: string,
    buildMessage: (n: number) => string,
    confirmText: string,
    verbKey: "action.outcome.uploaded" | "action.outcome.downloaded",
    runOne: (path: string) => Promise<"ok" | "failed" | "skip">,
  ): Promise<void> {
    const { app, uploader, isUnloading } = this.ctx;
    const conflicts = uploader.getConflicts();
    if (conflicts.length === 0) return;

    const confirmed = await confirmDialog(app, {
      title,
      message: buildMessage(conflicts.length),
      confirmText,
      confirmClass: "mod-warning",
    });
    if (!confirmed || isUnloading()) return;

    const { ok, failed } = await this.runParallelOutcomes(conflicts, (c) =>
      runOne(c.path),
    );
    new Notice(formatOutcomeNotice(ok, verbKey, failed));
  }

  async resolveAllConflictsByDownload(): Promise<void> {
    const { app, hydrator, uploader } = this.ctx;
    await this.resolveAllConflicts(
      t("action.conflicts.downloadAllTitle"),
      (n) => tn("action.conflicts.downloadAllMessage", n),
      t("common.downloadAll"),
      "action.outcome.downloaded",
      async (path) => {
        const abs = app.vault.getAbstractFileByPath(path);
        if (!(abs instanceof TFile)) {
          uploader.clearConflict(path);
          return "skip";
        }
        const res = await hydrator.overwriteLocalFromRemote(abs);
        if (res.ok) {
          uploader.clearConflict(path);
          return "ok";
        }
        return "failed";
      },
    );
  }

  async resolveAllConflictsByUpload(): Promise<void> {
    if (!this.requireUploadsEnabled()) return;
    await this.resolveAllConflicts(
      t("action.conflicts.uploadAllTitle"),
      (n) => tn("action.conflicts.uploadAllMessage", n),
      t("common.uploadAll"),
      "action.outcome.uploaded",
      async (path) => {
        const status = await this.ctx.uploader.resolveConflictByUpload(path);
        return status === "uploaded"
          ? "ok"
          : status === "failed"
            ? "failed"
            : "skip";
      },
    );
  }

  async clearPendingUploads(): Promise<void> {
    const { app, uploader, isUnloading } = this.ctx;
    const count = uploader.getStats().pending;
    if (count === 0) {
      new Notice(t("action.queue.alreadyEmpty"));
      return;
    }
    const confirmed = await confirmDialog(app, {
      title: t("action.queue.clearTitle"),
      message: tn("action.queue.clearMessage", count),
      confirmText: t("common.clearQueue"),
      confirmClass: "mod-warning",
    });
    if (!confirmed || isUnloading()) return;
    const cleared = uploader.clearPendingQueue();
    new Notice(tn("action.queue.cleared", cleared));
  }

  private async confirmRemoteDeletion(opts: {
    targetPaths: string[];
    busyCount: number;
    busyMessage: (n: number) => string;
    extraDanger?: string;
    title: string;
    message: string;
    confirmText: string;
  }): Promise<boolean> {
    const { app, isUnloading } = this.ctx;
    const count = opts.targetPaths.length;
    if (count === 0) return false;
    if (count > MAX_REMOTE_DELETE_FILES) {
      new Notice(
        t("action.delete.tooMany", { max: MAX_REMOTE_DELETE_FILES, count }),
      );
      return false;
    }
    if (opts.busyCount > 0) {
      new Notice(opts.busyMessage(opts.busyCount));
      return false;
    }

    const refNotes = countReferencingNotes(app, new Set(opts.targetPaths));
    const refWarning =
      refNotes > 0
        ? t(
            refNotes === 1
              ? count === 1
                ? "action.delete.refWarning.one.single"
                : "action.delete.refWarning.one.multi"
              : count === 1
                ? "action.delete.refWarning.other.single"
                : "action.delete.refWarning.other.multi",
            { count: refNotes },
          )
        : undefined;
    const dangerParts = [
      t("action.delete.permanent"),
      opts.extraDanger,
      refWarning,
    ].filter(Boolean);

    const confirmed = await confirmDialog(app, {
      title: opts.title,
      message: opts.message,
      notice: { text: dangerParts.join(" "), danger: true },
      confirmText: opts.confirmText,
      confirmClass: "mod-warning",
    });
    return confirmed && !isUnloading();
  }

  private deleteExecOptions() {
    const { app, hydrator, secrets, isUnloading } = this.ctx;
    return {
      app,
      settings: this.ctx.getSettings(),
      secrets,
      isCancelled: isUnloading,
      log: (m: string, ...a: unknown[]) => hydrator.log(m, ...a),
    };
  }

  private async deleteLocalAndRemote(
    selection: RemoteDeleteSelection,
  ): Promise<void> {
    if (!this.requireUploadsEnabled(true)) return;
    const { targets, singleSubfolder } = selection;

    const ok = await this.confirmRemoteDeletion({
      targetPaths: targets.map((t) => t.file.path),
      busyCount: targets.filter((t) => this.isPathProtected(t.file.path))
        .length,
      busyMessage: (n) => tn("action.delete.busy", n),
      title: singleSubfolder
        ? t("action.delete.folderTitle", { name: singleSubfolder.folder.name })
        : t("action.delete.title"),
      message: singleSubfolder
        ? tn("action.delete.folderMessage", targets.length, {
            name: singleSubfolder.folder.name,
          })
        : targets.length === 1
          ? t(
              targets[0].file.stat.size > 0
                ? "action.delete.singleLocalMessage"
                : "action.delete.singlePlaceholderMessage",
              { name: targets[0].file.name },
            )
          : t("action.delete.multiMessage", { count: targets.length }),
      confirmText: t("common.delete"),
    });
    if (!ok) return;

    const progressNotice =
      targets.length > 1
        ? new Notice(t("action.delete.progress", { count: targets.length }), 0)
        : null;

    let summary;
    try {
      summary = await executeRemoteDelete(selection, this.deleteExecOptions());
    } finally {
      progressNotice?.hide();
    }

    const details = [
      summary.remoteFailed.length > 0 &&
        tn("action.delete.remoteFailure", summary.remoteFailed.length),
      summary.localFailed.length > 0 &&
        tn("action.delete.localFailure", summary.localFailed.length),
    ].filter(Boolean);

    if (details.length === 0) {
      new Notice(tn("action.delete.done", summary.deleted));
    } else {
      new Notice(
        tn("action.delete.doneWithErrors", summary.deleted, {
          details: details.join(", "),
        }),
      );
      console.warn("[AttachmentsOnDemand] Remote delete errors:", summary);
    }
  }

  async deleteStaleRemoteCopies(oldPaths: string[]): Promise<void> {
    const { uploader } = this.ctx;
    if (!this.requireUploadsEnabled(true)) return;
    const settings = this.ctx.getSettings();

    const wanted = new Set(oldPaths);
    const entries = uploader
      .getStaleRemoteCopies()
      .filter((e) => wanted.has(e.oldPath));
    const outsideCount = entries.filter(
      (e) =>
        !isExtensionAllowed(e.newPath, settings.extensions) ||
        !resolveRemoteTarget(e.newPath, settings.rules),
    ).length;
    const isSingle = entries.length === 1;

    const ok = await this.confirmRemoteDeletion({
      targetPaths: entries.map((e) => e.oldPath),
      busyCount: entries.filter((e) => uploader.isPathPending(e.newPath))
        .length,
      busyMessage: (n) => tn("action.staleDelete.busy", n),
      extraDanger:
        outsideCount > 0
          ? tn("action.staleDelete.outside", outsideCount)
          : undefined,
      title: isSingle
        ? t("action.staleDelete.titleSingle")
        : t("action.staleDelete.titleMulti", { count: entries.length }),
      message: isSingle
        ? t("action.staleDelete.messageSingle", {
            oldPath: entries[0].oldPath,
            newPath: entries[0].newPath,
          })
        : t("action.staleDelete.messageMulti", { count: entries.length }),
      confirmText: isSingle ? t("common.deleteRemote") : t("common.deleteAll"),
    });
    if (!ok) return;

    const summary = await executeDeleteStaleRemoteCopies(
      entries,
      this.deleteExecOptions(),
    );
    if (summary.deletedPaths.length > 0) {
      uploader.dismissStaleRemoteCopies(summary.deletedPaths);
    }

    const suffix =
      summary.remoteFailed.length > 0
        ? t("action.staleDelete.failedSuffix", {
            count: summary.remoteFailed.length,
          })
        : "";
    new Notice(
      tn("action.staleDelete.done", summary.deletedPaths.length, { suffix }),
    );
    if (summary.remoteFailed.length > 0) {
      console.warn(
        "[AttachmentsOnDemand] Old remote copy delete errors:",
        summary.remoteFailed,
      );
    }
  }

  registerCommands(plugin: Plugin): void {
    const defs: Array<[string, string, () => unknown]> = [
      [
        "refresh-all-placeholders",
        t("command.refreshAllPlaceholders"),
        () => this.refreshAllPlaceholders(),
      ],
      [
        "upload-non-conflicting-files",
        t("command.uploadNonConflictingFiles"),
        () => this.uploadNonConflictingFiles(),
      ],
      [
        "clear-pending-uploads",
        t("command.clearPendingUploads"),
        () => this.clearPendingUploads(),
      ],
      [
        "open-conflicts-panel",
        t("command.openConflictsPanel"),
        () => this.openConflictsPanel(),
      ],
      [
        "dehydrate-all-folders",
        t("command.dehydrateAllFolders"),
        () => this.dehydrateAll(),
      ],
    ];
    for (const [id, name, run] of defs) {
      plugin.addCommand({ id, name, callback: () => void run() });
    }
  }
}
