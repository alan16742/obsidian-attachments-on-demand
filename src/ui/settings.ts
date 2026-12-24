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
import type AttachmentsOnDemandPlugin from "../main";
import {
  buildS3BucketBaseUrl,
  formatBytes,
  normalizeBaseUrl,
  normalizeExtension,
  normalizeFolder,
  normalizeS3Bucket,
  normalizeS3Prefix,
} from "../core/rules";
import type {
  AttachmentsOnDemandSettings,
  FolderRule,
  RemoteProviderId,
  S3Rule,
  WebDavRule,
} from "../core/types";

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

const NUMERIC_SETTINGS = {
  chunkSizeMB: { default: 4, min: 1, max: 32 },
  chunkConcurrency: { default: 3, min: 1, max: 8 },
  maxConcurrentFiles: { default: 4, min: 1, max: 12 },
  maxNonRangeFallbackMB: { default: 32, min: 1, max: 256 },
  maxLocalCacheMB: { default: 0, min: 0, max: 102400 },
  maxUploadSizeMB: { default: 100, min: 1, max: 512 },
  autoUpdateDelaySeconds: { default: 10, min: 0, max: 3600 },
  failureCooldownSeconds: { default: 15, min: 0, max: 600 },
} as const;

type NumericSettingKey = keyof typeof NUMERIC_SETTINGS;
type BooleanSettingKey =
  | "allowUpload"
  | "overwriteExisting"
  | "showErrorNotices"
  | "debugLogging";

export const DEFAULT_SETTINGS: AttachmentsOnDemandSettings = {
  rules: [],
  extensions: [...DEFAULT_EXTENSIONS],
  chunkSizeMB: NUMERIC_SETTINGS.chunkSizeMB.default,
  chunkConcurrency: NUMERIC_SETTINGS.chunkConcurrency.default,
  maxConcurrentFiles: NUMERIC_SETTINGS.maxConcurrentFiles.default,
  maxNonRangeFallbackMB: NUMERIC_SETTINGS.maxNonRangeFallbackMB.default,
  maxLocalCacheMB: NUMERIC_SETTINGS.maxLocalCacheMB.default,
  maxUploadSizeMB: NUMERIC_SETTINGS.maxUploadSizeMB.default,
  allowUpload: false,
  overwriteExisting: false,
  autoUpdateDelaySeconds: NUMERIC_SETTINGS.autoUpdateDelaySeconds.default,
  failureCooldownSeconds: NUMERIC_SETTINGS.failureCooldownSeconds.default,
  showErrorNotices: true,
  debugLogging: false,
};

function clampSetting(val: unknown, key: NumericSettingKey): number {
  const { default: fallback, min, max } = NUMERIC_SETTINGS[key];
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function readString(raw: Record<string, unknown>, key: string): string {
  return typeof raw[key] === "string" ? raw[key] : "";
}

function readTrimmed(
  raw: Record<string, unknown>,
  key: string,
  fallback = "",
): string {
  return typeof raw[key] === "string" ? raw[key].trim() : fallback;
}

function readUrl(raw: Record<string, unknown>, key: string): string {
  const trimmed = readTrimmed(raw, key);
  return normalizeBaseUrl(trimmed) || trimmed;
}

function generateRuleId(usedIds?: ReadonlySet<string>): string {
  for (let i = 0; i < 8; i++) {
    const candidate =
      typeof globalThis.crypto?.randomUUID === "function"
        ? `rule-${globalThis.crypto.randomUUID()}`
        : `rule-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    if (!usedIds || !usedIds.has(candidate)) {
      return candidate;
    }
  }
  return `rule-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function sanitizeCustomHeaders(raw: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return result;
  }
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim();
    if (key && typeof v === "string") {
      result[key] = v;
    }
  }
  return result;
}

function createDefaultRule(
  provider: RemoteProviderId,
  id: string,
  base: {
    localFolder?: string;
    enabled?: boolean;
    customHeaders?: Record<string, string>;
  } = {},
): FolderRule {
  const common = {
    id,
    localFolder: base.localFolder ?? "_ignore/assets",
    enabled: base.enabled ?? true,
    customHeaders: base.customHeaders ? { ...base.customHeaders } : {},
  };
  if (provider === "s3") {
    return {
      ...common,
      provider: "s3",
      endpoint: "",
      region: "us-east-1",
      bucket: "",
      prefix: "",
      accessKeyId: "",
      secretAccessKeySecretId: "",
      sessionTokenSecretId: "",
      pathStyle: true,
    };
  }
  return {
    ...common,
    provider: "webdav",
    remoteBaseUrl: "",
    useBasicAuth: false,
    username: "",
    passwordSecretId: "",
  };
}

function sanitizeRule(
  raw: Record<string, unknown>,
  usedIds: Set<string>,
): FolderRule | null {
  if (raw.provider !== "webdav" && raw.provider !== "s3") {
    return null;
  }

  const rawId = readTrimmed(raw, "id");
  const id = rawId && !usedIds.has(rawId) ? rawId : generateRuleId(usedIds);
  usedIds.add(id);

  const common = {
    id,
    localFolder: normalizeFolder(readString(raw, "localFolder")),
    enabled: raw.enabled !== false,
    customHeaders: sanitizeCustomHeaders(raw.customHeaders),
  };

  if (raw.provider === "s3") {
    return {
      ...common,
      provider: "s3",
      endpoint: readUrl(raw, "endpoint"),
      region: readTrimmed(raw, "region", "us-east-1"),
      bucket: normalizeS3Bucket(readString(raw, "bucket")),
      prefix: normalizeS3Prefix(readString(raw, "prefix")),
      accessKeyId: readTrimmed(raw, "accessKeyId"),
      secretAccessKeySecretId: readTrimmed(raw, "secretAccessKeySecretId"),
      sessionTokenSecretId: readTrimmed(raw, "sessionTokenSecretId"),
      pathStyle: typeof raw.pathStyle === "boolean" ? raw.pathStyle : true,
    };
  }

  return {
    ...common,
    provider: "webdav",
    remoteBaseUrl: readUrl(raw, "remoteBaseUrl"),
    useBasicAuth: Boolean(raw.useBasicAuth),
    username: readString(raw, "username"),
    passwordSecretId: readTrimmed(raw, "passwordSecretId"),
  };
}

export function sanitizeSettings(
  raw:
    | Partial<AttachmentsOnDemandSettings>
    | Record<string, unknown>
    | null
    | undefined,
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

  const usedRuleIds = new Set<string>();
  const rules: FolderRule[] = Array.isArray(merged.rules)
    ? (merged.rules as unknown[])
        .filter((r): r is Record<string, unknown> =>
          Boolean(r && typeof r === "object" && !Array.isArray(r)),
        )
        .map((r) => sanitizeRule(r, usedRuleIds))
        .filter((r): r is FolderRule => r !== null)
    : [];

  return {
    rules,
    extensions,
    chunkSizeMB: clampSetting(merged.chunkSizeMB, "chunkSizeMB"),
    chunkConcurrency: clampSetting(merged.chunkConcurrency, "chunkConcurrency"),
    maxConcurrentFiles: clampSetting(
      merged.maxConcurrentFiles,
      "maxConcurrentFiles",
    ),
    maxNonRangeFallbackMB: clampSetting(
      merged.maxNonRangeFallbackMB,
      "maxNonRangeFallbackMB",
    ),
    maxLocalCacheMB: clampSetting(merged.maxLocalCacheMB, "maxLocalCacheMB"),
    maxUploadSizeMB: clampSetting(merged.maxUploadSizeMB, "maxUploadSizeMB"),
    allowUpload: Boolean(merged.allowUpload),
    overwriteExisting: Boolean(merged.overwriteExisting),
    autoUpdateDelaySeconds: clampSetting(
      merged.autoUpdateDelaySeconds,
      "autoUpdateDelaySeconds",
    ),
    failureCooldownSeconds: clampSetting(
      merged.failureCooldownSeconds,
      "failureCooldownSeconds",
    ),
    showErrorNotices: Boolean(merged.showErrorNotices),
    debugLogging: Boolean(merged.debugLogging),
  };
}

function getRuleConfigWarning(
  rule: FolderRule,
  secrets: { getSecret(id: string): string | null },
): string | null {
  const missing: string[] = [];
  if (!normalizeFolder(rule.localFolder)) missing.push("local folder");
  if (rule.provider === "s3") {
    if (!buildS3BucketBaseUrl(rule)) missing.push("valid endpoint & bucket");
    if (!rule.accessKeyId.trim()) missing.push("Access Key ID");
    const secretId = rule.secretAccessKeySecretId.trim();
    if (!secretId || !secrets.getSecret(secretId)) {
      missing.push("Secret Access Key");
    }
    const tokenId = rule.sessionTokenSecretId?.trim() ?? "";
    if (tokenId && !secrets.getSecret(tokenId)) {
      missing.push("Session Token secret");
    }
  } else {
    if (!normalizeBaseUrl(rule.remoteBaseUrl)) missing.push("valid remote URL");
    if (rule.useBasicAuth) {
      const hasUser = Boolean(rule.username?.trim());
      const passId = rule.passwordSecretId?.trim() ?? "";
      if (!hasUser && !passId) {
        missing.push("Basic Auth credentials");
      } else if (passId && !secrets.getSecret(passId)) {
        missing.push("Basic Auth password secret");
      }
    }
  }
  return missing.length > 0
    ? `Incomplete rule: missing ${missing.join(", ")}.`
    : null;
}

export class AttachmentsOnDemandSettingTab extends PluginSettingTab {
  private readonly plugin: AttachmentsOnDemandPlugin;
  private readonly ruleWarningEls = new Map<string, HTMLElement>();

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
        btn.setButtonText("Update all placeholders").onClick(async () => {
          btn.setDisabled(true);
          try {
            await this.plugin.actions.updateAllPlaceholders();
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
      "Startup auto-update delay (seconds)",
      "Run a quiet placeholder update once after Obsidian loads (0 = disabled; takes effect on next startup). Only creates missing 0-byte placeholders and deletes stale 0-byte placeholders; non-empty local files are never deleted.",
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
      "Upload newly added, moved, or renamed non-empty attachments in enabled rule folders, and allow manual uploads, retries, and context-menu remote delete. Disable to pause uploads while keeping queued files protected.",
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

      this.addToggleSetting(
        containerEl,
        "Overwrite existing remote files",
        "When enabled, uploads overwrite existing remote files on name collision and re-upload in-place edits. When disabled (default), collisions rename the local file with a timestamp (e.g. photo_20261222175537123.png), update note links, and restore a 0-byte placeholder at the original path.",
        "overwriteExisting",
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
      "Display a notice when hydration, upload, or a quiet placeholder update fails.",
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
    const warning = getRuleConfigWarning(rule, this.plugin.secrets);
    el.setText(warning ?? "");
    el.style.display = warning ? "" : "none";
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

    const bindRuleAction = (
      btn: {
        setDisabled: (d: boolean) => unknown;
        onClick: (cb: () => Promise<void>) => unknown;
      },
      action: (live: FolderRule) => Promise<void>,
    ): void => {
      btn.onClick(async () => {
        const live = this.getLiveRule(ruleId);
        if (!live?.enabled) return;
        btn.setDisabled(true);
        try {
          await action(live);
        } finally {
          btn.setDisabled(!this.getLiveRule(ruleId)?.enabled);
        }
      });
    };

    new Setting(card)
      .setClass("aod-rule-footer")
      .addButton((btn) => {
        btn
          .setButtonText("Update placeholders")
          .setCta()
          .setDisabled(!rule.enabled);
        bindRuleAction(btn, async (live) => {
          await this.plugin.actions.updateRulePlaceholders(live);
        });
      })
      .addButton((btn) => {
        btn.setButtonText("Dehydrate").setDisabled(!rule.enabled);
        bindRuleAction(btn, async (live) => {
          await this.plugin.actions.dehydrateRule(live);
          this.display();
        });
      });
  }

  private renderWebDavFields(card: HTMLElement, rule: WebDavRule): void {
    this.addRuleTextField(card, rule, "remoteBaseUrl", {
      name: "Remote base URL",
      desc: "WebDAV base URL mapped to the local folder.",
      placeholder: "https://example.com/dav/assets",
      transform: (v) => v.trim().replace(/\/+$/, ""),
      fullWidth: true,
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
    });
    this.addRuleTextField(card, rule, "prefix", {
      name: "Prefix (optional)",
      desc: "Optional key prefix inside the bucket mapped to the local folder (leave empty for bucket root).",
      placeholder: "vault/assets",
      transform: normalizeS3Prefix,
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
