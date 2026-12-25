import {
  App,
  ExtraButtonComponent,
  Notice,
  PluginSettingTab,
  SecretComponent,
  Setting,
  type TextComponent,
} from "obsidian";
import { getCacheUsage } from "../download";
import { confirmDialog } from "./confirm-modal";
import type AttachmentsOnDemandPlugin from "../main";
import {
  formatBytes,
  normalizeExtension,
  normalizeFolder,
  normalizeS3Bucket,
  normalizeS3Prefix,
} from "../core/rules";
import {
  createDefaultRule,
  DEFAULT_EXTENSIONS,
  DEFAULT_SETTINGS,
  generateRuleId,
  getRuleConfigWarning,
  NUMERIC_SETTINGS,
  sanitizeSettings,
  type BooleanSettingKey,
  type NumericSettingKey,
} from "../core/settings";
import type {
  FolderRule,
  RemoteProviderId,
  S3Rule,
  WebDavRule,
} from "../core/types";

export { DEFAULT_EXTENSIONS, DEFAULT_SETTINGS, sanitizeSettings };

export class AttachmentsOnDemandSettingTab extends PluginSettingTab {
  private readonly plugin: AttachmentsOnDemandPlugin;
  private readonly ruleWarningEls = new Map<string, HTMLElement>();
  private readonly editedMappingRuleIds = new Set<string>();

  constructor(app: App, plugin: AttachmentsOnDemandPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    this.ruleWarningEls.clear();

    containerEl
      .createDiv({ cls: "aod-warning-box" })
      .setText(
        "Important: Exclude all configured rule folders from your sync tools so downloaded or newly created attachments are not synced twice.",
      );

    containerEl.createEl("h3", { text: "Folder Mapping Rules" });

    this.plugin.settings.rules.forEach((rule, index) => {
      this.renderRuleCard(containerEl, rule, index);
    });

    new Setting(containerEl)
      .setClass("aod-global-actions")
      .addButton((btn) =>
        btn
          .setButtonText("Add rule")
          .setCta()
          .onClick(async () => {
            const usedIds = new Set(
              this.plugin.settings.rules.map((r) => r.id),
            );
            this.plugin.settings.rules.push(
              createDefaultRule("webdav", generateRuleId(usedIds)),
            );
            await this.plugin.saveSettings();
            this.display();
          }),
      )
      .addButton((btn) =>
        btn.setButtonText("Refresh all placeholders").onClick(async () => {
          btn.setDisabled(true);
          try {
            await this.plugin.actions.refreshAllPlaceholders();
          } finally {
            btn.setDisabled(false);
          }
        }),
      );

    containerEl.createEl("h3", { text: "Storage & Transfers" });

    const usage = getCacheUsage(
      this.app.vault,
      this.plugin.settings.rules,
      this.plugin.settings.extensions,
      (p) => this.plugin.uploader.isPathPending(p),
      this.plugin.hydrator.getManagedEntries(),
    );

    this.addNumericSetting(
      containerEl,
      "Max local cache size (MiB)",
      `Soft cap across managed cache files in enabled rule folders (0 = unlimited). Excess LRU files are dehydrated back to 0-byte placeholders; unmanaged files, pending transfers, and files hydrated or uploaded within the last 10s are skipped. Currently using ${formatBytes(usage.totalBytes)} across ${usage.hydratedFiles} file(s).`,
      "maxLocalCacheMB",
      { emptyValue: 0 },
    ).addButton((btn) =>
      btn.setButtonText("Trim now").onClick(async () => {
        if (this.plugin.settings.maxLocalCacheMB <= 0) {
          new Notice("Max local cache size is 0 (unlimited).");
          return;
        }
        btn.setDisabled(true);
        try {
          const res = await this.plugin.hydrator.enforceCacheLimit();
          new Notice(
            res.dehydratedFiles > 0
              ? `Trimmed ${res.dehydratedFiles} file(s), reclaimed ${formatBytes(res.reclaimedBytes)}.`
              : "Local cache is already within the configured limit.",
          );
          this.display();
        } finally {
          btn.setDisabled(false);
        }
      }),
    );

    this.addNumericSetting(
      containerEl,
      "Startup auto-refresh delay (seconds)",
      "Run a quiet placeholder refresh once after Obsidian loads (0 = disabled; takes effect on next startup). Creates missing 0-byte placeholders, deletes stale 0-byte placeholders, and detects conflicts; non-empty local files are never deleted.",
      "autoUpdateDelaySeconds",
      { emptyValue: 0 },
    );

    new Setting(containerEl)
      .setName("Allowed extensions")
      .setDesc(
        "File extensions (without dots, separated by commas or whitespace) eligible for placeholder sync, hydration, uploads, dehydration, and remote delete.",
      )
      .addTextArea((text) => {
        text
          .setPlaceholder(DEFAULT_EXTENSIONS.join(", "))
          .setValue(this.plugin.settings.extensions.join(", "))
          .onChange(async (value) => {
            this.plugin.settings.extensions = Array.from(
              new Set(
                value
                  .split(/[,\s]+/)
                  .map(normalizeExtension)
                  .filter(Boolean),
              ),
            );
            await this.plugin.saveSettings();
          });
        text.inputEl.rows = 3;
        text.inputEl.style.width = "100%";
      });

    this.addNumericSetting(
      containerEl,
      "Range chunk size (MiB)",
      `Size of each HTTP Range chunk for large files (${NUMERIC_SETTINGS.chunkSizeMB.min}–${NUMERIC_SETTINGS.chunkSizeMB.max} MiB).`,
      "chunkSizeMB",
    );

    this.addNumericSetting(
      containerEl,
      "Chunk concurrency per file",
      `Concurrent HTTP Range requests when streaming a large file (${NUMERIC_SETTINGS.chunkConcurrency.min}–${NUMERIC_SETTINGS.chunkConcurrency.max}).`,
      "chunkConcurrency",
    );

    this.addNumericSetting(
      containerEl,
      "Max concurrent files",
      `Global maximum number of files hydrating or uploading simultaneously (${NUMERIC_SETTINGS.maxConcurrentFiles.min}–${NUMERIC_SETTINGS.maxConcurrentFiles.max}).`,
      "maxConcurrentFiles",
    );

    this.addToggleSetting(
      containerEl,
      "Allow uploads",
      "Upload newly created, moved, renamed, or edited non-empty attachments observed while Obsidian is running (offline changes require the manual upload command). Existing remote files are fast-forward updated only when their remote version matches the local baseline; conflicts never auto-overwrite. Disabling pauses queued uploads without canceling uploads already in progress.",
      "allowUpload",
      () => this.display(),
    );

    if (this.plugin.settings.allowUpload) {
      this.addNumericSetting(
        containerEl,
        "Max upload file size (MiB)",
        `Maximum size of a single local file allowed for upload (${NUMERIC_SETTINGS.maxUploadSizeMB.min}–${NUMERIC_SETTINGS.maxUploadSizeMB.max} MiB). Files above this limit remain local and protected.`,
        "maxUploadSizeMB",
      );
    }

    this.addNumericSetting(
      containerEl,
      "Non-Range fallback limit (MiB)",
      `Maximum file size accepted if a server ignores Range and returns HTTP 200 with the full body (${NUMERIC_SETTINGS.maxNonRangeFallbackMB.min}–${NUMERIC_SETTINGS.maxNonRangeFallbackMB.max} MiB).`,
      "maxNonRangeFallbackMB",
    );

    this.addNumericSetting(
      containerEl,
      "Failure retry cooldown (seconds)",
      `Minimum wait before a failed placeholder can be retried on next view (${NUMERIC_SETTINGS.failureCooldownSeconds.min}–${NUMERIC_SETTINGS.failureCooldownSeconds.max} s).`,
      "failureCooldownSeconds",
    );

    containerEl.createEl("h3", { text: "Diagnostics" });

    this.addToggleSetting(
      containerEl,
      "Show error notices",
      "Display a notice when hydration, upload, or a quiet placeholder refresh fails.",
      "showErrorNotices",
    );

    this.addToggleSetting(
      containerEl,
      "Debug logging",
      "Log hydration, upload, and remote scan details to the developer console.",
      "debugLogging",
    );

    new Setting(containerEl)
      .setName("Retry failed hydrations")
      .setDesc("Clear failure cooldowns so failed placeholders retry immediately.")
      .addButton((btn) =>
        btn.setButtonText("Clear failure cooldowns").onClick(() => {
          const count = this.plugin.hydrator.retryFailed();
          new Notice(
            count > 0
              ? `Cleared ${count} failed hydration ${count === 1 ? "cooldown" : "cooldowns"}.`
              : "No failed hydrations to clear.",
          );
        }),
      );
  }

  private addNumericSetting(
    containerEl: HTMLElement,
    name: string,
    desc: string,
    key: NumericSettingKey,
    options: { emptyValue?: number } = {},
  ): Setting {
    return new Setting(containerEl)
      .setName(name)
      .setDesc(desc)
      .addText((text) => this.bindNumericInput(text, key, options));
  }

  private addToggleSetting(
    containerEl: HTMLElement,
    name: string,
    desc: string,
    key: BooleanSettingKey,
    onAfterSave?: () => void,
  ): Setting {
    return new Setting(containerEl)
      .setName(name)
      .setDesc(desc)
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings[key]).onChange(async (value) => {
          this.plugin.settings[key] = value;
          await this.plugin.saveSettings();
          onAfterSave?.();
        }),
      );
  }

  private bindNumericInput(
    text: TextComponent,
    key: NumericSettingKey,
    options: { emptyValue?: number } = {},
  ): TextComponent {
    const { default: def, min, max } = NUMERIC_SETTINGS[key];
    text
      .setPlaceholder(String(def))
      .setValue(String(this.plugin.settings[key]))
      .onChange(async (value) => {
        const trimmed = value.trim();
        if (trimmed === "" && options.emptyValue !== undefined) {
          this.plugin.settings[key] = options.emptyValue;
          await this.plugin.saveSettings();
          return;
        }
        const parsed = Number(trimmed);
        if (Number.isFinite(parsed) && parsed >= min && parsed <= max) {
          this.plugin.settings[key] = Math.round(parsed);
          await this.plugin.saveSettings();
        }
      });
    text.inputEl.addEventListener("blur", () => {
      text.setValue(String(this.plugin.settings[key]));
    });
    return text;
  }

  private getLiveRule(ruleId: string): FolderRule | undefined {
    return this.plugin.settings.rules.find((r) => r.id === ruleId);
  }

  private syncRuleWarning(rule: FolderRule): void {
    const el = this.ruleWarningEls.get(rule.id);
    if (!el) return;
    const parts: string[] = [];
    const warning = getRuleConfigWarning(rule, this.plugin.secrets);
    if (warning) parts.push(warning);
    if (this.editedMappingRuleIds.has(rule.id)) {
      const pending = this.plugin.uploader.countPendingForRule(rule.id);
      if (pending > 0) {
        parts.push(
          `${pending} pending ${pending === 1 ? "upload is" : "uploads are"} queued for this rule. Changing the folder or remote target may block or misroute queued uploads.`,
        );
      }
    }
    const text = parts.join(" ");
    el.setText(text);
    el.style.display = text ? "" : "none";
  }

  private async updateRule(
    ruleId: string,
    mutate: (rule: FolderRule) => void,
  ): Promise<void> {
    const target = this.getLiveRule(ruleId);
    if (!target) return;
    mutate(target);
    this.syncRuleWarning(target);
    await this.plugin.saveSettings();
  }

  private updateTypedRule<P extends RemoteProviderId>(
    ruleId: string,
    provider: P,
    mutate: (rule: Extract<FolderRule, { provider: P }>) => void,
  ): Promise<void> {
    return this.updateRule(ruleId, (r) => {
      if (r.provider === provider) {
        mutate(r as Extract<FolderRule, { provider: P }>);
      }
    });
  }

  private addRuleTextField<
    R extends FolderRule,
    K extends { [P in keyof R]: R[P] extends string | undefined ? P : never }[keyof R],
  >(
    card: HTMLElement,
    rule: R,
    key: K,
    opts: {
      name: string;
      desc?: string;
      placeholder: string;
      transform?: (val: string) => string;
      fullWidth?: boolean;
      mappingField?: boolean;
      onInput?: (val: string) => void;
    },
  ): void {
    const setting = new Setting(card).setName(opts.name);
    if (opts.desc) setting.setDesc(opts.desc);
    setting.addText((text) => {
      text
        .setPlaceholder(opts.placeholder)
        .setValue((rule[key] as string | undefined) ?? "")
        .onChange(async (val) => {
          const next = opts.transform ? opts.transform(val) : val.trim();
          opts.onInput?.(next);
          if (opts.mappingField) {
            this.editedMappingRuleIds.add(rule.id);
          }
          await this.updateTypedRule(rule.id, rule.provider, (r) => {
            (r as unknown as R)[key] = next as R[K];
          });
        });
      if (opts.fullWidth) text.inputEl.style.width = "100%";
    });
  }

  private addRuleSecretField<
    R extends FolderRule,
    K extends { [P in keyof R]: R[P] extends string | undefined ? P : never }[keyof R],
  >(
    card: HTMLElement,
    rule: R,
    key: K,
    name: string,
    desc: string,
  ): void {
    new Setting(card)
      .setName(name)
      .setDesc(desc)
      .addComponent((el) =>
        new SecretComponent(this.app, el)
          .setValue((rule[key] as string | undefined) ?? "")
          .onChange((val) =>
            this.updateTypedRule(rule.id, rule.provider, (r) => {
              (r as unknown as R)[key] = (val ?? "").trim() as R[K];
            }),
          ),
      );
  }

  private addRuleToggleField<
    R extends FolderRule,
    K extends { [P in keyof R]: R[P] extends boolean ? P : never }[keyof R],
  >(
    card: HTMLElement,
    rule: R,
    key: K,
    name: string,
    desc?: string,
    redisplay = false,
  ): void {
    const setting = new Setting(card).setName(name);
    if (desc) setting.setDesc(desc);
    setting.addToggle((toggle) =>
      toggle.setValue(rule[key] as boolean).onChange(async (val) => {
        await this.updateTypedRule(rule.id, rule.provider, (r) => {
          (r as unknown as R)[key] = val as R[K];
        });
        if (redisplay) this.display();
      }),
    );
  }

  private renderRuleCard(
    containerEl: HTMLElement,
    rule: FolderRule,
    index: number,
  ): void {
    const ruleId = rule.id;
    const card = containerEl.createDiv({ cls: "aod-rule-card" });
    const header = card.createDiv({ cls: "aod-rule-header" });
    const providerTag = rule.provider === "s3" ? "[S3]" : "[WebDAV]";
    const titleEl = header.createSpan({
      text: `${providerTag} ${rule.localFolder || `Rule #${index + 1}`}`,
    });
    new ExtraButtonComponent(header)
      .setIcon("trash-2")
      .setTooltip("Remove rule")
      .onClick(async () => {
        const pending = this.plugin.uploader.countPendingForRule(ruleId);
        if (pending > 0) {
          const confirmed = await confirmDialog(this.app, {
            title: "Remove rule",
            message: `Remove rule "${rule.localFolder || ruleId}"?`,
            notice: {
              text: `${pending} pending ${pending === 1 ? "upload is" : "uploads are"} still queued for this rule. Removing the rule will leave them paused or reassigned.`,
              danger: true,
            },
            confirmText: "Remove rule",
            confirmClass: "mod-warning",
          });
          if (!confirmed) return;
        }
        this.editedMappingRuleIds.delete(ruleId);
        this.plugin.settings.rules = this.plugin.settings.rules.filter(
          (r) => r.id !== ruleId,
        );
        await this.plugin.saveSettings();
        this.display();
      });

    this.addRuleToggleField(card, rule, "enabled", "Enabled", undefined, true);

    const warningEl = card.createDiv({ cls: "aod-warning-box" });
    this.ruleWarningEls.set(ruleId, warningEl);
    this.syncRuleWarning(rule);

    this.addRuleTextField(card, rule, "localFolder", {
      name: "Local folder",
      desc: "Vault-relative folder where 0-byte placeholders live.",
      placeholder: "_ignore/assets",
      transform: normalizeFolder,
      mappingField: true,
      onInput: (normalized) => {
        titleEl.setText(`${providerTag} ${normalized || `Rule #${index + 1}`}`);
      },
    });

    new Setting(card)
      .setName("Storage provider")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("webdav", "WebDAV")
          .addOption("s3", "S3-compatible")
          .setValue(rule.provider)
          .onChange(async (val) => {
            const nextProvider: RemoteProviderId =
              val === "s3" ? "s3" : "webdav";
            const idx = this.plugin.settings.rules.findIndex(
              (r) => r.id === ruleId,
            );
            if (idx >= 0) {
              const curr = this.plugin.settings.rules[idx];
              if (curr.provider !== nextProvider) {
                this.plugin.settings.rules[idx] = createDefaultRule(
                  nextProvider,
                  curr.id,
                  curr,
                );
                await this.plugin.saveSettings();
                this.display();
              }
            }
          }),
      );

    if (rule.provider === "s3") {
      this.renderS3Fields(card, rule);
    } else {
      this.renderWebDavFields(card, rule);
    }

    const headerRows = Object.entries(rule.customHeaders).map(
      ([name, value]) => ({ name, value }),
    );

    const syncHeaderRows = async (): Promise<void> => {
      const next: Record<string, string> = {};
      for (const row of headerRows) {
        const key = row.name.trim();
        if (key) next[key] = row.value;
      }
      await this.updateRule(ruleId, (r) => {
        r.customHeaders = next;
      });
    };

    let headersListEl: HTMLElement;

    const renderHeaderRow = (
      row: { name: string; value: string },
      focusName = false,
    ): void => {
      const rowSetting = new Setting(headersListEl).setClass("aod-header-row");
      rowSetting
        .addText((text) => {
          text.inputEl.addClass("aod-header-name");
          text
            .setPlaceholder("Header name")
            .setValue(row.name)
            .onChange(async (val) => {
              row.name = val;
              await syncHeaderRows();
            });
          if (focusName) text.inputEl.focus();
        })
        .addText((text) => {
          text.inputEl.type = "password";
          text.inputEl.addClass("aod-header-value");
          text
            .setPlaceholder("Header value")
            .setValue(row.value)
            .onChange(async (val) => {
              row.value = val;
              await syncHeaderRows();
            });
        })
        .addExtraButton((btn) =>
          btn
            .setIcon("trash-2")
            .setTooltip("Remove header")
            .onClick(async () => {
              const idx = headerRows.indexOf(row);
              if (idx >= 0) headerRows.splice(idx, 1);
              rowSetting.settingEl.remove();
              await syncHeaderRows();
            }),
        );
    };

    new Setting(card)
      .setName("Custom headers")
      .setDesc(
        "Optional extra HTTP headers sent with every request. Values are stored in data.json in plain text.",
      )
      .addButton((btn) =>
        btn.setButtonText("Add header").onClick(() => {
          const row = { name: "", value: "" };
          headerRows.push(row);
          renderHeaderRow(row, true);
        }),
      );

    headersListEl = card.createDiv({ cls: "aod-headers-list" });
    for (const row of headerRows) {
      renderHeaderRow(row, false);
    }

    const footer = new Setting(card).setClass("aod-rule-footer");
    footer.addButton((btn) =>
      btn.setButtonText("Test connection").onClick(async () => {
        const live = this.getLiveRule(ruleId);
        if (!live) return;
        btn.setDisabled(true);
        footer.setDesc("Testing connection...");
        try {
          const res = await this.plugin.actions.testRuleConnection(live);
          footer.setDesc(`${res.ok ? "✓" : "✗"} ${res.message}`);
        } finally {
          btn.setDisabled(false);
        }
      }),
    );
  }

  private renderWebDavFields(card: HTMLElement, rule: WebDavRule): void {
    this.addRuleTextField(card, rule, "remoteBaseUrl", {
      name: "Remote base URL",
      desc: "WebDAV base URL mapped to the local folder.",
      placeholder: "https://example.com/dav/assets",
      transform: (v) => v.trim().replace(/\/+$/, ""),
      fullWidth: true,
      mappingField: true,
    });

    this.addRuleToggleField(
      card,
      rule,
      "useBasicAuth",
      "Basic Auth",
      "Send HTTP Basic Auth credentials (can be combined with custom headers).",
      true,
    );

    if (rule.useBasicAuth) {
      this.addRuleTextField(card, rule, "username", {
        name: "Username",
        placeholder: "username",
        transform: (v) => v,
      });
      this.addRuleSecretField(
        card,
        rule,
        "passwordSecretId",
        "Password",
        "Stored in Obsidian SecretStorage (never saved to data.json).",
      );
    }
  }

  private renderS3Fields(card: HTMLElement, rule: S3Rule): void {
    this.addRuleTextField(card, rule, "endpoint", {
      name: "Endpoint URL",
      placeholder: "https://s3.us-east-1.amazonaws.com",
      transform: (v) => v.trim().replace(/\/+$/, ""),
      fullWidth: true,
      mappingField: true,
    });
    this.addRuleTextField(card, rule, "region", {
      name: "Region",
      desc: "Region required by the provider (for example, us-east-1 or auto).",
      placeholder: "us-east-1",
    });
    this.addRuleTextField(card, rule, "bucket", {
      name: "Bucket",
      placeholder: "my-attachments",
      transform: normalizeS3Bucket,
      mappingField: true,
    });
    this.addRuleTextField(card, rule, "prefix", {
      name: "Prefix (optional)",
      desc: "Optional key prefix inside the bucket mapped to the local folder (leave empty for bucket root).",
      placeholder: "vault/assets",
      transform: normalizeS3Prefix,
      mappingField: true,
    });
    this.addRuleTextField(card, rule, "accessKeyId", {
      name: "Access Key ID",
      desc: "Credentials with list and read permissions; add write and delete permissions if Allow uploads is enabled.",
      placeholder: "AKIA...",
    });
    this.addRuleSecretField(
      card,
      rule,
      "secretAccessKeySecretId",
      "Secret Access Key",
      "Stored in Obsidian SecretStorage (never saved to data.json).",
    );
    this.addRuleSecretField(
      card,
      rule,
      "sessionTokenSecretId",
      "Session Token (optional)",
      "Optional temporary STS session token stored in Obsidian SecretStorage.",
    );
    this.addRuleToggleField(
      card,
      rule,
      "pathStyle",
      "Path-style addressing",
      "Use endpoint/bucket/key instead of bucket.endpoint/key.",
    );
  }
}
