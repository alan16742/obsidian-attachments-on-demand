import {
  App,
  ExtraButtonComponent,
  Notice,
  PluginSettingTab,
  SecretComponent,
  Setting,
  type SettingDefinitionItem,
  type SettingGroupItem,
  type TextComponent,
} from "obsidian";
import { getCacheUsage } from "../download";
import { confirmDialog } from "./confirm-modal";
import { t, tn } from "../i18n";
import type AttachmentsOnDemandPlugin from "../main";
import {
  getProviderDescriptor,
  isRuleSecretMissing,
  isSupportedProviderId,
  PROVIDER_DESCRIPTORS,
} from "../providers/descriptors";
import {
  formatBytes,
  normalizeExtension,
  normalizeFolder,
} from "../core/rules";
import {
  createDefaultRule,
  DEFAULT_EXTENSIONS,
  DEFAULT_SETTINGS,
  generateRuleId,
  getRuleConfigWarning,
  GLOBAL_SETTING_SPECS,
  NUMERIC_SETTINGS,
  sanitizeSettings,
  type BooleanSettingKey,
  type NumericSettingKey,
} from "../core/settings";
import type { FolderRule, RemoteProviderId } from "../core/types";

export { DEFAULT_EXTENSIONS, DEFAULT_SETTINGS, sanitizeSettings };

export class AttachmentsOnDemandSettingTab extends PluginSettingTab {
  private readonly plugin: AttachmentsOnDemandPlugin;
  private readonly ruleWarningEls = new Map<string, HTMLElement>();
  private readonly ruleFieldCheckers = new Map<
    string,
    Array<(rule: FolderRule) => void>
  >();
  private readonly editedMappingRuleIds = new Set<string>();

  constructor(app: App, plugin: AttachmentsOnDemandPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    const ruleItems = this.plugin.settings.rules.map((rule, index) => {
      const ruleId = rule.id;
      const descriptor = getProviderDescriptor(rule);
      return {
        id: `rule-${ruleId}`,
        name: `${descriptor.tag} ${rule.localFolder || t("settings.rule.defaultTitle", { index: index + 1 })}`,
        render: (setting: Setting) => {
          setting.settingEl.empty();
          setting.settingEl.addClass("aod-setting-def-host");
          const live = this.getLiveRule(ruleId) ?? rule;
          this.renderRuleCard(setting.settingEl, live, index);
          return () => {
            this.ruleWarningEls.delete(ruleId);
            this.ruleFieldCheckers.delete(ruleId);
          };
        },
      };
    });

    const storageItems: SettingGroupItem[] = [
      {
        id: "maxLocalCacheMB",
        name: t("settings.maxCache.name"),
        desc: t("settings.maxCache.desc", {
          max: NUMERIC_SETTINGS.maxLocalCacheMB.max,
          bytes: "0 B",
          count: 0,
        }),
        render: (setting: Setting) => {
          this.configureMaxCacheRow(setting);
        },
      },
    ];

    for (const spec of GLOBAL_SETTING_SPECS) {
      if (spec.section !== "storage") continue;
      storageItems.push({
        id: spec.key,
        name: spec.name(),
        desc:
          spec.kind === "numeric"
            ? spec.desc(NUMERIC_SETTINGS[spec.key as NumericSettingKey])
            : spec.desc(),
        visible: spec.when ? () => Boolean(spec.when?.(this.plugin.settings)) : true,
        render: (setting: Setting) => {
          this.configureGlobalSpecRow(setting, spec);
        },
      });
      if (spec.key === "autoUpdateDelaySeconds") {
        storageItems.push({
          id: "extensions",
          name: t("settings.extensions.name"),
          desc: t("settings.extensions.desc"),
          render: (setting: Setting) => {
            this.configureExtensionsRow(setting);
          },
        });
      }
    }

    const diagnosticsItems: SettingGroupItem[] = GLOBAL_SETTING_SPECS.filter(
      (spec) => spec.section === "diagnostics",
    ).map((spec) => ({
      id: spec.key,
      name: spec.name(),
      desc:
        spec.kind === "numeric"
          ? spec.desc(NUMERIC_SETTINGS[spec.key as NumericSettingKey])
          : spec.desc(),
      visible: spec.when ? () => Boolean(spec.when?.(this.plugin.settings)) : true,
      render: (setting: Setting) => {
        this.configureGlobalSpecRow(setting, spec);
      },
    }));

    diagnosticsItems.push({
      id: "retryFailed",
      name: t("settings.retryFailed.name"),
      desc: t("settings.retryFailed.desc"),
      render: (setting: Setting) => {
        this.configureRetryFailedRow(setting);
      },
    });

    return [
      {
        id: "syncWarning",
        name: t("settings.syncWarning"),
        searchable: false,
        render: (setting: Setting) => {
          setting.settingEl.empty();
          setting.settingEl.addClass("aod-setting-def-host");
          setting.settingEl
            .createDiv({ cls: "aod-warning-box" })
            .setText(t("settings.syncWarning"));
        },
      },
      {
        type: "group",
        id: "rules",
        heading: t("settings.section.rules"),
        items: [
          ...ruleItems,
          {
            id: "globalActions",
            name: t("settings.addRule"),
            searchable: false,
            render: (setting: Setting) => {
              this.configureGlobalActionsRow(setting);
            },
          },
        ],
      },
      {
        type: "group",
        id: "storage",
        heading: t("settings.section.storage"),
        items: storageItems,
      },
      {
        type: "group",
        id: "diagnostics",
        heading: t("settings.section.diagnostics"),
        items: diagnosticsItems,
      },
    ];
  }

  private configureGlobalActionsRow(setting: Setting): Setting {
    return setting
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
            this.update();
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
  }

  private configureMaxCacheRow(setting: Setting): Setting {
    const usage = getCacheUsage(
      this.app.vault,
      this.plugin.settings.rules,
      this.plugin.settings.extensions,
      (p) => this.plugin.uploader.isPathPending(p),
      this.plugin.hydrator.getManagedEntries(),
    );

    return this.configureNumericSetting(
      setting,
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
          this.update();
        } finally {
          btn.setDisabled(false);
        }
      }),
    );
  }

  private configureExtensionsRow(setting: Setting): Setting {
    return setting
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
        text.inputEl.addClass("aod-full-width-input");
      });
  }

  private configureRetryFailedRow(setting: Setting): Setting {
    return setting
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

  private configureGlobalSpecRow(
    setting: Setting,
    spec: (typeof GLOBAL_SETTING_SPECS)[number],
  ): Setting {
    if (spec.kind === "numeric") {
      const key = spec.key as NumericSettingKey;
      return this.configureNumericSetting(
        setting,
        spec.name(),
        (bounds) => spec.desc(bounds),
        key,
        spec.emptyValue !== undefined ? { emptyValue: spec.emptyValue } : {},
      );
    }
    const key = spec.key as BooleanSettingKey;
    return this.configureToggleSetting(
      setting,
      spec.name(),
      spec.desc(),
      key,
      spec.redisplay ? () => this.update() : undefined,
    );
  }

  private configureNumericSetting(
    setting: Setting,
    name: string,
    desc: string | ((bounds: { min: number; max: number }) => string),
    key: NumericSettingKey,
    options: { emptyValue?: number } = {},
  ): Setting {
    const resolvedDesc =
      typeof desc === "function" ? desc(NUMERIC_SETTINGS[key]) : desc;
    return setting
      .setName(name)
      .setDesc(resolvedDesc)
      .addText((text) => this.bindNumericInput(text, key, options));
  }

  private configureToggleSetting(
    setting: Setting,
    name: string,
    desc: string,
    key: BooleanSettingKey,
    onAfterSave?: () => void,
  ): Setting {
    return setting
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
    const checkers = this.ruleFieldCheckers.get(rule.id);
    if (checkers) {
      for (const check of checkers) check(rule);
    }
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
    el.toggleClass("aod-hidden", !text);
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

  private registerFieldValidator<R extends FolderRule>(
    ruleId: string,
    settingEl: HTMLElement,
    initialRule: R,
    isInvalid: (rule: R) => boolean,
  ): void {
    const update = (rule: FolderRule): void => {
      const invalid = isInvalid(rule as R);
      settingEl.toggleClass("aod-field-invalid", invalid);
      const control = settingEl.querySelector("input, .combobox-button");
      if (control) {
        if (invalid) {
          control.setAttribute("aria-invalid", "true");
        } else {
          control.removeAttribute("aria-invalid");
        }
      }
    };
    let list = this.ruleFieldCheckers.get(ruleId);
    if (!list) {
      list = [];
      this.ruleFieldCheckers.set(ruleId, list);
    }
    list.push(update);
    update(initialRule);
  }

  private markRequired(setting: Setting): void {
    setting.nameEl.createSpan({
      cls: "aod-required-mark",
      text: " *",
      attr: { "aria-hidden": "true" },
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
      required?: boolean;
      isInvalid?: (rule: R) => boolean;
      onInput?: (val: string) => void;
    },
  ): void {
    const setting = new Setting(card).setName(opts.name);
    if (opts.required) this.markRequired(setting);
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
      if (opts.fullWidth) text.inputEl.addClass("aod-full-width-input");
    });
    if (opts.isInvalid) {
      this.registerFieldValidator(rule.id, setting.settingEl, rule, opts.isInvalid);
    }
  }

  private addRuleSecretField<
    R extends FolderRule,
    K extends { [P in keyof R]: R[P] extends string | undefined ? P : never }[keyof R] &
      `${string}SecretId`,
  >(
    card: HTMLElement,
    rule: R,
    key: K,
    name: string,
    desc: string,
    required?: boolean,
    isInvalid?: (rule: R) => boolean,
  ): void {
    const secretSpec = getProviderDescriptor(rule).secretFields.find(
      (f) => f.key === key,
    );
    const setting = new Setting(card)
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
    if (required || secretSpec?.required) this.markRequired(setting);
    this.registerFieldValidator(
      rule.id,
      setting.settingEl,
      rule,
      (r) =>
        isRuleSecretMissing(r, key, this.plugin.secrets) ||
        Boolean(isInvalid?.(r)),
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
        if (redisplay) this.update();
      }),
    );
  }

  private renderRuleCard(
    containerEl: HTMLElement,
    rule: FolderRule,
    index: number,
  ): void {
    const ruleId = rule.id;
    this.ruleFieldCheckers.set(ruleId, []);
    const card = containerEl.createDiv({ cls: "aod-rule-card" });
    const header = card.createDiv({ cls: "aod-rule-header" });
    const descriptor = getProviderDescriptor(rule);
    const providerTag = descriptor.tag;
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
        this.update();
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
      placeholder: "assets",
      transform: normalizeFolder,
      mappingField: true,
      required: true,
      isInvalid: (r) => !normalizeFolder(r.localFolder),
      onInput: (normalized) => {
        titleEl.setText(
          `${providerTag} ${normalized || t("settings.rule.defaultTitle", { index: index + 1 })}`,
        );
      },
    });

    new Setting(card)
      .setName(t("settings.rule.provider.name"))
      .addDropdown((dropdown) => {
        for (const [id, desc] of Object.entries(PROVIDER_DESCRIPTORS) as Array<
          [RemoteProviderId, (typeof PROVIDER_DESCRIPTORS)[RemoteProviderId]]
        >) {
          dropdown.addOption(id, desc.label());
        }
        dropdown.setValue(rule.provider).onChange(async (val) => {
          if (!isSupportedProviderId(val)) return;
          const idx = this.plugin.settings.rules.findIndex(
            (r) => r.id === ruleId,
          );
          if (idx >= 0) {
            const curr = this.plugin.settings.rules[idx];
            if (curr.provider !== val) {
              this.plugin.settings.rules[idx] = createDefaultRule(
                val,
                curr.id,
                curr,
              );
              await this.plugin.saveSettings();
              this.update();
            }
          }
        });
      });

    for (const field of descriptor.fields) {
      if (field.when && !field.when(rule)) continue;
      if (field.kind === "text") {
        this.addRuleTextField(card, rule, field.key, {
          name: field.name(),
          desc: field.desc?.(),
          placeholder: field.placeholder,
          transform: field.transform,
          fullWidth: field.fullWidth,
          mappingField: field.mappingField,
          required: field.required,
          isInvalid: field.isInvalid,
        });
      } else if (field.kind === "secret") {
        this.addRuleSecretField(
          card,
          rule,
          field.key,
          field.name(),
          field.desc(),
          field.required,
          field.isInvalid,
        );
      } else {
        this.addRuleToggleField(
          card,
          rule,
          field.key,
          field.name(),
          field.desc?.(),
          field.redisplay,
        );
      }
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
}
