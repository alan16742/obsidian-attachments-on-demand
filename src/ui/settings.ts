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
import { t, tn } from "../i18n";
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
      .setText(t("settings.syncWarning"));

    containerEl.createEl("h3", { text: t("settings.section.rules") });

    this.plugin.settings.rules.forEach((rule, index) => {
      this.renderRuleCard(containerEl, rule, index);
    });

    new Setting(containerEl)
      .setClass("aod-global-actions")
      .addButton((btn) =>
        btn
          .setButtonText(t("settings.addRule"))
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
        btn.setButtonText(t("settings.refreshAllPlaceholders")).onClick(async () => {
          btn.setDisabled(true);
          try {
            await this.plugin.actions.refreshAllPlaceholders();
          } finally {
            btn.setDisabled(false);
          }
        }),
      );

    containerEl.createEl("h3", { text: t("settings.section.storage") });

    const usage = getCacheUsage(
      this.app.vault,
      this.plugin.settings.rules,
      this.plugin.settings.extensions,
      (p) => this.plugin.uploader.isPathPending(p),
      this.plugin.hydrator.getManagedEntries(),
    );

    this.addNumericSetting(
      containerEl,
      t("settings.maxCache.name"),
      ({ max }) =>
        t("settings.maxCache.desc", {
          max,
          bytes: formatBytes(usage.totalBytes),
          count: usage.hydratedFiles,
        }),
      "maxLocalCacheMB",
      { emptyValue: 0 },
    ).addButton((btn) =>
      btn.setButtonText(t("settings.maxCache.trimNow")).onClick(async () => {
        if (this.plugin.settings.maxLocalCacheMB <= 0) {
          new Notice(t("settings.maxCache.unlimitedNotice"));
          return;
        }
        btn.setDisabled(true);
        try {
          const res = await this.plugin.hydrator.enforceCacheLimit();
          new Notice(
            res.dehydratedFiles > 0
              ? t("settings.maxCache.trimmedNotice", {
                  count: res.dehydratedFiles,
                  bytes: formatBytes(res.reclaimedBytes),
                })
              : t("settings.maxCache.withinLimitNotice"),
          );
          this.display();
        } finally {
          btn.setDisabled(false);
        }
      }),
    );

    this.addNumericSetting(
      containerEl,
      t("settings.autoUpdateDelay.name"),
      ({ max }) => t("settings.autoUpdateDelay.desc", { max }),
      "autoUpdateDelaySeconds",
      { emptyValue: 0 },
    );

    new Setting(containerEl)
      .setName(t("settings.extensions.name"))
      .setDesc(t("settings.extensions.desc"))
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

    this.addNumericSetting(containerEl, t("settings.chunkSize.name"), (b) => t("settings.chunkSize.desc", b), "chunkSizeMB");
    this.addNumericSetting(containerEl, t("settings.chunkConcurrency.name"), (b) => t("settings.chunkConcurrency.desc", b), "chunkConcurrency");
    this.addNumericSetting(containerEl, t("settings.maxConcurrentFiles.name"), (b) => t("settings.maxConcurrentFiles.desc", b), "maxConcurrentFiles");

    this.addToggleSetting(
      containerEl,
      t("settings.allowUpload.name"),
      t("settings.allowUpload.desc"),
      "allowUpload",
      () => this.display(),
    );

    if (this.plugin.settings.allowUpload) {
      this.addNumericSetting(containerEl, t("settings.maxUploadSize.name"), (b) => t("settings.maxUploadSize.desc", b), "maxUploadSizeMB");
    }

    this.addNumericSetting(containerEl, t("settings.maxNonRangeFallback.name"), (b) => t("settings.maxNonRangeFallback.desc", b), "maxNonRangeFallbackMB");
    this.addNumericSetting(containerEl, t("settings.failureCooldown.name"), (b) => t("settings.failureCooldown.desc", b), "failureCooldownSeconds");

    containerEl.createEl("h3", { text: t("settings.section.diagnostics") });

    this.addToggleSetting(
      containerEl,
      t("settings.showErrorNotices.name"),
      t("settings.showErrorNotices.desc"),
      "showErrorNotices",
    );

    this.addToggleSetting(
      containerEl,
      t("settings.debugLogging.name"),
      t("settings.debugLogging.desc"),
      "debugLogging",
    );

    new Setting(containerEl)
      .setName(t("settings.retryFailed.name"))
      .setDesc(t("settings.retryFailed.desc"))
      .addButton((btn) =>
        btn.setButtonText(t("settings.retryFailed.button")).onClick(() => {
          const count = this.plugin.hydrator.retryFailed();
          new Notice(
            count > 0
              ? tn("settings.retryFailed.clearedNotice", count)
              : t("settings.retryFailed.noneNotice"),
          );
        }),
      );
  }

  private addNumericSetting(
    containerEl: HTMLElement,
    name: string,
    desc: string | ((bounds: { min: number; max: number }) => string),
    key: NumericSettingKey,
    options: { emptyValue?: number } = {},
  ): Setting {
    const resolvedDesc =
      typeof desc === "function" ? desc(NUMERIC_SETTINGS[key]) : desc;
    return new Setting(containerEl)
      .setName(name)
      .setDesc(resolvedDesc)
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
        parts.push(tn("settings.rule.editPendingWarning", pending));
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
      text: `${providerTag} ${rule.localFolder || t("settings.rule.defaultTitle", { index: index + 1 })}`,
    });
    new ExtraButtonComponent(header)
      .setIcon("trash-2")
      .setTooltip(t("settings.rule.remove"))
      .onClick(async () => {
        const pending = this.plugin.uploader.countPendingForRule(ruleId);
        if (pending > 0) {
          const confirmed = await confirmDialog(this.app, {
            title: t("settings.rule.remove"),
            message: t("settings.rule.removeConfirm", {
              name: rule.localFolder || ruleId,
            }),
            notice: {
              text: tn("settings.rule.removePendingNotice", pending),
              danger: true,
            },
            confirmText: t("settings.rule.remove"),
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

    this.addRuleToggleField(
      card,
      rule,
      "enabled",
      t("settings.rule.enabled"),
      undefined,
      true,
    );

    const warningEl = card.createDiv({ cls: "aod-warning-box" });
    this.ruleWarningEls.set(ruleId, warningEl);
    this.syncRuleWarning(rule);

    this.addRuleTextField(card, rule, "localFolder", {
      name: t("settings.rule.localFolder.name"),
      desc: t("settings.rule.localFolder.desc"),
      placeholder: "_ignore/assets",
      transform: normalizeFolder,
      mappingField: true,
      onInput: (normalized) => {
        titleEl.setText(
          `${providerTag} ${normalized || t("settings.rule.defaultTitle", { index: index + 1 })}`,
        );
      },
    });

    new Setting(card)
      .setName(t("settings.rule.provider.name"))
      .addDropdown((dropdown) =>
        dropdown
          .addOption("webdav", "WebDAV")
          .addOption("s3", t("settings.rule.provider.s3"))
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
            .setPlaceholder(t("settings.rule.customHeaders.namePlaceholder"))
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
            .setPlaceholder(t("settings.rule.customHeaders.valuePlaceholder"))
            .setValue(row.value)
            .onChange(async (val) => {
              row.value = val;
              await syncHeaderRows();
            });
        })
        .addExtraButton((btn) =>
          btn
            .setIcon("trash-2")
            .setTooltip(t("settings.rule.customHeaders.removeTooltip"))
            .onClick(async () => {
              const idx = headerRows.indexOf(row);
              if (idx >= 0) headerRows.splice(idx, 1);
              rowSetting.settingEl.remove();
              await syncHeaderRows();
            }),
        );
    };

    new Setting(card)
      .setName(t("settings.rule.customHeaders.name"))
      .setDesc(t("settings.rule.customHeaders.desc"))
      .addButton((btn) =>
        btn.setButtonText(t("settings.rule.customHeaders.add")).onClick(() => {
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
      btn.setButtonText(t("settings.rule.testConnection")).onClick(async () => {
        const live = this.getLiveRule(ruleId);
        if (!live) return;
        btn.setDisabled(true);
        footer.setDesc(t("settings.rule.testingConnection"));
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
      name: t("settings.webdav.remoteBaseUrl.name"),
      desc: t("settings.webdav.remoteBaseUrl.desc"),
      placeholder: "https://example.com/dav/assets",
      transform: (v) => v.trim().replace(/\/+$/, ""),
      fullWidth: true,
      mappingField: true,
    });

    this.addRuleToggleField(
      card,
      rule,
      "useBasicAuth",
      t("settings.webdav.useBasicAuth.name"),
      t("settings.webdav.useBasicAuth.desc"),
      true,
    );

    if (rule.useBasicAuth) {
      this.addRuleTextField(card, rule, "username", {
        name: t("settings.webdav.username.name"),
        placeholder: "username",
        transform: (v) => v,
      });
      this.addRuleSecretField(
        card,
        rule,
        "passwordSecretId",
        t("settings.webdav.password.name"),
        t("settings.webdav.password.desc"),
      );
    }
  }

  private renderS3Fields(card: HTMLElement, rule: S3Rule): void {
    this.addRuleTextField(card, rule, "endpoint", {
      name: t("settings.s3.endpoint.name"),
      placeholder: "https://s3.us-east-1.amazonaws.com",
      transform: (v) => v.trim().replace(/\/+$/, ""),
      fullWidth: true,
      mappingField: true,
    });
    this.addRuleTextField(card, rule, "region", {
      name: t("settings.s3.region.name"),
      desc: t("settings.s3.region.desc"),
      placeholder: "us-east-1",
    });
    this.addRuleTextField(card, rule, "bucket", {
      name: t("settings.s3.bucket.name"),
      placeholder: "my-attachments",
      transform: normalizeS3Bucket,
      mappingField: true,
    });
    this.addRuleTextField(card, rule, "prefix", {
      name: t("settings.s3.prefix.name"),
      desc: t("settings.s3.prefix.desc"),
      placeholder: "vault/assets",
      transform: normalizeS3Prefix,
      mappingField: true,
    });
    this.addRuleTextField(card, rule, "accessKeyId", {
      name: t("settings.s3.accessKeyId.name"),
      desc: t("settings.s3.accessKeyId.desc"),
      placeholder: "AKIA...",
    });
    this.addRuleSecretField(
      card,
      rule,
      "secretAccessKeySecretId",
      t("settings.s3.secretAccessKey.name"),
      t("settings.s3.secretAccessKey.desc"),
    );
    this.addRuleSecretField(
      card,
      rule,
      "sessionTokenSecretId",
      t("settings.s3.sessionToken.name"),
      t("settings.s3.sessionToken.desc"),
    );
    this.addRuleToggleField(
      card,
      rule,
      "pathStyle",
      t("settings.s3.pathStyle.name"),
      t("settings.s3.pathStyle.desc"),
    );
  }
}
