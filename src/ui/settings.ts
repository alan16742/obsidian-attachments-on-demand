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
import type { RuleFieldSpec } from "../providers/shared/descriptor";
import {
  formatBytes,
  normalizeExtension,
  normalizeFolder,
  parseRuleFolder,
} from "../core/rules";
import {
  createDefaultRule,
  DEFAULT_EXTENSIONS,
  generateRuleId,
  getRuleConfigWarning,
  GLOBAL_SETTING_SPECS,
  NUMERIC_SETTINGS,
  type GlobalSettingSpec,
  type NumericSettingKey,
} from "../core/settings";
import type { FolderRule, RemoteProviderId } from "../core/types";

interface RuleUiRefs {
  warning?: { host: HTMLElement; box: HTMLElement };
  headerWarn?: HTMLElement;
  checkers: Set<(rule: FolderRule) => void>;
}

export class AttachmentsOnDemandSettingTab extends PluginSettingTab {
  private readonly plugin: AttachmentsOnDemandPlugin;
  private readonly ruleUi = new Map<string, RuleUiRefs>();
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

  private getRuleUi(ruleId: string): RuleUiRefs {
    let refs = this.ruleUi.get(ruleId);
    if (!refs) {
      refs = { checkers: new Set() };
      this.ruleUi.set(ruleId, refs);
    }
    return refs;
  }

  private cleanupRuleUiIfEmpty(ruleId: string): void {
    const refs = this.ruleUi.get(ruleId);
    if (
      refs &&
      !refs.warning &&
      !refs.headerWarn &&
      refs.checkers.size === 0
    ) {
      this.ruleUi.delete(ruleId);
    }
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    const rules = this.plugin.settings.rules;
    const ruleGroups = rules.map((rule, index) =>
      this.buildRuleGroup(rule, index, rules.length),
    );
    const buildSection = (
      section: "storage" | "diagnostics",
    ): SettingGroupItem[] =>
      GLOBAL_SETTING_SPECS.filter((spec) => spec.section === section).map(
        (spec) => ({
          id: spec.key,
          name: spec.name(),
          desc:
            spec.kind === "numeric"
              ? spec.desc(NUMERIC_SETTINGS[spec.key])
              : spec.desc(),
          visible: spec.when
            ? () => Boolean(spec.when?.(this.plugin.settings))
            : true,
          render: (setting: Setting) => {
            this.renderGlobalSpecRow(setting, spec);
          },
        }),
      );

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
        heading:
          ruleGroups.length === 0 ? t("settings.section.rules") : undefined,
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
        items: buildSection("storage"),
      },
      {
        type: "group",
        id: "diagnostics",
        heading: t("settings.section.diagnostics"),
        items: buildSection("diagnostics"),
      },
    ];
  }

  private configureGlobalActionsRow(setting: Setting): void {
    setting
      .setClass("aod-global-actions")
      .addButton((btn) =>
        btn
          .setButtonText(t("settings.addRule"))
          .setCta()
          .onClick(async () => {
            const usedIds = new Set(this.plugin.settings.rules.map((r) => r.id));
            const newRule = createDefaultRule("webdav", generateRuleId(usedIds));
            this.plugin.settings.rules.push(newRule);
            this.expandedRuleIds.add(newRule.id);
            await this.plugin.saveSettings();
            this.update();
          }),
      )
      .addButton((btn) =>
        btn
          .setButtonText(t("settings.refreshAllPlaceholders"))
          .onClick(async () => {
            btn.setDisabled(true);
            try {
              await this.plugin.actions.refreshAllPlaceholders();
            } finally {
              btn.setDisabled(false);
            }
          }),
      );
  }

  private renderGlobalSpecRow(setting: Setting, spec: GlobalSettingSpec): void {
    if (spec.kind === "extensions") {
      setting
        .setName(spec.name())
        .setDesc(spec.desc())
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
      return;
    }

    if (spec.kind === "retryFailed") {
      setting
        .setName(spec.name())
        .setDesc(spec.desc())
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
      return;
    }

    if (spec.kind === "boolean") {
      setting
        .setName(spec.name())
        .setDesc(spec.desc())
        .addToggle((toggle) =>
          toggle
            .setValue(this.plugin.settings[spec.key])
            .onChange(async (value) => {
              this.plugin.settings[spec.key] = value;
              await this.plugin.saveSettings();
              if (spec.redisplay) this.update();
            }),
        );
      return;
    }

    const key = spec.key;
    const bounds = NUMERIC_SETTINGS[key];
    let desc = spec.desc(bounds);
    if (key === "maxLocalCacheMB") {
      const usage = getCacheUsage(
        this.app.vault,
        this.plugin.settings.rules,
        this.plugin.settings.extensions,
        (p) => this.plugin.uploader.isPathPending(p),
        this.plugin.hydrator.getManagedEntries(),
      );
      desc = t("settings.maxCache.desc", {
        max: bounds.max,
        bytes: formatBytes(usage.totalBytes),
        count: usage.hydratedFiles,
      });
    }

    this.configureNumericInput(setting, spec.name(), desc, key, spec.emptyValue);
    if (key === "maxLocalCacheMB") {
      setting.addButton((btn) =>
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
  }

  private configureNumericInput(
    setting: Setting,
    name: string,
    desc: string,
    key: NumericSettingKey,
    emptyValue?: number,
  ): void {
    const { default: def, min, max } = NUMERIC_SETTINGS[key];
    setting
      .setName(name)
      .setDesc(desc)
      .addText((text) => {
        text
          .setPlaceholder(String(def))
          .setValue(String(this.plugin.settings[key]))
          .onChange(async (value) => {
            const trimmed = value.trim();
            if (trimmed === "" && emptyValue !== undefined) {
              this.plugin.settings[key] = emptyValue;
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
      });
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
    const refs = this.ruleUi.get(rule.id);
    if (!refs) return;
    const text = this.computeRuleWarningText(rule);

    if (refs.warning) {
      refs.warning.box.setText(text);
      refs.warning.host.toggleClass("aod-hidden", !text);
    }
    if (refs.headerWarn) {
      const showHeaderWarn = Boolean(text) && !this.expandedRuleIds.has(rule.id);
      refs.headerWarn.toggleClass("aod-hidden", !showHeaderWarn);
      if (showHeaderWarn) {
        refs.headerWarn.setAttribute("aria-label", text);
        refs.headerWarn.setAttribute("title", text);
      } else {
        refs.headerWarn.removeAttribute("aria-label");
        refs.headerWarn.removeAttribute("title");
      }
    }
    for (const check of refs.checkers) check(rule);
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
    providerScope?: RemoteProviderId,
  ): Promise<void> {
    const target = this.getLiveRule(ruleId);
    if (!target || (providerScope && target.provider !== providerScope)) return;
    mutate(target);
    this.syncAllRuleWarnings();
    await this.plugin.saveSettings();
  }

  private registerFieldValidator(
    ruleId: string,
    settingEl: HTMLElement,
    initialRule: FolderRule,
    isInvalid: (rule: FolderRule) => boolean,
    providerScope?: RemoteProviderId,
  ): () => void {
    const update = (rule: FolderRule): void => {
      if (providerScope && rule.provider !== providerScope) return;
      const invalid = isInvalid(rule);
      settingEl.toggleClass("aod-field-invalid", invalid);
      const control = settingEl.querySelector("input, .combobox-button");
      if (control) {
        if (invalid) control.setAttribute("aria-invalid", "true");
        else control.removeAttribute("aria-invalid");
      }
    };
    const refs = this.getRuleUi(ruleId);
    refs.checkers.add(update);
    update(initialRule);
    return () => {
      this.ruleUi.get(ruleId)?.checkers.delete(update);
      this.cleanupRuleUiIfEmpty(ruleId);
    };
  }

  private markRequired(setting: Setting): void {
    setting.nameEl.createSpan({
      cls: "aod-required-mark",
      text: " *",
      attr: { "aria-hidden": "true" },
    });
  }

  private renderRuleField(
    setting: Setting,
    rule: FolderRule,
    field: RuleFieldSpec<FolderRule>,
    providerScope?: RemoteProviderId,
  ): (() => void) | void {
    const rec = rule as unknown as Record<string, unknown>;

    if (field.kind === "text") {
      if (field.cls) setting.setClass(field.cls);
      setting.setName(field.name());
      if (field.required) this.markRequired(setting);
      const desc = field.desc?.();
      if (desc) setting.setDesc(desc);
      setting.addText((text) => {
        text
          .setPlaceholder(field.placeholder)
          .setValue(
            typeof rec[field.key] === "string" ? (rec[field.key] as string) : "",
          )
          .onChange(async (val) => {
            const next = field.transform ? field.transform(val) : val.trim();
            if (field.mappingField) this.editedMappingRuleIds.add(rule.id);
            await this.updateRule(
              rule.id,
              (r) => {
                (r as unknown as Record<string, unknown>)[field.key] = next;
              },
              providerScope,
            );
          });
        if (field.fullWidth) text.inputEl.addClass("aod-full-width-input");
        if (field.onBlur) {
          text.inputEl.addEventListener("blur", () => {
            const raw = text.getValue();
            field.onBlur?.(field.transform ? field.transform(raw) : raw.trim());
          });
        }
      });
      if (field.isInvalid) {
        return this.registerFieldValidator(
          rule.id,
          setting.settingEl,
          rule,
          field.isInvalid,
          providerScope,
        );
      }
      return;
    }

    if (field.kind === "toggle") {
      setting.setName(field.name());
      const desc = field.desc?.();
      if (desc) setting.setDesc(desc);
      setting.addToggle((toggle) =>
        toggle.setValue(Boolean(rec[field.key])).onChange(async (val) => {
          await this.updateRule(
            rule.id,
            (r) => {
              (r as unknown as Record<string, unknown>)[field.key] = val;
            },
            providerScope,
          );
          if (field.redisplay) this.update();
        }),
      );
      return;
    }

    const secretKey = field.key;
    const secretSpec = getProviderDescriptor(rule).secretFields.find(
      (f) => f.key === secretKey,
    );
    setting
      .setName(field.name())
      .setDesc(field.desc())
      .addComponent((el) =>
        new SecretComponent(this.app, el)
          .setValue(
            typeof rec[secretKey] === "string" ? (rec[secretKey] as string) : "",
          )
          .onChange((val) =>
            this.updateRule(
              rule.id,
              (r) => {
                (r as unknown as Record<string, unknown>)[secretKey] = (
                  val ?? ""
                ).trim();
              },
              providerScope,
            ),
          ),
      );
    if (field.required || secretSpec?.required) this.markRequired(setting);
    return this.registerFieldValidator(
      rule.id,
      setting.settingEl,
      rule,
      (r) =>
        isRuleSecretMissing(r, secretKey, this.plugin.secrets) ||
        Boolean(field.isInvalid?.(r)),
      providerScope,
    );
  }

  private buildRuleHeaderItem(
    rule: FolderRule,
    index: number,
    totalRules: number,
  ): SettingGroupItem {
    const ruleId = rule.id;
    const providerLabel = getProviderDescriptor(rule).label();
    const titleText =
      rule.localFolder || t("settings.rule.defaultTitle", { index: index + 1 });
    const isExpanded = this.expandedRuleIds.has(ruleId);
    return {
      id: `${ruleId}-header`,
      name: `${providerLabel} ${titleText}`,
      render: (setting: Setting) => {
        const live = this.getLiveRule(ruleId) ?? rule;
        setting.setClass("aod-rule-header");
        setting.nameEl.empty();

        const toggleRule = (): void => {
          if (this.expandedRuleIds.has(ruleId)) this.expandedRuleIds.delete(ruleId);
          else this.expandedRuleIds.add(ruleId);
          this.update();
        };

        const toggleEl = setting.nameEl.createDiv({
          cls: "aod-rule-toggle",
          attr: {
            role: "button",
            tabindex: "0",
            "aria-expanded": String(isExpanded),
            "aria-label": t(isExpanded ? "settings.rule.collapse" : "settings.rule.expand"),
          },
        });
        setIcon(
          toggleEl.createSpan({ cls: "aod-rule-chevron", attr: { "aria-hidden": "true" } }),
          isExpanded ? "chevron-down" : "chevron-right",
        );

        const metaEl = toggleEl.createDiv({ cls: "aod-rule-meta" });
        metaEl.createDiv({
          cls: live.enabled ? "aod-rule-title" : "aod-rule-title aod-rule-title-disabled",
          text: titleText,
        });
        const subtitleEl = metaEl.createDiv({ cls: "aod-rule-subtitle" });
        subtitleEl.createSpan({
          text: live.enabled
            ? providerLabel
            : `${providerLabel} · ${t("settings.rule.disabledTag")}`,
        });

        const warnIconEl = subtitleEl.createSpan({ cls: "aod-rule-header-warning aod-hidden" });
        setIcon(warnIconEl, "alert-triangle");
        this.getRuleUi(ruleId).headerWarn = warnIconEl;
        this.syncRuleWarning(live);

        toggleEl.addEventListener("click", toggleRule);
        toggleEl.addEventListener("keydown", (evt) => {
          if (evt.key === "Enter" || evt.key === " ") {
            evt.preventDefault();
            toggleRule();
          }
        });

        for (const [delta, enabled] of [
          [-1, index > 0],
          [1, index < totalRules - 1],
        ] as const) {
          setting.addExtraButton((btn) => {
            btn.extraSettingsEl.toggleClass("aod-btn-disabled", !enabled);
            btn
              .setIcon(delta < 0 ? "arrow-up" : "arrow-down")
              .setTooltip(t(delta < 0 ? "settings.rule.moveUp" : "settings.rule.moveDown"))
              .setDisabled(!enabled)
              .onClick(() => {
                if (enabled) void this.moveRule(ruleId, delta);
              });
          });
        }

        return () => {
          const refs = this.ruleUi.get(ruleId);
          if (refs?.headerWarn === warnIconEl) {
            refs.headerWarn = undefined;
            this.cleanupRuleUiIfEmpty(ruleId);
          }
        };
      },
    };
  }

  private buildCustomHeaderItems(rule: FolderRule): SettingGroupItem[] {
    const ruleId = rule.id;
    const headerRows = Object.entries(rule.customHeaders).map(([name, value]) => ({
      name,
      value,
    }));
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

    const renderHeaderRow = (row: { name: string; value: string }, focusName = false): void => {
      if (!headersListEl) return;
      const rowSetting = new Setting(headersListEl).setClass("aod-header-row");
      const bindInput = (
        key: "name" | "value",
        cls: string,
        placeholder: string,
        password = false,
      ) => {
        rowSetting.addText((text) => {
          if (password) text.inputEl.type = "password";
          text.inputEl.addClass(cls);
          text
            .setPlaceholder(placeholder)
            .setValue(row[key])
            .onChange(async (val) => {
              row[key] = val;
              await syncHeaderRows();
            });
          if (focusName && key === "name") text.inputEl.focus();
        });
      };
      bindInput("name", "aod-header-name", t("settings.rule.customHeaders.namePlaceholder"));
      bindInput(
        "value",
        "aod-header-value",
        t("settings.rule.customHeaders.valuePlaceholder"),
        true,
      );
      rowSetting.addExtraButton((btn) =>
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

    return [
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
          for (const row of headerRows) renderHeaderRow(row, false);
          return () => {
            if (headersListEl === listEl) headersListEl = null;
          };
        },
      },
    ];
  }

  private buildRuleGroup(
    rule: FolderRule,
    index: number,
    totalRules: number,
  ): SettingDefinitionGroup {
    const ruleId = rule.id;
    const descriptor = getProviderDescriptor(rule);
    const initialFolder = rule.localFolder;
    const isExpanded = this.expandedRuleIds.has(ruleId);
    const groupHeading = index === 0 ? t("settings.section.rules") : undefined;
    const items: SettingGroupItem[] = [
      this.buildRuleHeaderItem(rule, index, totalRules),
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

    const enabledSpec: RuleFieldSpec<FolderRule> = {
      kind: "toggle",
      key: "enabled",
      name: () => t("settings.rule.enabled"),
      redisplay: true,
    };
    const folderSpec: RuleFieldSpec<FolderRule> = {
      kind: "text",
      key: "localFolder",
      name: () => t("settings.rule.localFolder.name"),
      desc: () => t("settings.rule.localFolder.desc"),
      placeholder: "_ignore/assets / ./assets",
      transform: normalizeFolder,
      mappingField: true,
      required: true,
      cls: "aod-local-folder-setting",
      isInvalid: (r) => parseRuleFolder(r.localFolder) === null,
      onBlur: (normalized) => {
        if (normalized !== initialFolder) this.update();
      },
    };

    items.push(
      {
        id: `${ruleId}-enabled`,
        name: enabledSpec.name(),
        render: (s) =>
          this.renderRuleField(s, this.getLiveRule(ruleId) ?? rule, enabledSpec),
      },
      {
        id: `${ruleId}-warning`,
        name: enabledSpec.name(),
        searchable: false,
        render: (setting: Setting) => {
          const host = setting.settingEl;
          host.empty();
          host.addClass("aod-setting-def-host", "aod-warning-host");
          const box = host.createDiv({ cls: "aod-warning-box" });
          this.getRuleUi(ruleId).warning = { host, box };
          this.syncRuleWarning(this.getLiveRule(ruleId) ?? rule);
          return () => {
            const refs = this.ruleUi.get(ruleId);
            if (refs?.warning?.box === box) {
              refs.warning = undefined;
              this.cleanupRuleUiIfEmpty(ruleId);
            }
          };
        },
      },
      {
        id: `${ruleId}-localFolder`,
        name: folderSpec.name(),
        desc: folderSpec.desc?.(),
        render: (s) =>
          this.renderRuleField(s, this.getLiveRule(ruleId) ?? rule, folderSpec),
      },
      {
        id: `${ruleId}-provider`,
        name: t("settings.rule.provider.name"),
        render: (setting: Setting) => {
          const live = this.getLiveRule(ruleId) ?? rule;
          setting
            .setName(t("settings.rule.provider.name"))
            .addDropdown((dropdown) => {
              for (const [id, desc] of Object.entries(PROVIDER_DESCRIPTORS)) {
                dropdown.addOption(id, desc.label());
              }
              dropdown.setValue(live.provider).onChange(async (val) => {
                if (!isSupportedProviderId(val)) return;
                const idx = this.plugin.settings.rules.findIndex(
                  (r) => r.id === ruleId,
                );
                if (idx >= 0 && this.plugin.settings.rules[idx].provider !== val) {
                  const curr = this.plugin.settings.rules[idx];
                  this.plugin.settings.rules[idx] = createDefaultRule(
                    val,
                    curr.id,
                    curr,
                  );
                  await this.plugin.saveSettings();
                  this.update();
                  this.syncAllRuleWarnings();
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
          return this.renderRuleField(setting, live, field, rule.provider);
        },
      });
    }

    items.push(...this.buildCustomHeaderItems(rule), {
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
                  const res = await this.plugin.actions.testRuleConnection(live);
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
                const pending = this.plugin.uploader.countPendingForRule(ruleId);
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
                this.plugin.settings.rules = this.plugin.settings.rules.filter(
                  (r) => r.id !== ruleId,
                );
                await this.plugin.saveSettings();
                this.update();
              }),
          );
      },
    });

    return {
      type: "group",
      id: `rule-${ruleId}`,
      heading: groupHeading,
      cls: "aod-rule-group is-expanded",
      items,
    };
  }
}
