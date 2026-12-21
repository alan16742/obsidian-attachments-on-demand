import { around } from "monkey-around";
import { Notice, Plugin, type TFile, type Vault } from "obsidian";
import { dehydrateRuleFolder } from "./cache";
import { promptConfirmManualUpdate } from "./confirm-modal";
import { PlaceholderHydrator } from "./hydrator";
import {
  createObsidianLocalDeletePolicy,
  getLocalDeleteMode,
} from "./local-delete";
import { isRuleConfigured } from "./placeholder";
import {
  createObsidianSecretResolver,
  type SecretResolver,
} from "./secrets";
import {
  AttachmentsOnDemandSettingTab,
  formatBytes,
  sanitizeSettings,
} from "./settings";
import { syncPlaceholdersForRule } from "./sync/placeholder-sync";
import type {
  AttachmentsOnDemandSettings,
  DehydrateSummary,
  FolderRule,
  SyncRuleSummary,
} from "./types";

export default class AttachmentsOnDemandPlugin extends Plugin {
  settings!: AttachmentsOnDemandSettings;
  hydrator!: PlaceholderHydrator;
  secrets!: SecretResolver;
  private unpatchVault: (() => void) | null = null;
  private unloading = false;
  private saveQueue: Promise<void> = Promise.resolve();
  private startupUpdateTimer: ReturnType<typeof setTimeout> | null = null;
  private isSyncingPlaceholders = false;

  async onload(): Promise<void> {
    this.unloading = false;
    await this.loadSettings();

    this.secrets = createObsidianSecretResolver(this.app);
    this.hydrator = new PlaceholderHydrator(
      this.app,
      this.settings,
      undefined,
      this.secrets,
    );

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
    if (this.hydrator) {
      void this.hydrator.destroy();
    }
  }

  async loadSettings(): Promise<void> {
    const loaded = (await this.loadData()) as Partial<AttachmentsOnDemandSettings> | null;
    this.settings = sanitizeSettings(loaded);
  }

  async saveSettings(): Promise<void> {
    const snapshot = sanitizeSettings(this.settings);
    this.hydrator?.updateSettings(snapshot);
    this.saveQueue = this.saveQueue
      .catch(() => {})
      .then(() => this.saveData(snapshot));
    await this.saveQueue;
  }

  private scheduleStartupTasks(): void {
    this.app.workspace.onLayoutReady(() => {
      if (this.unloading) return;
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
        protectedPaths: this.hydrator.getPendingPaths(),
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
        isProtected: (path) => this.hydrator.isPathPending(path),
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
      }),
    );

    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        this.hydrator.onFileRenamed(oldPath, file.path);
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
      id: "dehydrate-all-folders",
      name: "Dehydrate all folders",
      callback: async () => {
        const enabledRules = this.settings.rules.filter(
          (r) => r.enabled && isRuleConfigured(r, this.secrets),
        );
        if (enabledRules.length === 0) {
          new Notice(
            "Attachments On-Demand: no enabled, fully configured folder mapping rules.",
          );
          return;
        }
        let totalFiles = 0;
        let totalBytes = 0;
        for (const rule of enabledRules) {
          const s = await dehydrateRuleFolder(
            this.app.vault,
            rule,
            this.settings.extensions,
            {
              allRules: this.settings.rules,
              isProtected: (path) => this.hydrator.isPathPending(path),
              secrets: this.secrets,
              log: (m, ...a) => this.hydrator.log(m, ...a),
            },
          );
          totalFiles += s.dehydratedFiles;
          totalBytes += s.reclaimedBytes;
        }
        new Notice(
          `Attachments On-Demand: dehydrated ${totalFiles} file(s), reclaimed ${formatBytes(totalBytes)}.`,
        );
      },
    });
  }
}
