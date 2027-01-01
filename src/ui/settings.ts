import {
  App,
  Notice,
  PluginSettingTab,
  Setting,
  type SettingDefinitionItem,
  type SettingGroupItem,
} from "obsidian";
import { formatBytes, normalizeExtension } from "../core/rules";
import {
  createDefaultRule,
  DEFAULT_EXTENSIONS,
  DIRECT_LINK_CATEGORIES,
  generateRuleId,
  GLOBAL_SETTING_SPECS,
  NUMERIC_SETTINGS,
  type GlobalSettingSpec,
  type NumericSettingKey,
} from "../core/settings";
import { getCacheUsage } from "../download";
import { t, tn } from "../i18n";
import type AttachmentsOnDemandPlugin from "../main";
import { RuleSettingsController } from "./rule-settings";

export class AttachmentsOnDemandSettingTab extends PluginSettingTab {
  private readonly plugin: AttachmentsOnDemandPlugin;
  private readonly ruleSettings: RuleSettingsController;

  constructor(app: App, plugin: AttachmentsOnDemandPlugin) {
    super(app, plugin);
    this.plugin = plugin;
    this.ruleSettings = new RuleSettingsController(app, plugin, () =>
      this.update(),
    );
  }

  hide(): void {
    super.hide();
    this.ruleSettings.resetExpanded();
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    const ruleGroups = this.ruleSettings.buildRuleGroups();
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
          setting.settingEl.addClass(
            "aod-setting-def-host",
            "aod-warning-host",
          );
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
            const usedIds = new Set(
              this.plugin.settings.rules.map((r) => r.id),
            );
            const newRule = createDefaultRule(
              "webdav",
              generateRuleId(usedIds),
            );
            this.plugin.settings.rules.push(newRule);
            this.ruleSettings.expandRule(newRule.id);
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
    if (spec.kind !== "numeric") {
      setting.setName(spec.name()).setDesc(spec.desc());
    }

    if (spec.kind === "extensions") {
      setting.addTextArea((text) => {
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

    if (spec.kind === "directLinkCategories") {
      setting.setClass("aod-direct-link-setting");
      const listEl = setting.controlEl.createDiv({ cls: "aod-category-chips" });
      for (const category of DIRECT_LINK_CATEGORIES) {
        const label = listEl.createEl("label", { cls: "aod-category-chip" });
        const checkbox = label.createEl("input", { type: "checkbox" });
        checkbox.checked = this.plugin.settings.directLinkCategories.includes(
          category.id,
        );
        label.createSpan({ text: category.label() });
        checkbox.addEventListener("change", () => {
          const next = new Set(this.plugin.settings.directLinkCategories);
          if (checkbox.checked) next.add(category.id);
          else next.delete(category.id);
          this.plugin.settings.directLinkCategories =
            DIRECT_LINK_CATEGORIES.map((c) => c.id).filter((id) =>
              next.has(id),
            );
          void this.plugin.saveSettings();
        });
      }
      return;
    }

    if (spec.kind === "retryFailed") {
      setting.addButton((btn) =>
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
      setting.addToggle((toggle) =>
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

    this.configureNumericInput(
      setting,
      spec.name(),
      desc,
      key,
      spec.emptyValue,
    );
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
            if (trimmed === "") {
              if (emptyValue !== undefined) {
                this.plugin.settings[key] = emptyValue;
                await this.plugin.saveSettings();
              }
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
}
