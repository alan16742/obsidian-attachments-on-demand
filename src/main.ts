import { around } from "monkey-around";
import { Notice, Plugin, TFile, type Vault } from "obsidian";
import { PlaceholderHydrator } from "./hydrator";
import { resolveRemoteTarget } from "./placeholder";
import {
  AttachmentsOnDemandSettingTab,
  formatBytes,
  sanitizeSettings,
} from "./settings";
import type {
  AttachmentsOnDemandSettings,
  DehydrateSummary,
  FolderRule,
  SyncRuleSummary,
} from "./types";
import {
  dehydrateFile,
  dehydrateRuleFolder,
  syncPlaceholdersForRule,
} from "./webdav";

export default class AttachmentsOnDemandPlugin extends Plugin {
  settings!: AttachmentsOnDemandSettings;
  hydrator!: PlaceholderHydrator;
  private unpatchVault: (() => void) | null = null;
  private unloading = false;
  private saveQueue: Promise<void> = Promise.resolve();

  async onload(): Promise<void> {
    this.unloading = false;
    await this.loadSettings();

    const pluginTmpDir = `${this.app.vault.configDir}/plugins/${this.manifest.id}/tmp`;
    this.hydrator = new PlaceholderHydrator(
      this.app,
      this.settings,
      pluginTmpDir,
    );

    this.patchVaultResourcePath();
    this.registerVaultEvents();
    this.registerCommands();
    this.addSettingTab(new AttachmentsOnDemandSettingTab(this.app, this));
  }

  onunload(): void {
    this.unloading = true;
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

  async updateRulePlaceholders(rule: FolderRule): Promise<SyncRuleSummary> {
    const label = rule.localFolder || rule.id;
    new Notice(`Attachments On-Demand: updating placeholders for "${label}"...`);
    const summary = await syncPlaceholdersForRule(
      this.app.vault,
      rule,
      this.settings.extensions,
      {
        isCancelled: () => this.unloading,
        log: (m, ...a) => this.hydrator.log(m, ...a),
      },
    );
    const errPart =
      summary.errors.length > 0 ? `, ${summary.errors.length} error(s)` : "";
    new Notice(
      `"${summary.localFolder || label}": created ${summary.created} placeholder(s), skipped ${summary.skippedExisting} existing${errPart}.`,
    );
    if (summary.errors.length > 0) {
      console.warn("[AttachmentsOnDemand] Update errors:", summary.errors);
    }
    return summary;
  }

  async updateAllPlaceholders(): Promise<SyncRuleSummary[]> {
    const enabledRules = this.settings.rules.filter(
      (r) => r.enabled && r.localFolder && r.remoteBaseUrl,
    );
    if (enabledRules.length === 0) {
      new Notice("No enabled folder mapping rules configured.");
      return [];
    }
    const results: SyncRuleSummary[] = [];
    for (const rule of enabledRules) {
      if (this.unloading) break;
      results.push(await this.updateRulePlaceholders(rule));
    }
    return results;
  }

  async dehydrateRule(rule: FolderRule): Promise<DehydrateSummary> {
    const summary = await dehydrateRuleFolder(
      this.app.vault,
      rule,
      this.settings.extensions,
    );
    const label = rule.localFolder || rule.id;
    new Notice(
      `"${label}": dehydrated ${summary.dehydratedFiles} file(s), reclaimed ${formatBytes(summary.reclaimedBytes)}.`,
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
      id: "update-placeholders",
      name: "Update placeholders",
      callback: async () => {
        await this.updateAllPlaceholders();
      },
    });

    this.addCommand({
      id: "dehydrate-active-file",
      name: "Dehydrate active attachment",
      callback: async () => {
        const activeFile = this.app.workspace.getActiveFile();
        if (!activeFile) {
          new Notice("No active file.");
          return;
        }
        if (!resolveRemoteTarget(activeFile.path, this.settings.rules)) {
          new Notice("Active file is not inside any enabled mapping rule folder.");
          return;
        }
        if (activeFile.stat.size === 0) {
          new Notice("Active file is already a 0-byte placeholder.");
          return;
        }
        const reclaimed = await dehydrateFile(this.app.vault, activeFile);
        new Notice(
          `Dehydrated ${activeFile.name}, reclaimed ${formatBytes(reclaimed)}.`,
        );
      },
    });

    this.addCommand({
      id: "dehydrate-all-rule-folders",
      name: "Dehydrate all rule folders",
      callback: async () => {
        const enabledRules = this.settings.rules.filter(
          (r) => r.enabled && r.localFolder,
        );
        if (enabledRules.length === 0) {
          new Notice("No enabled folder mapping rules configured.");
          return;
        }
        let totalFiles = 0;
        let totalBytes = 0;
        for (const rule of enabledRules) {
          const s = await dehydrateRuleFolder(
            this.app.vault,
            rule,
            this.settings.extensions,
          );
          totalFiles += s.dehydratedFiles;
          totalBytes += s.reclaimedBytes;
        }
        new Notice(
          `Dehydrated ${totalFiles} file(s), reclaimed ${formatBytes(totalBytes)}.`,
        );
      },
    });
  }
}
