import {
  App,
  ExtraButtonComponent,
  Notice,
  PluginSettingTab,
  SecretComponent,
  Setting,
} from "obsidian";
import { getCacheUsage } from "../download";
import {
  normalizeBaseUrl,
  normalizeExtension,
  normalizeFolder,
  normalizeS3Bucket,
  normalizeS3Prefix,
} from "../rules";
import type AttachmentsOnDemandPlugin from "../main";
import type {
  AttachmentsOnDemandSettings,
  FolderRule,
  RemoteProviderId,
  S3Rule,
  WebDavRule,
} from "../types";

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
  maxUploadSizeMB: 100,
  overwriteExisting: false,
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

function sanitizeRule(
  raw: Record<string, unknown>,
  idx: number,
): FolderRule | null {
  if (raw.provider !== "webdav" && raw.provider !== "s3") {
    return null;
  }

  const id = typeof raw.id === "string" && raw.id ? raw.id : `rule-${idx + 1}`;
  const localFolder =
    typeof raw.localFolder === "string"
      ? normalizeFolder(raw.localFolder)
      : "";
  const enabled = raw.enabled !== false;
  const autoUpload = raw.autoUpload !== false;
  const customHeaders = sanitizeCustomHeaders(raw.customHeaders);

  if (raw.provider === "s3") {
    const endpoint =
      typeof raw.endpoint === "string"
        ? normalizeBaseUrl(raw.endpoint) || raw.endpoint.trim()
        : "";
    const region =
      typeof raw.region === "string" ? raw.region.trim() : "us-east-1";
    const bucket =
      typeof raw.bucket === "string" ? normalizeS3Bucket(raw.bucket) : "";
    const prefix =
      typeof raw.prefix === "string" ? normalizeS3Prefix(raw.prefix) : "";
    const accessKeyId =
      typeof raw.accessKeyId === "string" ? raw.accessKeyId.trim() : "";
    const secretAccessKeySecretId =
      typeof raw.secretAccessKeySecretId === "string"
        ? raw.secretAccessKeySecretId.trim()
        : "";
    const sessionTokenSecretId =
      typeof raw.sessionTokenSecretId === "string"
        ? raw.sessionTokenSecretId.trim()
        : "";
    const pathStyle =
      typeof raw.pathStyle === "boolean" ? raw.pathStyle : true;

    const s3Rule: S3Rule = {
      id,
      provider: "s3",
      localFolder,
      enabled,
      autoUpload,
      endpoint,
      region,
      bucket,
      prefix,
      accessKeyId,
      secretAccessKeySecretId,
      sessionTokenSecretId,
      pathStyle,
      customHeaders,
    };
    return s3Rule;
  }

  const webDavRule: WebDavRule = {
    id,
    provider: "webdav",
    localFolder,
    remoteBaseUrl:
      typeof raw.remoteBaseUrl === "string"
        ? normalizeBaseUrl(raw.remoteBaseUrl) || raw.remoteBaseUrl.trim()
        : "",
    enabled,
    autoUpload,
    useBasicAuth: Boolean(raw.useBasicAuth),
    username: typeof raw.username === "string" ? raw.username : "",
    passwordSecretId:
      typeof raw.passwordSecretId === "string"
        ? raw.passwordSecretId.trim()
        : "",
    customHeaders,
  };
  return webDavRule;
}

export function sanitizeSettings(
  raw: Partial<AttachmentsOnDemandSettings> | Record<string, unknown> | null | undefined,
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
    ? (merged.rules as unknown[])
        .filter((r): r is Record<string, unknown> =>
          Boolean(r && typeof r === "object" && !Array.isArray(r)),
        )
        .map((r, idx) => sanitizeRule(r, idx))
        .filter((r): r is FolderRule => r !== null)
    : [];

  return {
    rules,
    extensions,
    chunkSizeMB: clampInt(merged.chunkSizeMB, 4, 1, 32),
    chunkConcurrency: clampInt(merged.chunkConcurrency, 3, 1, 8),
    maxConcurrentFiles: clampInt(merged.maxConcurrentFiles, 4, 1, 12),
    maxNonRangeFallbackMB: clampInt(merged.maxNonRangeFallbackMB, 32, 1, 256),
    maxLocalCacheMB: clampInt(merged.maxLocalCacheMB, 0, 0, 102400),
    maxUploadSizeMB: clampInt(merged.maxUploadSizeMB, 100, 1, 512),
    overwriteExisting: Boolean(merged.overwriteExisting),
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

function switchRuleProvider(
  rule: FolderRule,
  nextProvider: RemoteProviderId,
): FolderRule {
  if (rule.provider === nextProvider) return rule;
  if (nextProvider === "s3") {
    return {
      id: rule.id,
      provider: "s3",
      localFolder: rule.localFolder,
      enabled: rule.enabled,
      autoUpload: rule.autoUpload !== false,
      endpoint: "",
      region: "us-east-1",
      bucket: "",
      prefix: "",
      accessKeyId: "",
      secretAccessKeySecretId: "",
      sessionTokenSecretId: "",
      pathStyle: true,
      customHeaders: { ...rule.customHeaders },
    };
  }
  return {
    id: rule.id,
    provider: "webdav",
    localFolder: rule.localFolder,
    remoteBaseUrl: "",
    enabled: rule.enabled,
    autoUpload: rule.autoUpload !== false,
    useBasicAuth: false,
    username: "",
    passwordSecretId: "",
    customHeaders: { ...rule.customHeaders },
  };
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
      "Important: Exclude all configured rule folders from your sync plugins so hydrated files are never uploaded back.",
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
              provider: "webdav",
              localFolder: "_ignore/assets",
              remoteBaseUrl: "",
              enabled: true,
              autoUpload: true,
              useBasicAuth: false,
              username: "",
              passwordSecretId: "",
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

    containerEl.createEl("h3", { text: "Storage & Transfers" });

    const usage = getCacheUsage(
      this.app.vault,
      this.plugin.settings.rules,
      this.plugin.settings.extensions,
      this.plugin.secrets,
      (p) => this.plugin.uploader.isPathPending(p),
      this.plugin.hydrator.getManagedEntries(),
    );

    new Setting(containerEl)
      .setName("Max local cache size (MiB)")
      .setDesc(
        `Soft cap across managed cache files in enabled rule folders (0 = unlimited). Excess LRU files are dehydrated back to 0-byte placeholders; unmanaged local-only files and files currently in use are not evicted. Currently using ${formatBytes(usage.totalBytes)} across ${usage.hydratedFiles} file(s).`,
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
        "Run a quiet placeholder update once after Obsidian loads (0 = disabled; takes effect on next startup). Non-empty local-only files are not removed by this startup update.",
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
        "Comma-separated file extensions (without dots) eligible for remote placeholder updates and on-demand hydration.",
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
      .setDesc(
        "Global maximum number of files hydrating or uploading simultaneously (1–12).",
      )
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
      .setName("Max upload file size (MiB)")
      .setDesc(
        "Maximum size of a single local file uploaded automatically (1–512 MiB). Files above this limit remain local and protected.",
      )
      .addText((text) =>
        text
          .setValue(String(this.plugin.settings.maxUploadSizeMB))
          .onChange(async (value) => {
            const parsed = Number(value.trim());
            if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 512) {
              this.plugin.settings.maxUploadSizeMB = Math.round(parsed);
              await this.plugin.saveSettings();
            }
          }),
      );

    new Setting(containerEl)
      .setName("Overwrite existing remote files")
      .setDesc(
        "When disabled (default), remote name collisions automatically rename the local file with a millisecond timestamp (e.g. photo_20261222175537123.png), update note links, and restore a 0-byte placeholder at the original path.",
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.overwriteExisting)
          .onChange(async (value) => {
            this.plugin.settings.overwriteExisting = value;
            await this.plugin.saveSettings();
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
      .setDesc(
        "Minimum wait before a failed placeholder can be retried on next view.",
      )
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
      .setDesc("Log hydration and remote scan details to the developer console.")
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
          new Notice(
            count > 0
              ? `Cleared ${count} failed hydration ${count === 1 ? "cooldown" : "cooldowns"}.`
              : "No failed hydrations to clear.",
          );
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
    const providerTag = rule.provider === "s3" ? "[S3]" : "[WebDAV]";
    const titleEl = header.createSpan({
      text: `${providerTag} ${rule.localFolder || `Rule #${index + 1}`}`,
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
            titleEl.setText(
              `${providerTag} ${normalized || `Rule #${index + 1}`}`,
            );
            await this.updateRule(ruleId, (r) => {
              r.localFolder = normalized;
            });
          }),
      );

    new Setting(card)
      .setName("Auto-upload new files")
      .setDesc(
        "Automatically upload newly added or moved non-empty attachments in this folder.",
      )
      .addToggle((toggle) =>
        toggle.setValue(rule.autoUpload !== false).onChange(async (val) => {
          await this.updateRule(ruleId, (r) => {
            r.autoUpload = val;
          });
        }),
      );

    new Setting(card)
      .setName("Storage provider")
      .setDesc("Choose a storage provider.")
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
              this.plugin.settings.rules[idx] = switchRuleProvider(
                this.plugin.settings.rules[idx],
                nextProvider,
              );
              await this.plugin.saveSettings();
              this.display();
            }
          }),
      );

    if (rule.provider === "s3") {
      this.renderS3Fields(card, rule);
    } else {
      this.renderWebDavFields(card, rule);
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
            .setPlaceholder("Header name")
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

  private renderWebDavFields(card: HTMLElement, rule: WebDavRule): void {
    const ruleId = rule.id;

    new Setting(card)
      .setName("Remote base URL")
      .setDesc("WebDAV base URL mapped to the local folder.")
      .addText((text) => {
        text
          .setPlaceholder("https://example.com/dav/assets")
          .setValue(rule.remoteBaseUrl)
          .onChange(async (val) => {
            await this.updateRule(ruleId, (r) => {
              if (r.provider === "webdav") {
                r.remoteBaseUrl = val.trim().replace(/\/+$/, "");
              }
            });
          });
        text.inputEl.style.width = "100%";
      });

    new Setting(card)
      .setName("Basic Auth")
      .setDesc(
        "Send HTTP Basic Auth credentials (can be combined with custom headers).",
      )
      .addToggle((toggle) =>
        toggle.setValue(rule.useBasicAuth).onChange(async (val) => {
          await this.updateRule(ruleId, (r) => {
            if (r.provider === "webdav") {
              r.useBasicAuth = val;
            }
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
              if (r.provider === "webdav") {
                r.username = val;
              }
            });
          }),
      );
      new Setting(card)
        .setName("Password")
        .setDesc("Stored in Obsidian SecretStorage (never saved to data.json).")
        .addComponent((el) =>
          new SecretComponent(this.app, el)
            .setValue(rule.passwordSecretId ?? "")
            .onChange(async (val) => {
              await this.updateRule(ruleId, (r) => {
                if (r.provider === "webdav") {
                  r.passwordSecretId = (val ?? "").trim();
                }
              });
            }),
        );
    }
  }

  private renderS3Fields(card: HTMLElement, rule: S3Rule): void {
    const ruleId = rule.id;

    new Setting(card)
      .setName("Endpoint URL")
      .setDesc(
        "Endpoint URL of the S3-compatible service.",
      )
      .addText((text) => {
        text
          .setPlaceholder("https://s3.us-east-1.amazonaws.com")
          .setValue(rule.endpoint)
          .onChange(async (val) => {
            await this.updateRule(ruleId, (r) => {
              if (r.provider === "s3") {
                r.endpoint = val.trim().replace(/\/+$/, "");
              }
            });
          });
        text.inputEl.style.width = "100%";
      });

    new Setting(card)
      .setName("Region")
      .setDesc("Region required by the provider (for example, us-east-1 or auto).")
      .addText((text) =>
        text
          .setPlaceholder("us-east-1")
          .setValue(rule.region)
          .onChange(async (val) => {
            await this.updateRule(ruleId, (r) => {
              if (r.provider === "s3") {
                r.region = val.trim();
              }
            });
          }),
      );

    new Setting(card)
      .setName("Bucket")
      .setDesc("S3 bucket name.")
      .addText((text) =>
        text
          .setPlaceholder("my-attachments")
          .setValue(rule.bucket)
          .onChange(async (val) => {
            await this.updateRule(ruleId, (r) => {
              if (r.provider === "s3") {
                r.bucket = normalizeS3Bucket(val);
              }
            });
          }),
      );

    new Setting(card)
      .setName("Prefix (optional)")
      .setDesc(
        "Optional key prefix inside the bucket mapped to the local folder (leave empty for bucket root).",
      )
      .addText((text) =>
        text
          .setPlaceholder("vault/assets")
          .setValue(rule.prefix)
          .onChange(async (val) => {
            await this.updateRule(ruleId, (r) => {
              if (r.provider === "s3") {
                r.prefix = normalizeS3Prefix(val);
              }
            });
          }),
      );

    new Setting(card)
      .setName("Access Key ID")
      .setDesc(
        "Credentials with list, object read, and (if auto-upload is enabled) object write permissions.",
      )
      .addText((text) =>
        text
          .setPlaceholder("AKIA...")
          .setValue(rule.accessKeyId)
          .onChange(async (val) => {
            await this.updateRule(ruleId, (r) => {
              if (r.provider === "s3") {
                r.accessKeyId = val.trim();
              }
            });
          }),
      );

    new Setting(card)
      .setName("Secret Access Key")
      .setDesc("Stored in Obsidian SecretStorage (never saved to data.json).")
      .addComponent((el) =>
        new SecretComponent(this.app, el)
          .setValue(rule.secretAccessKeySecretId)
          .onChange(async (val) => {
            await this.updateRule(ruleId, (r) => {
              if (r.provider === "s3") {
                r.secretAccessKeySecretId = (val ?? "").trim();
              }
            });
          }),
      );

    new Setting(card)
      .setName("Session Token (optional)")
      .setDesc(
        "Optional temporary STS session token stored in Obsidian SecretStorage.",
      )
      .addComponent((el) =>
        new SecretComponent(this.app, el)
          .setValue(rule.sessionTokenSecretId ?? "")
          .onChange(async (val) => {
            await this.updateRule(ruleId, (r) => {
              if (r.provider === "s3") {
                r.sessionTokenSecretId = (val ?? "").trim();
              }
            });
          }),
      );

    new Setting(card)
      .setName("Path-style addressing")
      .setDesc(
        "Use endpoint/bucket/key instead of bucket.endpoint/key. Enable if your provider requires path-style addressing.",
      )
      .addToggle((toggle) =>
        toggle.setValue(rule.pathStyle).onChange(async (val) => {
          await this.updateRule(ruleId, (r) => {
            if (r.provider === "s3") {
              r.pathStyle = val;
            }
          });
        }),
      );
  }
}
