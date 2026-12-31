import {
  App,
  Notice,
  PluginSettingTab,
  SecretComponent,
  setIcon,
  Setting,
  type SettingDefinitionGroup,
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
  parseRuleFolder,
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
  private readonly ruleWarningEls = new Map<
    string,
    { host: HTMLElement; box: HTMLElement }
  >();
  private readonly ruleHeaderWarningEls = new Map<string, HTMLElement>();
  private readonly ruleFieldCheckers = new Map<
    string,
    Array<(rule: FolderRule) => void>
  >();
  private readonly editedMappingRuleIds = new Set<string>();
  private readonly expandedRuleIds = new Set<string>();

  constructor(app: App, plugin: AttachmentsOnDemandPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  hide(): void {
    super.hide();
    this.expandedRuleIds.clear();
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    const rules = this.plugin.settings.rules;
    const ruleGroups = rules.map((rule, index) =>
      this.buildRuleGroup(rule, index, rules.length),
    );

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
          setting.settingEl.addClass("aod-setting-def-host", "aod-warning-host");
          setting.settingEl
            .createDiv({ cls: "aod-warning-box" })
            .setText(t("settings.syncWarning"));
        },
      },
      ...ruleGroups,
      {
        type: "group",
        id: "rules-actions",
        heading: ruleGroups.length === 0 ? t("settings.section.rules") : undefined,
        items: [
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
            const newRule = createDefaultRule("webdav", generateRuleId(usedIds));
            this.plugin.settings.rules.push(newRule);
            this.expandedRuleIds.add(newRule.id);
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

  private computeRuleWarningText(rule: FolderRule): string {
    const parts: string[] = [];
    const warning = getRuleConfigWarning(
      rule,
      this.plugin.secrets,
      this.plugin.settings.rules,
    );
    if (warning) parts.push(warning);
    if (this.editedMappingRuleIds.has(rule.id)) {
      const pending = this.plugin.uploader.countPendingForRule(rule.id);
      if (pending > 0) {
        parts.push(tn("settings.rule.editPendingWarning", pending));
      }
    }
    return parts.join(" ");
  }

  private syncRuleWarning(rule: FolderRule): void {
    const text = this.computeRuleWarningText(rule);
    const entry = this.ruleWarningEls.get(rule.id);
    if (entry) {
      entry.box.setText(text);
      entry.host.toggleClass("aod-hidden", !text);
    }
    const headerWarn = this.ruleHeaderWarningEls.get(rule.id);
    if (headerWarn) {
      const showHeaderWarn = Boolean(text) && !this.expandedRuleIds.has(rule.id);
      headerWarn.toggleClass("aod-hidden", !showHeaderWarn);
      if (showHeaderWarn) {
        headerWarn.setAttribute("aria-label", text);
        headerWarn.setAttribute("title", text);
      } else {
        headerWarn.removeAttribute("aria-label");
        headerWarn.removeAttribute("title");
      }
    }
    const checkers = this.ruleFieldCheckers.get(rule.id);
    if (checkers) {
      for (const check of checkers) check(rule);
    }
  }

  private syncAllRuleWarnings(): void {
    for (const rule of this.plugin.settings.rules) {
      this.syncRuleWarning(rule);
    }
  }

  private async moveRule(ruleId: string, delta: -1 | 1): Promise<void> {
    const rules = this.plugin.settings.rules;
    const idx = rules.findIndex((r) => r.id === ruleId);
    const targetIdx = idx + delta;
    if (idx < 0 || targetIdx < 0 || targetIdx >= rules.length) return;
    const [moved] = rules.splice(idx, 1);
    rules.splice(targetIdx, 0, moved);
    await this.plugin.saveSettings();
    this.update();
  }

  private async updateRule(
    ruleId: string,
    mutate: (rule: FolderRule) => void,
  ): Promise<void> {
    const target = this.getLiveRule(ruleId);
    if (!target) return;
    mutate(target);
    this.syncAllRuleWarnings();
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
    providerScope?: RemoteProviderId,
  ): () => void {
    const update = (rule: FolderRule): void => {
      if (providerScope && rule.provider !== providerScope) return;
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
    return () => {
      const current = this.ruleFieldCheckers.get(ruleId);
      if (!current) return;
      const idx = current.indexOf(update);
      if (idx >= 0) current.splice(idx, 1);
      if (current.length === 0) this.ruleFieldCheckers.delete(ruleId);
    };
  }

  private markRequired(setting: Setting): void {
    setting.nameEl.createSpan({
      cls: "aod-required-mark",
      text: " *",
      attr: { "aria-hidden": "true" },
    });
  }

  private configureRuleTextField<
    R extends FolderRule,
    K extends { [P in keyof R]: R[P] extends string | undefined ? P : never }[keyof R],
  >(
    setting: Setting,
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
      providerScope?: RemoteProviderId;
      onBlur?: (val: string) => void;
    },
  ): (() => void) | void {
    setting.setName(opts.name);
    if (opts.required) this.markRequired(setting);
    if (opts.desc) setting.setDesc(opts.desc);
    setting.addText((text) => {
      text
        .setPlaceholder(opts.placeholder)
        .setValue((rule[key] as string | undefined) ?? "")
        .onChange(async (val) => {
          const next = opts.transform ? opts.transform(val) : val.trim();
          if (opts.mappingField) {
            this.editedMappingRuleIds.add(rule.id);
          }
          await this.updateTypedRule(rule.id, rule.provider, (r) => {
            (r as unknown as R)[key] = next as R[K];
          });
        });
      if (opts.fullWidth) text.inputEl.addClass("aod-full-width-input");
      if (opts.onBlur) {
        text.inputEl.addEventListener("blur", () => {
          const next = opts.transform
            ? opts.transform(text.getValue())
            : text.getValue().trim();
          opts.onBlur?.(next);
        });
      }
    });
    if (opts.isInvalid) {
      return this.registerFieldValidator(
        rule.id,
        setting.settingEl,
        rule,
        opts.isInvalid,
        opts.providerScope,
      );
    }
  }

  private configureRuleSecretField<
    R extends FolderRule,
    K extends { [P in keyof R]: R[P] extends string | undefined ? P : never }[keyof R] &
      `${string}SecretId`,
  >(
    setting: Setting,
    rule: R,
    key: K,
    name: string,
    desc: string,
    required?: boolean,
    isInvalid?: (rule: R) => boolean,
    providerScope?: RemoteProviderId,
  ): () => void {
    const secretSpec = getProviderDescriptor(rule).secretFields.find(
      (f) => f.key === key,
    );
    setting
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
    return this.registerFieldValidator(
      rule.id,
      setting.settingEl,
      rule,
      (r) =>
        isRuleSecretMissing(r, key, this.plugin.secrets) ||
        Boolean(isInvalid?.(r)),
      providerScope,
    );
  }

  private configureRuleToggleField<
    R extends FolderRule,
    K extends { [P in keyof R]: R[P] extends boolean ? P : never }[keyof R],
  >(
    setting: Setting,
    rule: R,
    key: K,
    name: string,
    desc?: string,
    redisplay = false,
  ): void {
    setting.setName(name);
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

  private addRuleMoveButton(
    setting: Setting,
    ruleId: string,
    delta: -1 | 1,
    enabled: boolean,
  ): void {
    setting.addExtraButton((btn) => {
      btn.extraSettingsEl.toggleClass("aod-btn-disabled", !enabled);
      btn
        .setIcon(delta < 0 ? "arrow-up" : "arrow-down")
        .setTooltip(
          delta < 0 ? t("settings.rule.moveUp") : t("settings.rule.moveDown"),
        )
        .setDisabled(!enabled)
        .onClick(() => {
          if (enabled) void this.moveRule(ruleId, delta);
        });
    });
  }

  private buildRuleHeaderItem(
    rule: FolderRule,
    index: number,
    totalRules: number,
    providerLabel: string,
    titleText: string,
    isExpanded: boolean,
  ): SettingGroupItem {
    const ruleId = rule.id;
    return {
      id: `${ruleId}-header`,
      name: `${providerLabel} ${titleText}`,
      render: (setting: Setting) => {
        const live = this.getLiveRule(ruleId) ?? rule;
        setting.setClass("aod-rule-header");
        setting.nameEl.empty();

        const toggleRule = (): void => {
          if (this.expandedRuleIds.has(ruleId)) {
            this.expandedRuleIds.delete(ruleId);
          } else {
            this.expandedRuleIds.add(ruleId);
          }
          this.update();
        };

        const toggleEl = setting.nameEl.createDiv({
          cls: "aod-rule-toggle",
          attr: {
            role: "button",
            tabindex: "0",
            "aria-expanded": String(isExpanded),
            "aria-label": isExpanded
              ? t("settings.rule.collapse")
              : t("settings.rule.expand"),
          },
        });

        const chevronEl = toggleEl.createSpan({
          cls: "aod-rule-chevron",
          attr: { "aria-hidden": "true" },
        });
        setIcon(chevronEl, isExpanded ? "chevron-down" : "chevron-right");

        const metaEl = toggleEl.createDiv({ cls: "aod-rule-meta" });
        metaEl.createDiv({
          cls: live.enabled
            ? "aod-rule-title"
            : "aod-rule-title aod-rule-title-disabled",
          text: titleText,
        });

        const subtitleEl = metaEl.createDiv({ cls: "aod-rule-subtitle" });
        subtitleEl.createSpan({
          text: live.enabled
            ? providerLabel
            : `${providerLabel} · ${t("settings.rule.disabledTag")}`,
        });

        const warnIconEl = subtitleEl.createSpan({
          cls: "aod-rule-header-warning aod-hidden",
        });
        setIcon(warnIconEl, "alert-triangle");
        this.ruleHeaderWarningEls.set(ruleId, warnIconEl);
        this.syncRuleWarning(live);

        toggleEl.addEventListener("click", toggleRule);
        toggleEl.addEventListener("keydown", (evt) => {
          if (evt.key === "Enter" || evt.key === " ") {
            evt.preventDefault();
            toggleRule();
          }
        });

        this.addRuleMoveButton(setting, ruleId, -1, index > 0);
        this.addRuleMoveButton(setting, ruleId, 1, index < totalRules - 1);

        return () => {
          if (this.ruleHeaderWarningEls.get(ruleId) === warnIconEl) {
            this.ruleHeaderWarningEls.delete(ruleId);
          }
        };
      },
    };
  }

  private buildRuleGroup(
    rule: FolderRule,
    index: number,
    totalRules: number,
  ): SettingDefinitionGroup {
    const ruleId = rule.id;
    const descriptor = getProviderDescriptor(rule);
    const providerLabel = descriptor.label();
    const initialFolder = rule.localFolder;
    const titleText =
      initialFolder || t("settings.rule.defaultTitle", { index: index + 1 });
    const isExpanded = this.expandedRuleIds.has(ruleId);

    const groupHeading = index === 0 ? t("settings.section.rules") : undefined;

    const items: SettingGroupItem[] = [
      this.buildRuleHeaderItem(
        rule,
        index,
        totalRules,
        providerLabel,
        titleText,
        isExpanded,
      ),
    ];

    if (!isExpanded) {
      return {
        type: "group",
        id: `rule-${ruleId}`,
        heading: groupHeading,
        cls: "aod-rule-group is-collapsed",
        items,
      };
    }

    items.push(
      {
        id: `${ruleId}-enabled`,
        name: t("settings.rule.enabled"),
        render: (setting: Setting) => {
          const live = this.getLiveRule(ruleId) ?? rule;
          this.configureRuleToggleField(
            setting,
            live,
            "enabled",
            t("settings.rule.enabled"),
            undefined,
            true,
          );
        },
      },
      {
        id: `${ruleId}-warning`,
        name: t("settings.rule.enabled"),
        searchable: false,
        render: (setting: Setting) => {
          const host = setting.settingEl;
          host.empty();
          host.addClass("aod-setting-def-host", "aod-warning-host");
          const box = host.createDiv({ cls: "aod-warning-box" });
          this.ruleWarningEls.set(ruleId, { host, box });
          this.syncRuleWarning(this.getLiveRule(ruleId) ?? rule);
          return () => {
            if (this.ruleWarningEls.get(ruleId)?.box === box) {
              this.ruleWarningEls.delete(ruleId);
            }
          };
        },
      },
      {
        id: `${ruleId}-localFolder`,
        name: t("settings.rule.localFolder.name"),
        desc: t("settings.rule.localFolder.desc"),
        render: (setting: Setting) => {
          const live = this.getLiveRule(ruleId) ?? rule;
          setting.setClass("aod-local-folder-setting");
          return this.configureRuleTextField(setting, live, "localFolder", {
            name: t("settings.rule.localFolder.name"),
            desc: t("settings.rule.localFolder.desc"),
            placeholder: "_ignore/assets / ./assets",
            transform: normalizeFolder,
            mappingField: true,
            required: true,
            isInvalid: (r) => parseRuleFolder(r.localFolder) === null,
            onBlur: (normalized) => {
              if (normalized !== initialFolder) {
                this.update();
              }
            },
          });
        },
      },
      {
        id: `${ruleId}-provider`,
        name: t("settings.rule.provider.name"),
        render: (setting: Setting) => {
          const live = this.getLiveRule(ruleId) ?? rule;
          setting
            .setName(t("settings.rule.provider.name"))
            .addDropdown((dropdown) => {
              for (const [id, desc] of Object.entries(
                PROVIDER_DESCRIPTORS,
              ) as Array<
                [
                  RemoteProviderId,
                  (typeof PROVIDER_DESCRIPTORS)[RemoteProviderId],
                ]
              >) {
                dropdown.addOption(id, desc.label());
              }
              dropdown.setValue(live.provider).onChange(async (val) => {
                if (!isSupportedProviderId(val)) return;
                const idx = this.plugin.settings.rules.findIndex(
                  (r) => r.id === ruleId,
                );
                if (idx >= 0) {
                  const curr = this.plugin.settings.rules[idx];
                  if (curr.provider !== val) {
                    const nextRule = createDefaultRule(val, curr.id, curr);
                    this.plugin.settings.rules[idx] = nextRule;
                    await this.plugin.saveSettings();
                    this.update();
                    this.syncAllRuleWarnings();
                  }
                }
              });
            });
        },
      },
    );

    for (const field of descriptor.fields) {
      if (field.when && !field.when(rule)) continue;
      items.push({
        id: `${ruleId}-${rule.provider}-${field.key}`,
        name: field.name(),
        desc: field.desc?.(),
        render: (setting: Setting) => {
          const live = this.getLiveRule(ruleId);
          if (!live || live.provider !== rule.provider) return;
          if (field.kind === "text") {
            return this.configureRuleTextField(setting, live, field.key, {
              name: field.name(),
              desc: field.desc?.(),
              placeholder: field.placeholder,
              transform: field.transform,
              fullWidth: field.fullWidth,
              mappingField: field.mappingField,
              required: field.required,
              isInvalid: field.isInvalid,
              providerScope: rule.provider,
            });
          }
          if (field.kind === "secret") {
            return this.configureRuleSecretField(
              setting,
              live,
              field.key,
              field.name(),
              field.desc(),
              field.required,
              field.isInvalid,
              rule.provider,
            );
          }
          this.configureRuleToggleField(
            setting,
            live,
            field.key,
            field.name(),
            field.desc?.(),
            field.redisplay,
          );
        },
      });
    }

    const headerRows = Object.entries(rule.customHeaders).map(
      ([name, value]) => ({ name, value }),
    );
    let headersListEl: HTMLElement | null = null;

    const syncHeaderRows = async (): Promise<void> => {
      const next: Record<string, string> = {};
      for (const row of headerRows) {
        const key = row.name.trim();
        if (key) next[key] = row.value;
      }
      headersListEl?.toggleClass("aod-hidden", headerRows.length === 0);
      await this.updateRule(ruleId, (r) => {
        r.customHeaders = next;
      });
    };

    const renderHeaderRow = (
      row: { name: string; value: string },
      focusName = false,
    ): void => {
      if (!headersListEl) return;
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

    items.push(
      {
        id: `${ruleId}-customHeaders`,
        name: t("settings.rule.customHeaders.name"),
        desc: t("settings.rule.customHeaders.desc"),
        render: (setting: Setting) => {
          setting
            .setName(t("settings.rule.customHeaders.name"))
            .setDesc(t("settings.rule.customHeaders.desc"))
            .addButton((btn) =>
              btn
                .setButtonText(t("settings.rule.customHeaders.add"))
                .onClick(() => {
                  const row = { name: "", value: "" };
                  headerRows.push(row);
                  headersListEl?.removeClass("aod-hidden");
                  renderHeaderRow(row, true);
                }),
            );
        },
      },
      {
        id: `${ruleId}-customHeaders-list`,
        name: t("settings.rule.customHeaders.name"),
        searchable: false,
        render: (setting: Setting) => {
          const listEl = setting.settingEl;
          listEl.empty();
          listEl.addClass("aod-setting-def-host", "aod-headers-list");
          listEl.toggleClass("aod-hidden", headerRows.length === 0);
          headersListEl = listEl;
          for (const row of headerRows) {
            renderHeaderRow(row, false);
          }
          return () => {
            if (headersListEl === listEl) headersListEl = null;
          };
        },
      },
      {
        id: `${ruleId}-testConnection`,
        name: t("settings.rule.testConnection"),
        searchable: false,
        render: (setting: Setting) => {
          setting.setClass("aod-rule-footer");
          setting
            .addButton((btn) =>
              btn
                .setButtonText(t("settings.rule.testConnection"))
                .onClick(async () => {
                  const live = this.getLiveRule(ruleId);
                  if (!live) return;
                  btn.setDisabled(true);
                  setting.setDesc(t("settings.rule.testingConnection"));
                  try {
                    const res =
                      await this.plugin.actions.testRuleConnection(live);
                    setting.setDesc(`${res.ok ? "✓" : "✗"} ${res.message}`);
                  } finally {
                    btn.setDisabled(false);
                  }
                }),
            )
            .addButton((btn) =>
              btn
                .setButtonText(t("settings.rule.remove"))
                .setWarning()
                .onClick(async () => {
                  const current = this.getLiveRule(ruleId) ?? rule;
                  const pending =
                    this.plugin.uploader.countPendingForRule(ruleId);
                  if (pending > 0) {
                    const confirmed = await confirmDialog(this.app, {
                      title: t("settings.rule.remove"),
                      message: t("settings.rule.removeConfirm", {
                        name: current.localFolder || ruleId,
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
                  this.expandedRuleIds.delete(ruleId);
                  this.plugin.settings.rules =
                    this.plugin.settings.rules.filter((r) => r.id !== ruleId);
                  await this.plugin.saveSettings();
                  this.update();
                }),
            );
        },
      },
    );

    return {
      type: "group",
      id: `rule-${ruleId}`,
      heading: groupHeading,
      cls: "aod-rule-group is-expanded",
      items,
    };
  }
}
