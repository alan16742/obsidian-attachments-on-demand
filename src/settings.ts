import {
  App,
  ExtraButtonComponent,
  Notice,
  PluginSettingTab,
  Setting,
} from "obsidian";
import {
  normalizeBaseUrl,
  normalizeExtension,
  normalizeFolder,
} from "./placeholder";
import { getCacheUsage } from "./webdav";
import type AttachmentsOnDemandPlugin from "./main";
import type { AttachmentsOnDemandSettings, FolderRule } from "./types";

export const DEFAULT_EXTENSIONS = [
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
  "bmp",
  "avif",
  "ico",
  "mp3",
  "m4a",
  "flac",
  "wav",
  "ogg",
  "opus",
  "aac",
  "mp4",
  "webm",
  "mov",
  "mkv",
  "pdf",
];

export const DEFAULT_SETTINGS: AttachmentsOnDemandSettings = {
  rules: [],
  extensions: [...DEFAULT_EXTENSIONS],
  chunkSizeMB: 4,
  chunkConcurrency: 3,
  maxConcurrentFiles: 4,
  maxNonRangeFallbackMB: 32,
  maxLocalCacheMB: 0,
  autoUpdateDelaySeconds: 10,
  failureCooldownSeconds: 15,
  showErrorNotices: true,
  debugLogging: false,
};

function clampInt(
  val: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function sanitizeCustomHeaders(raw: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return result;
  }
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim();
    if (!key) continue;
    if (typeof v === "string") {
      result[key] = v;
    }
  }
  return result;
}

export function sanitizeSettings(
  raw: Partial<AttachmentsOnDemandSettings> | null | undefined,
): AttachmentsOnDemandSettings {
  const merged = Object.assign({}, DEFAULT_SETTINGS, raw ?? {});

  const extensions = Array.isArray(merged.extensions)
    ? Array.from(
        new Set(
          merged.extensions
            .map((e) => normalizeExtension(String(e)))
            .filter(Boolean),
        ),
      )
    : [...DEFAULT_EXTENSIONS];

  const rules: FolderRule[] = Array.isArray(merged.rules)
    ? merged.rules
        .filter((r): r is FolderRule => Boolean(r && typeof r === "object"))
        .map((r, idx) => ({
          id: typeof r.id === "string" && r.id ? r.id : `rule-${idx + 1}`,
          localFolder:
            typeof r.localFolder === "string"
              ? normalizeFolder(r.localFolder)
              : "",
          remoteBaseUrl:
            typeof r.remoteBaseUrl === "string"
              ? normalizeBaseUrl(r.remoteBaseUrl) || r.remoteBaseUrl.trim()
              : "",
          enabled: r.enabled !== false,
          useBasicAuth: Boolean(r.useBasicAuth),
          username: typeof r.username === "string" ? r.username : "",
          password: typeof r.password === "string" ? r.password : "",
          customHeaders: sanitizeCustomHeaders(r.customHeaders),
        }))
    : [];

  return {
    rules,
    extensions,
    chunkSizeMB: clampInt(merged.chunkSizeMB, 4, 1, 32),
    chunkConcurrency: clampInt(merged.chunkConcurrency, 3, 1, 8),
    maxConcurrentFiles: clampInt(merged.maxConcurrentFiles, 4, 1, 12),
    maxNonRangeFallbackMB: clampInt(merged.maxNonRangeFallbackMB, 32, 1, 256),
    maxLocalCacheMB: clampInt(merged.maxLocalCacheMB, 0, 0, 102400),
    autoUpdateDelaySeconds: clampInt(
      merged.autoUpdateDelaySeconds,
      10,
      0,
      3600,
    ),
    failureCooldownSeconds: clampInt(merged.failureCooldownSeconds, 15, 0, 600),
    showErrorNotices: Boolean(merged.showErrorNotices),
    debugLogging: Boolean(merged.debugLogging),
  };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / 1024 / 1024).toFixed(2)} MiB`;
  }
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GiB`;
}

export class AttachmentsOnDemandSettingTab extends PluginSettingTab {
  private readonly plugin: AttachmentsOnDemandPlugin;

  constructor(app: App, plugin: AttachmentsOnDemandPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    const warn = containerEl.createDiv({ cls: "aod-warning-box" });
    warn.setText(
      "Important: This plugin operates strictly one-way (cloud -> local). " +
        "0-byte files inside configured rule folders are hydrated on demand by mapping their relative path to the rule's remote base URL. " +
        "Exclude all rule folders in your sync plugins (e.g. Sync Engine, fast-note-sync) so hydrated files are never uploaded back.",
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
            this.plugin.settings.rules.push({
              id: `rule-${Date.now()}`,
              localFolder: "_ignore/assets",
              remoteBaseUrl: "",
              enabled: true,
              useBasicAuth: false,
              username: "",
              password: "",
              customHeaders: {},
            });
            await this.plugin.saveSettings();
            this.display();
          }),
      )
      .addButton((btn) =>
        btn.setButtonText("Update all placeholders").onClick(async () => {
          btn.setDisabled(true);
          try {
            await this.plugin.updateAllPlaceholders();
          } finally {
            btn.setDisabled(false);
          }
        }),
      );

    containerEl.createEl("h3", { text: "Storage, Sync & Downloads" });

    const usage = getCacheUsage(
      this.app.vault,
      this.plugin.settings.rules,
      this.plugin.settings.extensions,
    );

    new Setting(containerEl)
      .setName("Max local cache size (MiB)")
      .setDesc(
        `Shared across all enabled rule folders (0 = unlimited). When exceeded after hydration, least-recently-used files are dehydrated back to 0-byte placeholders. Currently using ${formatBytes(usage.totalBytes)} across ${usage.hydratedFiles} hydrated file(s).`,
      )
      .addText((text) =>
        text
          .setPlaceholder("0")
          .setValue(String(this.plugin.settings.maxLocalCacheMB))
          .onChange(async (value) => {
            const trimmed = value.trim();
            if (trimmed === "") {
              this.plugin.settings.maxLocalCacheMB = 0;
              await this.plugin.saveSettings();
              return;
            }
            const parsed = Number(trimmed);
            if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 102400) {
              this.plugin.settings.maxLocalCacheMB = Math.round(parsed);
              await this.plugin.saveSettings();
            }
          }),
      )
      .addButton((btn) =>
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

    new Setting(containerEl)
      .setName("Startup auto-update delay (seconds)")
      .setDesc(
        'Automatically run "Update all placeholders" once after Obsidian finishes loading (0 = disabled; takes effect on next startup).',
      )
      .addText((text) =>
        text
          .setPlaceholder("10")
          .setValue(String(this.plugin.settings.autoUpdateDelaySeconds))
          .onChange(async (value) => {
            const trimmed = value.trim();
            if (trimmed === "") {
              this.plugin.settings.autoUpdateDelaySeconds = 0;
              await this.plugin.saveSettings();
              return;
            }
            const parsed = Number(trimmed);
            if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 3600) {
              this.plugin.settings.autoUpdateDelaySeconds = Math.round(parsed);
              await this.plugin.saveSettings();
            }
          }),
      );

    new Setting(containerEl)
      .setName("Allowed extensions")
      .setDesc(
        "Comma-separated file extensions (without dots) eligible for WebDAV placeholder updates and on-demand hydration.",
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

    new Setting(containerEl)
      .setName("Range chunk size (MiB)")
      .setDesc("Size of each HTTP Range chunk for large files (1–32 MiB).")
      .addText((text) =>
        text
          .setValue(String(this.plugin.settings.chunkSizeMB))
          .onChange(async (value) => {
            const parsed = Number(value.trim());
            if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 32) {
              this.plugin.settings.chunkSizeMB = Math.round(parsed);
              await this.plugin.saveSettings();
            }
          }),
      );

    new Setting(containerEl)
      .setName("Chunk concurrency per file")
      .setDesc("Concurrent HTTP Range requests when streaming a large file (1–8).")
      .addText((text) =>
        text
          .setValue(String(this.plugin.settings.chunkConcurrency))
          .onChange(async (value) => {
            const parsed = Number(value.trim());
            if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 8) {
              this.plugin.settings.chunkConcurrency = Math.round(parsed);
              await this.plugin.saveSettings();
            }
          }),
      );

    new Setting(containerEl)
      .setName("Max concurrent files")
      .setDesc("Global maximum number of files hydrating simultaneously (1–12).")
      .addText((text) =>
        text
          .setValue(String(this.plugin.settings.maxConcurrentFiles))
          .onChange(async (value) => {
            const parsed = Number(value.trim());
            if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 12) {
              this.plugin.settings.maxConcurrentFiles = Math.round(parsed);
              await this.plugin.saveSettings();
            }
          }),
      );

    new Setting(containerEl)
      .setName("Non-Range fallback limit (MiB)")
      .setDesc(
        "Maximum file size accepted if a server ignores Range and returns HTTP 200 with the full body.",
      )
      .addText((text) =>
        text
          .setValue(String(this.plugin.settings.maxNonRangeFallbackMB))
          .onChange(async (value) => {
            const parsed = Number(value.trim());
            if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 256) {
              this.plugin.settings.maxNonRangeFallbackMB = Math.round(parsed);
              await this.plugin.saveSettings();
            }
          }),
      );

    new Setting(containerEl)
      .setName("Failure retry cooldown (seconds)")
      .setDesc("Wait time before automatically retrying a failed placeholder.")
      .addText((text) =>
        text
          .setValue(String(this.plugin.settings.failureCooldownSeconds))
          .onChange(async (value) => {
            const parsed = Number(value.trim());
            if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 600) {
              this.plugin.settings.failureCooldownSeconds = Math.round(parsed);
              await this.plugin.saveSettings();
            }
          }),
      );

    containerEl.createEl("h3", { text: "Diagnostics" });

    new Setting(containerEl)
      .setName("Show error notices")
      .setDesc("Display a notice when hydration or startup auto-update fails.")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.showErrorNotices)
          .onChange(async (value) => {
            this.plugin.settings.showErrorNotices = value;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Debug logging")
      .setDesc("Log hydration and WebDAV scan details to the developer console.")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.debugLogging)
          .onChange(async (value) => {
            this.plugin.settings.debugLogging = value;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Retry failed hydrations")
      .setDesc("Clear failure cooldowns so failed placeholders retry immediately.")
      .addButton((btn) =>
        btn.setButtonText("Clear failure cooldowns").onClick(() => {
          const count = this.plugin.hydrator.retryFailed();
          new Notice(`Cleared ${count} failed hydration cooldown(s).`);
        }),
      );
  }

  private getLiveRule(ruleId: string): FolderRule | undefined {
    return this.plugin.settings.rules.find((r) => r.id === ruleId);
  }

  private async updateRule(
    ruleId: string,
    mutate: (rule: FolderRule) => void,
  ): Promise<void> {
    const target = this.getLiveRule(ruleId);
    if (!target) return;
    mutate(target);
    await this.plugin.saveSettings();
  }

  private renderRuleCard(
    containerEl: HTMLElement,
    rule: FolderRule,
    index: number,
  ): void {
    const ruleId = rule.id;
    const card = containerEl.createDiv({ cls: "aod-rule-card" });
    const header = card.createDiv({ cls: "aod-rule-header" });
    const titleEl = header.createSpan({
      text: rule.localFolder || `Rule #${index + 1}`,
    });
    new ExtraButtonComponent(header)
      .setIcon("trash-2")
      .setTooltip("Remove rule")
      .onClick(async () => {
        this.plugin.settings.rules = this.plugin.settings.rules.filter(
          (r) => r.id !== ruleId,
        );
        await this.plugin.saveSettings();
        this.display();
      });

    new Setting(card)
      .setName("Enabled")
      .addToggle((toggle) =>
        toggle.setValue(rule.enabled).onChange(async (val) => {
          await this.updateRule(ruleId, (r) => {
            r.enabled = val;
          });
        }),
      );

    new Setting(card)
      .setName("Local folder")
      .setDesc("Vault-relative folder where 0-byte placeholders live.")
      .addText((text) =>
        text
          .setPlaceholder("_ignore/assets")
          .setValue(rule.localFolder)
          .onChange(async (val) => {
            const normalized = normalizeFolder(val);
            titleEl.setText(normalized || `Rule #${index + 1}`);
            await this.updateRule(ruleId, (r) => {
              r.localFolder = normalized;
            });
          }),
      );

    new Setting(card)
      .setName("Remote base URL")
      .setDesc("WebDAV/HTTP base URL mapped to the local folder.")
      .addText((text) => {
        text
          .setPlaceholder("https://example.com/dav/assets")
          .setValue(rule.remoteBaseUrl)
          .onChange(async (val) => {
            await this.updateRule(ruleId, (r) => {
              r.remoteBaseUrl = val.trim().replace(/\/+$/, "");
            });
          });
        text.inputEl.style.width = "100%";
      });

    new Setting(card)
      .setName("Basic Auth")
      .setDesc("Send HTTP Basic Auth credentials (can be combined with custom headers).")
      .addToggle((toggle) =>
        toggle.setValue(rule.useBasicAuth).onChange(async (val) => {
          await this.updateRule(ruleId, (r) => {
            r.useBasicAuth = val;
          });
          this.display();
        }),
      );

    if (rule.useBasicAuth) {
      new Setting(card).setName("Username").addText((text) =>
        text
          .setPlaceholder("username")
          .setValue(rule.username ?? "")
          .onChange(async (val) => {
            await this.updateRule(ruleId, (r) => {
              r.username = val;
            });
          }),
      );
      new Setting(card).setName("Password").addText((text) => {
        text.inputEl.type = "password";
        text
          .setPlaceholder("password")
          .setValue(rule.password ?? "")
          .onChange(async (val) => {
            await this.updateRule(ruleId, (r) => {
              r.password = val;
            });
          });
      });
    }

    const headerRows: Array<{ name: string; value: string }> = Object.entries(
      rule.customHeaders ?? {},
    ).map(([name, value]) => ({ name, value }));

    const syncHeaderRows = async (): Promise<void> => {
      const next: Record<string, string> = {};
      for (const row of headerRows) {
        const key = row.name.trim();
        if (key) {
          next[key] = row.value;
        }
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
      let nameInputEl: HTMLInputElement | null = null;
      rowSetting
        .addText((text) => {
          nameInputEl = text.inputEl;
          text.inputEl.addClass("aod-header-name");
          text
            .setPlaceholder("CF-Access-Client-Id")
            .setValue(row.name)
            .onChange(async (val) => {
              row.name = val;
              await syncHeaderRows();
            });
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
              if (idx >= 0) {
                headerRows.splice(idx, 1);
              }
              rowSetting.settingEl.remove();
              await syncHeaderRows();
            }),
        );
      if (focusName && nameInputEl) {
        (nameInputEl as HTMLInputElement).focus();
      }
    };

    new Setting(card)
      .setName("Custom headers")
      .setDesc(
        "Optional extra HTTP headers sent with every request (e.g. Cloudflare Access tokens).",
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

    new Setting(card)
      .setClass("aod-rule-footer")
      .addButton((btn) =>
        btn
          .setButtonText("Update placeholders")
          .setCta()
          .onClick(async () => {
            const live = this.getLiveRule(ruleId);
            if (!live) return;
            btn.setDisabled(true);
            try {
              await this.plugin.updateRulePlaceholders(live);
            } finally {
              btn.setDisabled(false);
            }
          }),
      )
      .addButton((btn) =>
        btn.setButtonText("Dehydrate").onClick(async () => {
          const live = this.getLiveRule(ruleId);
          if (!live) return;
          btn.setDisabled(true);
          try {
            await this.plugin.dehydrateRule(live);
            this.display();
          } finally {
            btn.setDisabled(false);
          }
        }),
      );
  }
}
