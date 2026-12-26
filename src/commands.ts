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
  findMatchingRuleForFolder,
  formatBytes,
  isExtensionAllowed,
  isInsideTempDir,
  iterRuleFiles,
  normalizeFolder,
  resolveRemoteTarget,
} from "./core/rules";
import { getRuleConfigWarning } from "./core/settings";
import { redactRuleSecrets, type SecretResolver } from "./core/secrets";
import { syncPlaceholdersForRule } from "./download/placeholder-sync";
import { getProviderForRule } from "./providers";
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

export interface PluginActionsContext {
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

function plural(
  count: number,
  singular: string,
  pluralForm = `${singular}s`,
): string {
  return count === 1 ? singular : pluralForm;
}

function baseName(path: string): string {
  return path.split("/").pop() ?? path;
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
    `${summary.created} created`,
    `${summary.skippedExisting} already present`,
  ];
  if (summary.removedPlaceholders > 0) {
    parts.push(
      `${summary.removedPlaceholders} stale ${plural(summary.removedPlaceholders, "placeholder")} deleted`,
    );
  }
  if (summary.localOnlyFiles > 0) {
    parts.push(
      `${summary.localOnlyFiles} local-only ${plural(summary.localOnlyFiles, "file")} kept`,
    );
  }
  if (conflictCount > 0) {
    parts.push(`${conflictCount} ${plural(conflictCount, "conflict")}`);
  }
  if (summary.errors.length > 0) {
    parts.push(
      `${summary.errors.length} ${plural(summary.errors.length, "error")}`,
    );
  }
  return `Attachments On-Demand ("${summary.localFolder || label}"): ${parts.join(", ")}.`;
}

export class PluginActions {
  private readonly ctx: PluginActionsContext;
  private isSyncingPlaceholders = false;
  private staleNoticeTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly pendingStaleNoticePaths = new Set<string>();
  private placeholderRenameTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly pendingPlaceholderRenamePaths = new Set<string>();

  constructor(ctx: PluginActionsContext) {
    this.ctx = ctx;
  }

  destroy(): void {
    if (this.staleNoticeTimer) {
      clearTimeout(this.staleNoticeTimer);
      this.staleNoticeTimer = null;
    }
    this.pendingStaleNoticePaths.clear();
    if (this.placeholderRenameTimer) {
      clearTimeout(this.placeholderRenameTimer);
      this.placeholderRenameTimer = null;
    }
    this.pendingPlaceholderRenamePaths.clear();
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
      forRemoteDelete
        ? 'Attachments On-Demand: remote deletion requires "Allow uploads" to be enabled in settings.'
        : 'Attachments On-Demand: uploads are disabled. Enable "Allow uploads" in settings first.',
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
          (!options.requireFolder || Boolean(normalizeFolder(r.localFolder))),
      );
    if (enabledRules.length === 0) {
      if (!options.quiet) {
        new Notice("Attachments On-Demand: no enabled folder mapping rules.");
      }
      return null;
    }
    return enabledRules;
  }

  notifyCollisionRenamed(oldPath: string, newPath: string): void {
    if (this.ctx.isUnloading()) return;
    showClickableNotice(
      `Attachments On-Demand: "${baseName(oldPath)}" already exists on remote. Renamed local copy to "${baseName(newPath)}" and restored 0-byte placeholder. Click to open.`,
      () => {
        const abs = this.ctx.app.vault.getAbstractFileByPath(newPath);
        if (abs instanceof TFile) {
          void this.ctx.app.workspace.getLeaf(false).openFile(abs);
        }
      },
    );
  }

  notifyStaleRemoteCopy(oldPath: string): void {
    if (this.ctx.isUnloading() || !this.ctx.getSettings().allowUpload) return;
    this.pendingStaleNoticePaths.add(oldPath);
    if (this.staleNoticeTimer) clearTimeout(this.staleNoticeTimer);
    this.staleNoticeTimer = setTimeout(() => {
      this.staleNoticeTimer = null;
      const paths = Array.from(this.pendingStaleNoticePaths);
      this.pendingStaleNoticePaths.clear();
      if (
        this.ctx.isUnloading() ||
        !this.ctx.getSettings().allowUpload ||
        paths.length === 0
      ) {
        return;
      }
      const msg =
        paths.length === 1
          ? `Attachments On-Demand: moved "${baseName(paths[0])}". Old remote copy still exists — click to open AOD Sync.`
          : `Attachments On-Demand: ${paths.length} files moved. Old remote copies still exist — click to open AOD Sync.`;
      showClickableNotice(msg, () => void this.openConflictsPanel("stale-copies"));
    }, 500);
  }

  notifyPlaceholderRenamed(oldPath: string): void {
    if (this.ctx.isUnloading()) return;
    this.pendingPlaceholderRenamePaths.add(oldPath);
    if (this.placeholderRenameTimer) clearTimeout(this.placeholderRenameTimer);
    this.placeholderRenameTimer = setTimeout(() => {
      this.placeholderRenameTimer = null;
      const paths = Array.from(this.pendingPlaceholderRenamePaths);
      this.pendingPlaceholderRenamePaths.clear();
      if (this.ctx.isUnloading() || paths.length === 0) return;
      const msg =
        paths.length === 1
          ? `Attachments On-Demand: moved 0-byte placeholder "${baseName(paths[0])}". Remote file was not moved — rename it on remote storage or download before moving.`
          : `Attachments On-Demand: ${paths.length} 0-byte placeholders moved. Remote files were not moved — rename them on remote storage or download before moving.`;
      new Notice(msg, 8000);
    }, 500);
  }

  populateContextMenu(menu: Menu, items: TAbstractFile[]): void {
    const settings = this.ctx.getSettings();
    const single = items.length === 1 ? items[0] : null;
    const addAction = (
      title: string,
      icon: string,
      run: () => Promise<unknown> | void,
    ) => {
      menu.addItem((item) =>
        item
          .setTitle(title)
          .setIcon(icon)
          .setSection("action")
          .onClick(() => void run()),
      );
    };

    if (single instanceof TFile && !isInsideTempDir(single.path)) {
      const target = isExtensionAllowed(single.path, settings.extensions)
        ? resolveRemoteTarget(single.path, settings.rules)
        : null;
      if (target) {
        addAction("AOD: Refresh placeholders", "refresh-cw", () =>
          this.refreshRulePlaceholders(target.rule),
        );
        if (
          single.stat.size === 0 &&
          this.ctx.hydrator.isPathFailed(single.path)
        ) {
          addAction("AOD: Retry download", "download", () =>
            this.retryFailedDownload(single),
          );
        }
        addAction("AOD: Copy remote URL", "link", () =>
          this.copyRemoteUrl(single),
        );
      }
    } else if (single instanceof TFolder) {
      const rule = findMatchingRuleForFolder(single.path, settings.rules);
      if (rule) {
        addAction("AOD: Refresh placeholders", "refresh-cw", () =>
          this.refreshRulePlaceholders(rule),
        );
      }
    }

    const dehydrateTargets = this.collectSelectedRuleFiles(items).filter(
      (f) => f.stat.size > 0,
    );
    if (dehydrateTargets.length > 0) {
      const label =
        single instanceof TFolder || single instanceof TFile
          ? `"${single.name}"`
          : `${dehydrateTargets.length} selected files`;
      const title =
        single instanceof TFolder
          ? "AOD: Dehydrate folder"
          : dehydrateTargets.length > 1
            ? `AOD: Dehydrate ${dehydrateTargets.length} files`
            : "AOD: Dehydrate";
      addAction(title, "cloud-off", () =>
        this.dehydrateSelection(dehydrateTargets, label),
      );
    }

    const delSelection = resolveRemoteDeleteSelection(
      items,
      this.ctx.app.vault,
      settings,
    );
    if (!delSelection) return;

    const delTitle = delSelection.singleSubfolder
      ? "AOD: Delete folder attachments (local & remote)"
      : delSelection.targets.length > 1
        ? `AOD: Delete ${delSelection.targets.length} files (local & remote)`
        : "AOD: Delete local & remote";

    menu.addItem((item) =>
      item
        .setTitle(delTitle)
        .setIcon("trash-2")
        .setWarning(true)
        .setSection("danger")
        .onClick(() => void this.deleteLocalAndRemote(delSelection)),
    );
  }

  private collectSelectedRuleFiles(items: TAbstractFile[]): TFile[] {
    const settings = this.ctx.getSettings();
    const byPath = new Map<string, TFile>();
    let allFiles: TFile[] | null = null;

    for (const item of items) {
      if (item instanceof TFile) {
        if (
          !isInsideTempDir(item.path) &&
          isExtensionAllowed(item.path, settings.extensions) &&
          resolveRemoteTarget(item.path, settings.rules)
        ) {
          byPath.set(item.path, item);
        }
      } else if (item instanceof TFolder) {
        const rule = findMatchingRuleForFolder(item.path, settings.rules);
        if (!rule) continue;
        const prefix = `${normalizeFolder(item.path)}/`;
        allFiles ??= this.ctx.app.vault.getFiles();
        for (const { file } of iterRuleFiles(
          allFiles,
          rule,
          settings.extensions,
          settings.rules,
        )) {
          if (file.path.startsWith(prefix)) byPath.set(file.path, file);
        }
      }
    }
    return Array.from(byPath.values());
  }

  async refreshRulePlaceholders(
    rule: FolderRule,
    options: { quiet?: boolean } = {},
  ): Promise<SyncRuleSummary | null> {
    const { app, hydrator, secrets, suppressor, isUnloading } = this.ctx;
    const settings = this.ctx.getSettings();
    const quiet = Boolean(options.quiet);
    const label = rule.localFolder || rule.id;

    if (!rule.enabled) {
      if (!quiet) {
        new Notice(`Attachments On-Demand ("${label}"): rule is disabled.`);
      }
      return null;
    }

    if (!quiet) {
      new Notice(
        `Attachments On-Demand: refreshing placeholders for "${label}"...`,
      );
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
        (canOpenPanel ? " Click to open AOD Sync." : "");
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
  }

  async refreshAllPlaceholders(
    options: { quiet?: boolean } = {},
  ): Promise<SyncRuleSummary[]> {
    const { isUnloading } = this.ctx;
    const quiet = Boolean(options.quiet);

    if (this.isSyncingPlaceholders) {
      if (!quiet) {
        new Notice(
          "Attachments On-Demand: placeholder update already in progress.",
        );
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
        const summary = await this.refreshRulePlaceholders(rule, { quiet });
        if (summary) results.push(summary);
      }
      if (!quiet && this.ctx.uploader.getConflicts().length > 0) {
        await this.ctx.onOpenConflictsPanel?.("conflicts");
      }
      return results;
    } finally {
      this.isSyncingPlaceholders = false;
    }
  }

  async dehydrateSelection(
    files: Iterable<TFile>,
    confirmLabel: string,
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
          ? `Attachments On-Demand: no managed cached files to dehydrate (${preview.unmanagedFiles} unmanaged local ${plural(preview.unmanagedFiles, "file")} kept untouched).`
          : "Attachments On-Demand: no hydrated files to dehydrate.",
      );
      return { dehydratedFiles: 0, reclaimedBytes: 0 };
    }

    const confirmed = await confirmDialog(app, {
      title: `Dehydrate ${confirmLabel}`,
      message: `${preview.managedFiles} managed cached ${plural(preview.managedFiles, "file")} (${formatBytes(preview.managedBytes)}) will be truncated to 0-byte placeholders and can be re-downloaded on demand.`,
      notice:
        preview.unmanagedFiles > 0
          ? {
              text: `${preview.unmanagedFiles} unmanaged local ${plural(preview.unmanagedFiles, "file")} (${formatBytes(preview.unmanagedBytes)}) will be kept untouched.`,
            }
          : undefined,
      confirmText: "Dehydrate",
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
        onDehydrated: (path) => hydrator.onFileDehydrated(path),
        managedEntries,
        log: (m, ...a) => hydrator.log(m, ...a),
      },
    );
    new Notice(
      `Attachments On-Demand: dehydrated ${summary.dehydratedFiles} ${plural(summary.dehydratedFiles, "file")}, reclaimed ${formatBytes(summary.reclaimedBytes)}.`,
    );
    return summary;
  }

  async dehydrateAll(): Promise<void> {
    if (!this.getEnabledRules({ requireFolder: true })) return;
    await this.dehydrateSelection(this.ctx.app.vault.getFiles(), "all folders");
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
            ? "Connected (directory has more than one page of entries)."
            : `Connected (${result.size} top-level ${plural(result.size, "object")} visible).`,
      };
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      return { ok: false, message: redactRuleSecrets(raw, rule, secrets) };
    }
  }

  private async downloadWithNotice(
    file: TFile,
    suffix = "",
    onOk?: () => void,
  ): Promise<void> {
    const res = await this.ctx.hydrator.overwriteLocalFromRemote(file);
    if (res.ok) {
      onOk?.();
      new Notice(`Attachments On-Demand: downloaded "${file.name}"${suffix}.`);
    } else {
      new Notice(
        `Attachments On-Demand: failed to download "${file.name}" (${res.error ?? "unknown error"}).`,
      );
    }
  }

  private notifyUploadOutcome(path: string, status: string, suffix = ""): void {
    if (status === "uploaded") {
      new Notice(
        `Attachments On-Demand: uploaded "${baseName(path)}"${suffix}.`,
      );
    } else if (status === "failed") {
      new Notice(
        `Attachments On-Demand: failed to upload "${baseName(path)}".`,
      );
    }
  }

  async retryFailedDownload(file: TFile): Promise<void> {
    this.ctx.hydrator.retryFailedPath(file.path);
    await this.downloadWithNotice(file);
  }

  async copyRemoteUrl(file: TFile): Promise<void> {
    const target = resolveRemoteTarget(file.path, this.ctx.getSettings().rules);
    if (!target) {
      new Notice("Attachments On-Demand: no enabled rule matches this file.");
      return;
    }
    try {
      if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
        throw new Error("Clipboard API unavailable");
      }
      await navigator.clipboard.writeText(target.remoteUrl);
      new Notice(`Attachments On-Demand: copied remote URL for "${file.name}".`);
    } catch (err) {
      new Notice(
        `Attachments On-Demand: failed to copy URL (${err instanceof Error ? err.message : String(err)}).`,
      );
    }
  }

  async retryPendingUpload(path: string): Promise<void> {
    if (!this.requireUploadsEnabled()) return;
    this.notifyUploadOutcome(
      path,
      await this.ctx.uploader.retryPendingUpload(path),
    );
  }

  removePendingUpload(path: string): void {
    this.ctx.uploader.removePendingUpload(path);
  }

  async uploadNonConflictingFiles(): Promise<void> {
    const { uploader } = this.ctx;
    if (!this.ctx.getSettings().allowUpload) {
      const { pending } = uploader.getStats();
      new Notice(
        pending > 0
          ? `Attachments On-Demand: uploads are disabled (${pending} pending ${plural(pending, "upload")} paused).`
          : 'Attachments On-Demand: uploads are disabled. Enable "Allow uploads" in settings first.',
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
      await this.ctx.onOpenConflictsPanel?.("conflicts");
    }

    const skipped = [
      scanRes.skippedPending > 0 &&
        `${scanRes.skippedPending} already queued or uploading`,
      scanRes.skippedRemoteExisting > 0 &&
        `${scanRes.skippedRemoteExisting} already synced`,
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
          ? `Attachments On-Demand: no new files to upload (${skipped.join(", ")}).`
          : "Attachments On-Demand: no local files to upload.",
      );
      return;
    }

    const parts = [
      (totalUploaded > 0 || scanRes.errors.length === 0) &&
        `${totalUploaded} uploaded`,
      scanRes.refreshed > 0 && `${scanRes.refreshed} downloaded`,
      scanRes.conflicts > 0 &&
        `${scanRes.conflicts} ${plural(scanRes.conflicts, "conflict")}`,
      ...skipped,
      blockedCount > 0 && `${blockedCount} blocked`,
      totalFailed > 0 && `${totalFailed} failed`,
      scanRes.errors.length > 0 &&
        `${scanRes.errors.length} ${plural(scanRes.errors.length, "scan error")}`,
    ].filter(Boolean);
    new Notice(`Attachments On-Demand: ${parts.join(", ")}.`);
  }

  async openConflictsPanel(focusSection?: PanelFocusSection): Promise<void> {
    await this.ctx.onOpenConflictsPanel?.(focusSection);
  }

  dismissLocalOnlyFiles(paths: string[]): void {
    this.ctx.uploader.dismissLocalOnlyFiles(paths);
  }

  async uploadLocalOnlyFile(path: string): Promise<void> {
    if (!this.requireUploadsEnabled()) return;
    this.notifyUploadOutcome(
      path,
      await this.ctx.uploader.uploadLocalOnlyFile(path),
    );
  }

  async uploadLocalOnlyFiles(paths: string[]): Promise<void> {
    if (!this.requireUploadsEnabled()) return;
    if (paths.length === 0) return;

    const outcomes = await Promise.all(
      paths.map((path) =>
        this.ctx.isUnloading()
          ? Promise.resolve("cancelled" as const)
          : this.ctx.uploader.uploadLocalOnlyFile(path),
      ),
    );
    const uploaded = outcomes.filter((s) => s === "uploaded").length;
    const failed = outcomes.filter((s) => s === "failed").length;
    if (uploaded === 0 && failed === 0) {
      new Notice("Attachments On-Demand: no local-only files to upload.");
      return;
    }
    const parts = [`${uploaded} uploaded`];
    if (failed > 0) parts.push(`${failed} failed`);
    new Notice(`Attachments On-Demand: ${parts.join(", ")}.`);
  }

  async resolveConflictByDownload(path: string): Promise<void> {
    const abs = this.ctx.app.vault.getAbstractFileByPath(path);
    if (!(abs instanceof TFile)) {
      this.ctx.uploader.clearConflict(path);
      return;
    }
    await this.downloadWithNotice(abs, " from remote", () =>
      this.ctx.uploader.clearConflict(path),
    );
  }

  async resolveConflictByUpload(path: string): Promise<void> {
    if (!this.requireUploadsEnabled()) return;
    this.notifyUploadOutcome(
      path,
      await this.ctx.uploader.resolveConflictByUpload(path),
      " to remote",
    );
  }

  private async resolveAllConflicts(
    title: string,
    buildMessage: (n: number) => string,
    confirmText: string,
    verb: string,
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

    const results = await Promise.all(
      conflicts.map((c) =>
        isUnloading() ? Promise.resolve("skip" as const) : runOne(c.path),
      ),
    );
    const ok = results.filter((r) => r === "ok").length;
    const failed = results.filter((r) => r === "failed").length;
    const parts = [`${ok} ${verb}`];
    if (failed > 0) parts.push(`${failed} failed`);
    new Notice(`Attachments On-Demand: ${parts.join(", ")}.`);
  }

  async resolveAllConflictsByDownload(): Promise<void> {
    const { app, hydrator, uploader } = this.ctx;
    await this.resolveAllConflicts(
      "Download all conflicts",
      (n) =>
        `Download from remote and overwrite ${n} local ${plural(n, "file")}? Local changes in these files will be replaced.`,
      "Download all",
      "downloaded",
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
      "Upload all conflicts",
      (n) =>
        `Upload local copies and overwrite ${n} remote ${plural(n, "file")}? Remote versions of these files will be replaced.`,
      "Upload all",
      "uploaded",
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
      new Notice("Attachments On-Demand: pending upload queue is already empty.");
      return;
    }
    const confirmed = await confirmDialog(app, {
      title: "Clear pending upload queue",
      message: `Clear ${count} pending upload ${plural(count, "record")}? Local files will NOT be deleted. Queued uploads will be removed from the queue; uploads already in progress may still finish.`,
      confirmText: "Clear queue",
      confirmClass: "mod-warning",
    });
    if (!confirmed || isUnloading()) return;
    const cleared = uploader.clearPendingQueue();
    new Notice(
      `Attachments On-Demand: cleared ${cleared} pending upload ${plural(cleared, "record")}.`,
    );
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
        `Attachments On-Demand: cannot delete more than ${MAX_REMOTE_DELETE_FILES} files at once (found ${count}).`,
      );
      return false;
    }
    if (opts.busyCount > 0) {
      new Notice(`Attachments On-Demand: ${opts.busyMessage(opts.busyCount)}`);
      return false;
    }

    const refNotes = countReferencingNotes(app, new Set(opts.targetPaths));
    const dangerParts = [
      "Remote deletion is permanent and cannot be undone.",
      opts.extraDanger,
      refNotes > 0 &&
        `Warning: ${refNotes} ${plural(refNotes, "note")} currently ${refNotes === 1 ? "links" : "link"} to ${count === 1 ? "this path" : "these paths"}.`,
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

  async deleteLocalAndRemote(selection: RemoteDeleteSelection): Promise<void> {
    const { app, hydrator, secrets, isUnloading } = this.ctx;
    if (!this.requireUploadsEnabled(true)) return;
    const settings = this.ctx.getSettings();
    const { targets, singleSubfolder } = selection;

    const ok = await this.confirmRemoteDeletion({
      targetPaths: targets.map((t) => t.file.path),
      busyCount: targets.filter((t) => this.isPathProtected(t.file.path)).length,
      busyMessage: (n) =>
        `${n} selected ${plural(n, "file")} ${n === 1 ? "is" : "are"} queued for upload or currently transferring. Wait for it to finish or clear the pending upload queue first.`,
      title: singleSubfolder
        ? `Delete folder "${singleSubfolder.folder.name}" (local & remote)`
        : "Delete local & remote",
      message: singleSubfolder
        ? `Delete ${targets.length} attachment ${plural(targets.length, "file")} inside "${singleSubfolder.folder.name}" from remote storage and local vault? Non-empty local files will be removed per your Obsidian deletion setting (non-attachment files are kept untouched).`
        : targets.length === 1
          ? `Delete "${targets[0].file.name}" from remote storage and remove ${targets[0].file.stat.size > 0 ? "the local copy (per your Obsidian deletion setting)" : "its local 0-byte placeholder"}?`
          : `Delete ${targets.length} selected attachment ${plural(targets.length, "file")} from remote storage and local vault? Non-empty local files will be removed per your Obsidian deletion setting.`,
      confirmText: "Delete",
    });
    if (!ok) return;

    const progressNotice =
      targets.length > 1
        ? new Notice(
            `Attachments On-Demand: deleting ${targets.length} ${plural(targets.length, "file")} from remote and local...`,
            0,
          )
        : null;

    let summary;
    try {
      summary = await executeRemoteDelete(selection, {
        app,
        settings,
        secrets,
        isCancelled: isUnloading,
        log: (m, ...a) => hydrator.log(m, ...a),
      });
    } finally {
      progressNotice?.hide();
    }

    const details = [
      summary.remoteFailed.length > 0 &&
        `${summary.remoteFailed.length} remote ${plural(summary.remoteFailed.length, "failure")} (kept locally)`,
      summary.localFailed.length > 0 &&
        `${summary.localFailed.length} local ${plural(summary.localFailed.length, "failure")}`,
    ].filter(Boolean);

    if (details.length === 0) {
      new Notice(
        `Attachments On-Demand: deleted ${summary.deleted} ${plural(summary.deleted, "file")} from local and remote.`,
      );
    } else {
      new Notice(
        `Attachments On-Demand: deleted ${summary.deleted} ${plural(summary.deleted, "file")}, ${details.join(", ")}.`,
      );
      console.warn("[AttachmentsOnDemand] Remote delete errors:", summary);
    }
  }

  dismissStaleRemoteCopies(oldPaths: string[]): void {
    this.ctx.uploader.dismissStaleRemoteCopies(oldPaths);
  }

  async deleteStaleRemoteCopies(oldPaths: string[]): Promise<void> {
    const { app, hydrator, uploader, secrets, isUnloading } = this.ctx;
    if (!this.requireUploadsEnabled(true)) return;
    const settings = this.ctx.getSettings();

    const wanted = new Set(oldPaths);
    const entries = uploader
      .getStaleRemoteCopies()
      .filter((e) => wanted.has(e.oldPath));
    const outsideCount = entries.filter(
      (e) => !resolveRemoteTarget(e.newPath, settings.rules),
    ).length;
    const isSingle = entries.length === 1;

    const ok = await this.confirmRemoteDeletion({
      targetPaths: entries.map((e) => e.oldPath),
      busyCount: entries.filter((e) => uploader.isPathPending(e.newPath)).length,
      busyMessage: (n) =>
        `${n} moved ${plural(n, "file")} ${n === 1 ? "is" : "are"} still queued or uploading at the new path. Wait for upload to finish before deleting the old remote copy.`,
      extraDanger:
        outsideCount > 0
          ? `${outsideCount} moved ${plural(outsideCount, "file")} ${outsideCount === 1 ? "is" : "are"} outside enabled rule folders (no remote backup will remain).`
          : undefined,
      title: isSingle
        ? "Delete old remote copy"
        : `Delete ${entries.length} old remote copies`,
      message: isSingle
        ? `Delete the old remote copy at "${entries[0].oldPath}"? Your moved file at "${entries[0].newPath}" will NOT be modified.`
        : `Delete ${entries.length} old remote copies left behind after moving files? Your moved files at their new locations will NOT be modified.`,
      confirmText: isSingle ? "Delete remote" : "Delete all",
    });
    if (!ok) return;

    const summary = await executeDeleteStaleRemoteCopies(entries, {
      app,
      settings,
      secrets,
      isCancelled: isUnloading,
      log: (m, ...a) => hydrator.log(m, ...a),
    });
    if (summary.deletedPaths.length > 0) {
      uploader.dismissStaleRemoteCopies(summary.deletedPaths);
    }

    const copyWord = plural(summary.deletedPaths.length, "copy", "copies");
    const suffix =
      summary.remoteFailed.length > 0
        ? `, ${summary.remoteFailed.length} failed`
        : "";
    new Notice(
      `Attachments On-Demand: deleted ${summary.deletedPaths.length} old remote ${copyWord}${suffix}.`,
    );
    if (summary.remoteFailed.length > 0) {
      console.warn(
        "[AttachmentsOnDemand] Old remote copy delete errors:",
        summary.remoteFailed,
      );
    }
  }
}

export function registerPluginCommands(
  plugin: Plugin,
  actions: PluginActions,
): void {
  const defs: Array<[string, string, () => unknown]> = [
    ["refresh-all-placeholders", "Refresh all placeholders", () => actions.refreshAllPlaceholders()],
    ["upload-non-conflicting-files", "Upload non-conflicting files", () => actions.uploadNonConflictingFiles()],
    ["clear-pending-uploads", "Clear pending uploads", () => actions.clearPendingUploads()],
    ["open-conflicts-panel", "Open status & conflicts panel", () => actions.openConflictsPanel()],
    ["dehydrate-all-folders", "Dehydrate all folders", () => actions.dehydrateAll()],
  ];
  for (const [id, name, run] of defs) {
    plugin.addCommand({ id, name, callback: () => void run() });
  }
}
