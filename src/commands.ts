import { Notice, type App, type Plugin } from "obsidian";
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
  promptConfirmClearUploads,
  promptConfirmDehydrate,
} from "./ui/confirm-modal";
import type { AttachmentUploader } from "./upload";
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
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return count === 1 ? singular : pluralForm;
}

function formatSyncSummaryNotice(
  label: string,
  summary: SyncRuleSummary,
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

  async updateRulePlaceholders(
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
      new Notice(`Attachments On-Demand: updating placeholders for "${label}"...`);
    }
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
      },
    );

    const hasChanges =
      summary.created > 0 || summary.removedPlaceholders > 0;
    const hasErrors = summary.errors.length > 0;

    if (!quiet || hasChanges || (hasErrors && settings.showErrorNotices)) {
      new Notice(formatSyncSummaryNotice(label, summary));
    }
    if (hasErrors) {
      console.warn("[AttachmentsOnDemand] Update errors:", summary.errors);
    }
    return summary;
  }

  async updateAllPlaceholders(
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
        const summary = await this.updateRulePlaceholders(rule, { quiet });
        if (summary) results.push(summary);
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
        includeUnmanaged: boolean;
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
    if (preview.managedFiles === 0 && preview.unmanagedFiles === 0) {
      new Notice(`${noticePrefix}: no hydrated files to dehydrate.`);
      return { dehydratedFiles: 0, reclaimedBytes: 0 };
    }

    const choice = await promptConfirmDehydrate(app, {
      label: confirmLabel,
      managedFiles: preview.managedFiles,
      managedBytesText: formatBytes(preview.managedBytes),
      unmanagedFiles: preview.unmanagedFiles,
      unmanagedBytesText: formatBytes(preview.unmanagedBytes),
    });
    if (!choice.confirmed || isUnloading()) {
      return { dehydratedFiles: 0, reclaimedBytes: 0 };
    }

    const summary = await runDehydrate({
      isProtected,
      suppressor,
      onDehydrated: (path) => hydrator.onFileDehydrated(path),
      managedEntries,
      includeUnmanaged: choice.includeUnmanaged,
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

  async retryPendingUploads(): Promise<void> {
    const { uploader } = this.ctx;
    const settings = this.ctx.getSettings();
    const statsBefore = uploader.getStats();
    if (statsBefore.pending === 0 && !statsBefore.persistError) {
      new Notice("Attachments On-Demand: no pending uploads.");
      return;
    }
    const res = await uploader.retryAllPending({ includeBlocked: true });
    if (res.attempted === 0) {
      const statsAfter = uploader.getStats();
      new Notice(
        statsAfter.persistError
          ? `Attachments On-Demand: upload queue still failed to save (${statsAfter.persistError}).`
          : !settings.allowUpload
            ? `Attachments On-Demand: ${statsAfter.pending} pending ${plural(statsAfter.pending, "upload")} paused ("Allow uploads" is disabled).`
            : "Attachments On-Demand: upload queue state saved.",
      );
      return;
    }
    new Notice(
      `Attachments On-Demand: retried ${res.attempted} ${plural(res.attempted, "upload")} (${res.uploaded} uploaded, ${res.failed} failed).`,
    );
  }

  async uploadLocalOnlyFiles(): Promise<void> {
    const settings = this.ctx.getSettings();
    if (!settings.allowUpload) {
      new Notice(
        'Attachments On-Demand: uploads are disabled. Enable "Allow uploads" in settings first.',
      );
      return;
    }
    if (!this.getEnabledRules({ requireFolder: true })) return;
    const res = await this.ctx.uploader.scanAndEnqueueLocalOnlyFiles();
    if (res.uploaded === 0 && res.failed === 0 && res.errors.length === 0) {
      new Notice(
        res.skippedRemoteExisting > 0
          ? `Attachments On-Demand: all ${res.skippedRemoteExisting} local ${plural(res.skippedRemoteExisting, "file")} already on remote.`
          : "Attachments On-Demand: no local files to upload.",
      );
      return;
    }
    const parts: string[] = [`${res.uploaded} uploaded`];
    if (res.skippedRemoteExisting > 0) {
      parts.push(`${res.skippedRemoteExisting} already on remote`);
    }
    if (res.failed > 0) parts.push(`${res.failed} failed`);
    if (res.errors.length > 0) {
      parts.push(`${res.errors.length} ${plural(res.errors.length, "scan error")}`);
    }
    new Notice(`Attachments On-Demand: ${parts.join(", ")}.`);
  }

  async clearPendingUploads(): Promise<void> {
    const { app, uploader, isUnloading } = this.ctx;
    const count = uploader.getStats().pending;
    if (count === 0) {
      new Notice("Attachments On-Demand: pending upload queue is already empty.");
      return;
    }
    const confirmed = await promptConfirmClearUploads(app, count);
    if (!confirmed || isUnloading()) return;
    const cleared = uploader.clearPendingQueue();
    new Notice(
      `Attachments On-Demand: cleared ${cleared} pending upload ${plural(cleared, "record")}.`,
    );
  }
}

export function registerPluginCommands(
  plugin: Plugin,
  actions: PluginActions,
): void {
  plugin.addCommand({
    id: "update-all-placeholders",
    name: "Update all placeholders",
    callback: () => actions.updateAllPlaceholders(),
  });
  plugin.addCommand({
    id: "retry-pending-uploads",
    name: "Retry pending uploads",
    callback: () => actions.retryPendingUploads(),
  });
  plugin.addCommand({
    id: "upload-local-only-files",
    name: "Upload local files missing on remote",
    callback: () => actions.uploadLocalOnlyFiles(),
  });
  plugin.addCommand({
    id: "clear-pending-uploads",
    name: "Clear pending upload queue",
    callback: () => actions.clearPendingUploads(),
  });
  plugin.addCommand({
    id: "dehydrate-all-folders",
    name: "Dehydrate all folders",
    callback: () => actions.dehydrateAll(),
  });
}
