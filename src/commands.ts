import { Notice, TFile, type App, type Plugin } from "obsidian";
import {
  dehydrateAllRules,
  dehydrateRuleFolder,
  previewDehydrateCandidates,
  type PlaceholderHydrator,
} from "./download";
import { formatBytes, normalizeFolder } from "./core/rules";
import type { SecretResolver } from "./core/secrets";
import { syncPlaceholdersForRule } from "./download/placeholder-sync";
import type {
  AttachmentsOnDemandSettings,
  DehydrateSummary,
  FolderRule,
  SyncRuleSummary,
} from "./core/types";
import {
  countReferencingNotes,
  executeRemoteDelete,
  MAX_REMOTE_DELETE_FILES,
  type AttachmentUploader,
  type RemoteDeleteSelection,
} from "./upload";
import { confirmDialog } from "./ui/confirm-modal";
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
  onOpenConflictsPanel?: () => Promise<void> | void;
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return count === 1 ? singular : pluralForm;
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

  constructor(ctx: PluginActionsContext) {
    this.ctx = ctx;
  }

  private isPathProtected(path: string): boolean {
    return (
      this.ctx.hydrator.isPathPending(path) ||
      this.ctx.uploader.isPathPending(path)
    );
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
        new Notice(
          `Attachments On-Demand ("${label}"): rule is disabled.`,
        );
      }
      return null;
    }

    if (!quiet) {
      new Notice(`Attachments On-Demand: refreshing placeholders for "${label}"...`);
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
        onCompleteRemoteEntries: (entriesByPath) => {
          const res = this.ctx.uploader.reconcileConflictsForRule(
            rule,
            entriesByPath,
          );
          detectedConflicts = res.conflicts;
        },
      },
    );

    const hasChanges =
      summary.created > 0 ||
      summary.removedPlaceholders > 0 ||
      detectedConflicts > 0;
    const hasErrors = summary.errors.length > 0;

    if (!quiet || hasChanges || (hasErrors && settings.showErrorNotices)) {
      new Notice(formatSyncSummaryNotice(label, summary, detectedConflicts));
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
        new Notice("Attachments On-Demand: placeholder update already in progress.");
      }
      return [];
    }
    const enabledRules = this.getEnabledRules({ quiet });
    if (!enabledRules) return [];

    this.isSyncingPlaceholders = true;
    try {
      if (!quiet) {
        this.ctx.onManualUpdateAll?.();
      }

      const results: SyncRuleSummary[] = [];
      for (const rule of enabledRules) {
        if (isUnloading()) break;
        const summary = await this.refreshRulePlaceholders(rule, { quiet });
        if (summary) results.push(summary);
      }
      if (!quiet && this.ctx.uploader.getConflicts().length > 0) {
        await this.ctx.onOpenConflictsPanel?.();
      }
      return results;
    } finally {
      this.isSyncingPlaceholders = false;
    }
  }

  private async confirmAndDehydrate(
    targetRules: FolderRule[],
    confirmLabel: string,
    noticePrefix: string,
    runDehydrate: (
      opts: {
        isProtected: (path: string) => boolean;
        suppressor: InternalWriteSuppressor;
        onDehydrated: (path: string) => void;
        managedEntries: ReturnType<PlaceholderHydrator["getManagedEntries"]>;
        log: (m: string, ...a: unknown[]) => void;
      },
    ) => Promise<DehydrateSummary>,
  ): Promise<DehydrateSummary> {
    const { app, hydrator, suppressor, isUnloading } = this.ctx;
    const settings = this.ctx.getSettings();
    const managedEntries = hydrator.getManagedEntries();
    const isProtected = (path: string) => this.isPathProtected(path);

    const preview = previewDehydrateCandidates(
      app.vault,
      targetRules,
      settings.extensions,
      { allRules: settings.rules, isProtected, managedEntries },
    );
    if (preview.managedFiles === 0) {
      new Notice(
        preview.unmanagedFiles > 0
          ? `${noticePrefix}: no managed cached files to dehydrate (${preview.unmanagedFiles} unmanaged local ${plural(preview.unmanagedFiles, "file")} kept untouched).`
          : `${noticePrefix}: no hydrated files to dehydrate.`,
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

    const summary = await runDehydrate({
      isProtected,
      suppressor,
      onDehydrated: (path) => hydrator.onFileDehydrated(path),
      managedEntries,
      log: (m, ...a) => hydrator.log(m, ...a),
    });
    new Notice(
      `${noticePrefix}: dehydrated ${summary.dehydratedFiles} ${plural(summary.dehydratedFiles, "file")}, reclaimed ${formatBytes(summary.reclaimedBytes)}.`,
    );
    return summary;
  }

  async dehydrateRule(rule: FolderRule): Promise<DehydrateSummary> {
    const { app } = this.ctx;
    const settings = this.ctx.getSettings();
    const label = rule.localFolder || rule.id;

    if (!rule.enabled || !normalizeFolder(rule.localFolder)) {
      new Notice(
        `Attachments On-Demand ("${label}"): rule must be enabled with a valid local folder before dehydrating.`,
      );
      return { dehydratedFiles: 0, reclaimedBytes: 0 };
    }

    return this.confirmAndDehydrate(
      [rule],
      `"${label}"`,
      `Attachments On-Demand ("${label}")`,
      (opts) =>
        dehydrateRuleFolder(app.vault, rule, settings.extensions, {
          ...opts,
          allRules: settings.rules,
        }),
    );
  }

  async dehydrateAll(): Promise<void> {
    const { app } = this.ctx;
    const settings = this.ctx.getSettings();
    const enabledRules = this.getEnabledRules({ requireFolder: true });
    if (!enabledRules) return;

    await this.confirmAndDehydrate(
      enabledRules,
      "all folders",
      "Attachments On-Demand",
      (opts) =>
        dehydrateAllRules(app.vault, settings.rules, settings.extensions, opts),
    );
  }

  async uploadNonConflictingFiles(): Promise<void> {
    const settings = this.ctx.getSettings();
    const { uploader } = this.ctx;
    if (!settings.allowUpload) {
      const stats = uploader.getStats();
      new Notice(
        stats.pending > 0
          ? `Attachments On-Demand: uploads are disabled (${stats.pending} pending ${plural(stats.pending, "upload")} paused).`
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
      await this.ctx.onOpenConflictsPanel?.();
    }

    if (
      totalUploaded === 0 &&
      scanRes.refreshed === 0 &&
      scanRes.conflicts === 0 &&
      totalFailed === 0 &&
      blockedCount === 0 &&
      scanRes.errors.length === 0
    ) {
      const skippedParts: string[] = [];
      if (scanRes.skippedPending > 0) {
        skippedParts.push(`${scanRes.skippedPending} already queued or uploading`);
      }
      if (scanRes.skippedRemoteExisting > 0) {
        skippedParts.push(`${scanRes.skippedRemoteExisting} already synced`);
      }
      new Notice(
        skippedParts.length > 0
          ? `Attachments On-Demand: no new files to upload (${skippedParts.join(", ")}).`
          : "Attachments On-Demand: no local files to upload.",
      );
      return;
    }

    const parts: string[] = [];
    if (totalUploaded > 0 || scanRes.errors.length === 0) {
      parts.push(`${totalUploaded} uploaded`);
    }
    if (scanRes.refreshed > 0) {
      parts.push(`${scanRes.refreshed} downloaded`);
    }
    if (scanRes.conflicts > 0) {
      parts.push(
        `${scanRes.conflicts} ${plural(scanRes.conflicts, "conflict")}`,
      );
    }
    if (scanRes.skippedPending > 0) {
      parts.push(`${scanRes.skippedPending} already queued or uploading`);
    }
    if (scanRes.skippedRemoteExisting > 0) {
      parts.push(`${scanRes.skippedRemoteExisting} already synced`);
    }
    if (blockedCount > 0) parts.push(`${blockedCount} blocked`);
    if (totalFailed > 0) parts.push(`${totalFailed} failed`);
    if (scanRes.errors.length > 0) {
      parts.push(
        `${scanRes.errors.length} ${plural(scanRes.errors.length, "scan error")}`,
      );
    }
    new Notice(`Attachments On-Demand: ${parts.join(", ")}.`);
  }

  async openConflictsPanel(): Promise<void> {
    await this.ctx.onOpenConflictsPanel?.();
  }

  async resolveConflictByDownload(path: string): Promise<void> {
    const abs = this.ctx.app.vault.getAbstractFileByPath(path);
    if (!(abs instanceof TFile)) {
      this.ctx.uploader.clearConflict(path);
      return;
    }
    const res = await this.ctx.hydrator.overwriteLocalFromRemote(abs);
    if (res.ok) {
      this.ctx.uploader.clearConflict(path);
      new Notice(`Attachments On-Demand: downloaded "${abs.name}" from remote.`);
    } else {
      new Notice(
        `Attachments On-Demand: failed to download "${abs.name}" (${res.error ?? "unknown error"}).`,
      );
    }
  }

  async resolveConflictByUpload(path: string): Promise<void> {
    const settings = this.ctx.getSettings();
    if (!settings.allowUpload) {
      new Notice(
        'Attachments On-Demand: uploads are disabled. Enable "Allow uploads" in settings first.',
      );
      return;
    }
    const status = await this.ctx.uploader.resolveConflictByUpload(path);
    const name = path.split("/").pop() ?? path;
    if (status === "uploaded") {
      new Notice(`Attachments On-Demand: uploaded "${name}" to remote.`);
    } else if (status === "failed") {
      new Notice(`Attachments On-Demand: failed to upload "${name}".`);
    }
  }

  async resolveAllConflictsByDownload(): Promise<void> {
    const { app, hydrator, uploader, isUnloading } = this.ctx;
    const conflicts = uploader.getConflicts();
    if (conflicts.length === 0) return;

    const confirmed = await confirmDialog(app, {
      title: "Download all conflicts",
      message: `Download from remote and overwrite ${conflicts.length} local ${plural(conflicts.length, "file")}? Local changes in these files will be replaced.`,
      confirmText: "Download all",
      confirmClass: "mod-warning",
    });
    if (!confirmed || isUnloading()) return;

    let downloaded = 0;
    let failed = 0;
    await Promise.all(
      conflicts.map(async (conflict) => {
        if (isUnloading()) return;
        const abs = app.vault.getAbstractFileByPath(conflict.path);
        if (!(abs instanceof TFile)) {
          uploader.clearConflict(conflict.path);
          return;
        }
        const res = await hydrator.overwriteLocalFromRemote(abs);
        if (res.ok) {
          uploader.clearConflict(conflict.path);
          downloaded++;
        } else {
          failed++;
        }
      }),
    );

    const parts: string[] = [`${downloaded} downloaded`];
    if (failed > 0) parts.push(`${failed} failed`);
    new Notice(`Attachments On-Demand: ${parts.join(", ")}.`);
  }

  async resolveAllConflictsByUpload(): Promise<void> {
    const { app, uploader, isUnloading } = this.ctx;
    if (!this.ctx.getSettings().allowUpload) {
      new Notice(
        'Attachments On-Demand: uploads are disabled. Enable "Allow uploads" in settings first.',
      );
      return;
    }
    const conflicts = uploader.getConflicts();
    if (conflicts.length === 0) return;

    const confirmed = await confirmDialog(app, {
      title: "Upload all conflicts",
      message: `Upload local copies and overwrite ${conflicts.length} remote ${plural(conflicts.length, "file")}? Remote versions of these files will be replaced.`,
      confirmText: "Upload all",
      confirmClass: "mod-warning",
    });
    if (!confirmed || isUnloading()) return;

    const outcomes = await Promise.all(
      conflicts.map((conflict) =>
        isUnloading()
          ? Promise.resolve("cancelled" as const)
          : uploader.resolveConflictByUpload(conflict.path),
      ),
    );
    let uploaded = 0;
    let failed = 0;
    for (const status of outcomes) {
      if (status === "uploaded") uploaded++;
      else if (status === "failed") failed++;
    }
    const parts: string[] = [`${uploaded} uploaded`];
    if (failed > 0) parts.push(`${failed} failed`);
    new Notice(`Attachments On-Demand: ${parts.join(", ")}.`);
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

  async deleteLocalAndRemote(selection: RemoteDeleteSelection): Promise<void> {
    const { app, hydrator, secrets, isUnloading } = this.ctx;
    const settings = this.ctx.getSettings();
    if (!settings.allowUpload) {
      new Notice(
        'Attachments On-Demand: remote deletion requires "Allow uploads" to be enabled in settings.',
      );
      return;
    }

    const { targets, singleSubfolder } = selection;
    if (targets.length === 0) return;

    if (targets.length > MAX_REMOTE_DELETE_FILES) {
      new Notice(
        `Attachments On-Demand: cannot delete more than ${MAX_REMOTE_DELETE_FILES} files at once (found ${targets.length}). Delete smaller subfolders or use your remote storage client.`,
      );
      return;
    }

    const protectedCount = targets.filter((t) =>
      this.isPathProtected(t.file.path),
    ).length;
    if (protectedCount > 0) {
      new Notice(
        `Attachments On-Demand: ${protectedCount} selected ${plural(protectedCount, "file")} ${protectedCount === 1 ? "is" : "are"} queued for upload or currently transferring. Wait for it to finish or clear the pending upload queue first.`,
      );
      return;
    }

    const refNotes = countReferencingNotes(
      app,
      new Set(targets.map((t) => t.file.path)),
    );
    const dangerText =
      refNotes > 0
        ? `Remote deletion is permanent and cannot be undone. Warning: ${refNotes} ${plural(refNotes, "note")} currently ${refNotes === 1 ? "links" : "link"} to ${targets.length === 1 ? "this file" : "these files"}.`
        : "Remote deletion is permanent and cannot be undone.";

    let title: string;
    let message: string;
    if (singleSubfolder) {
      title = `Delete folder "${singleSubfolder.folder.name}" (local & remote)`;
      message = `Delete ${targets.length} attachment ${plural(targets.length, "file")} inside "${singleSubfolder.folder.name}" from remote storage and local vault? Non-empty local files will be removed per your Obsidian deletion setting (non-attachment files are kept untouched).`;
    } else if (targets.length === 1) {
      const targetFile = targets[0].file;
      title = "Delete local & remote";
      message =
        targetFile.stat.size > 0
          ? `Delete "${targetFile.name}" from remote storage and remove the local copy (per your Obsidian deletion setting)?`
          : `Delete "${targetFile.name}" from remote storage and remove its local 0-byte placeholder?`;
    } else {
      title = "Delete local & remote";
      message = `Delete ${targets.length} selected attachment ${plural(targets.length, "file")} from remote storage and local vault? Non-empty local files will be removed per your Obsidian deletion setting.`;
    }

    const confirmed = await confirmDialog(app, {
      title,
      message,
      notice: { text: dangerText, danger: true },
      confirmText: "Delete",
      confirmClass: "mod-warning",
    });
    if (!confirmed || isUnloading()) return;

    let progressNotice: Notice | null = null;
    if (targets.length > 1) {
      progressNotice = new Notice(
        `Attachments On-Demand: deleting ${targets.length} ${plural(targets.length, "file")} from remote and local...`,
        0,
      );
    }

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
      if (progressNotice) {
        try {
          progressNotice.hide();
        } catch {
          // Ignore in tests.
        }
      }
    }

    const failedTotal =
      summary.remoteFailed.length + summary.localFailed.length;
    if (failedTotal === 0) {
      new Notice(
        `Attachments On-Demand: deleted ${summary.deleted} ${plural(summary.deleted, "file")} from local and remote.`,
      );
    } else {
      const details: string[] = [];
      if (summary.remoteFailed.length > 0) {
        details.push(
          `${summary.remoteFailed.length} remote ${plural(summary.remoteFailed.length, "failure")} (kept locally)`,
        );
      }
      if (summary.localFailed.length > 0) {
        details.push(
          `${summary.localFailed.length} local ${plural(summary.localFailed.length, "failure")}`,
        );
      }
      new Notice(
        `Attachments On-Demand: deleted ${summary.deleted} ${plural(summary.deleted, "file")}, ${details.join(", ")}.`,
      );
      console.warn("[AttachmentsOnDemand] Remote delete errors:", {
        remoteFailed: summary.remoteFailed,
        localFailed: summary.localFailed,
      });
    }
  }
}

export function registerPluginCommands(
  plugin: Plugin,
  actions: PluginActions,
): void {
  plugin.addCommand({
    id: "refresh-all-placeholders",
    name: "Refresh all placeholders",
    callback: () => actions.refreshAllPlaceholders(),
  });
  plugin.addCommand({
    id: "upload-non-conflicting-files",
    name: "Upload non-conflicting files",
    callback: () => actions.uploadNonConflictingFiles(),
  });
  plugin.addCommand({
    id: "clear-pending-uploads",
    name: "Clear pending uploads",
    callback: () => actions.clearPendingUploads(),
  });
  plugin.addCommand({
    id: "open-conflicts-panel",
    name: "Open status & conflicts panel",
    callback: () => {
      void actions.openConflictsPanel();
    },
  });
  plugin.addCommand({
    id: "dehydrate-all-folders",
    name: "Dehydrate all folders",
    callback: () => actions.dehydrateAll(),
  });
}
