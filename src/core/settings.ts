import { t } from "../i18n";
import {
  getProviderDescriptor,
  hasMissingRuleSecrets,
  isSupportedProviderId,
  PROVIDER_DESCRIPTORS,
} from "../providers/descriptors";
import {
  readString,
  readTrimmed,
  type BaseRuleFields,
} from "../providers/shared/descriptor";
import {
  findShadowingRule,
  normalizeExtension,
  normalizeFolder,
  parseRuleFolder,
} from "./rules";
import type {
  AttachmentsOnDemandSettings,
  FolderRule,
  RemoteProviderId,
} from "./types";

export const DEFAULT_EXTENSIONS = [
  "png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif", "ico",
  "mp3", "m4a", "flac", "wav", "ogg", "opus", "aac",
  "mp4", "webm", "mov", "mkv", "pdf",
];

export const NUMERIC_SETTINGS = {
  chunkSizeMB: { default: 4, min: 1, max: 32 },
  chunkConcurrency: { default: 3, min: 1, max: 8 },
  maxConcurrentFiles: { default: 4, min: 1, max: 12 },
  maxNonRangeFallbackMB: { default: 32, min: 1, max: 256 },
  maxLocalCacheMB: { default: 0, min: 0, max: 102400 },
  maxUploadSizeMB: { default: 100, min: 1, max: 512 },
  autoUpdateDelaySeconds: { default: 10, min: 0, max: 3600 },
  failureCooldownSeconds: { default: 15, min: 0, max: 600 },
} as const;

export type NumericSettingKey = keyof typeof NUMERIC_SETTINGS;
export type BooleanSettingKey =
  | "allowUpload"
  | "showErrorNotices"
  | "debugLogging";

export type GlobalSettingSpec =
  | {
      key: NumericSettingKey;
      section: "storage" | "diagnostics";
      kind: "numeric";
      name: () => string;
      desc: (bounds: { min: number; max: number }) => string;
      emptyValue?: number;
      when?: (settings: AttachmentsOnDemandSettings) => boolean;
    }
  | {
      key: BooleanSettingKey;
      section: "storage" | "diagnostics";
      kind: "boolean";
      name: () => string;
      desc: () => string;
      redisplay?: boolean;
      when?: (settings: AttachmentsOnDemandSettings) => boolean;
    }
  | {
      key: "extensions";
      section: "storage" | "diagnostics";
      kind: "extensions";
      name: () => string;
      desc: () => string;
      when?: (settings: AttachmentsOnDemandSettings) => boolean;
    }
  | {
      key: "retryFailed";
      section: "storage" | "diagnostics";
      kind: "retryFailed";
      name: () => string;
      desc: () => string;
      when?: (settings: AttachmentsOnDemandSettings) => boolean;
    };

export const GLOBAL_SETTING_SPECS: ReadonlyArray<GlobalSettingSpec> = [
  {
    key: "maxLocalCacheMB",
    section: "storage",
    kind: "numeric",
    emptyValue: 0,
    name: () => t("settings.maxCache.name"),
    desc: (b) =>
      t("settings.maxCache.desc", { max: b.max, bytes: "0 B", count: 0 }),
  },
  {
    key: "autoUpdateDelaySeconds",
    section: "storage",
    kind: "numeric",
    emptyValue: 0,
    name: () => t("settings.autoUpdateDelay.name"),
    desc: (b) => t("settings.autoUpdateDelay.desc", { max: b.max }),
  },
  {
    key: "extensions",
    section: "storage",
    kind: "extensions",
    name: () => t("settings.extensions.name"),
    desc: () => t("settings.extensions.desc"),
  },
  {
    key: "chunkSizeMB",
    section: "storage",
    kind: "numeric",
    name: () => t("settings.chunkSize.name"),
    desc: (b) => t("settings.chunkSize.desc", b),
  },
  {
    key: "chunkConcurrency",
    section: "storage",
    kind: "numeric",
    name: () => t("settings.chunkConcurrency.name"),
    desc: (b) => t("settings.chunkConcurrency.desc", b),
  },
  {
    key: "maxConcurrentFiles",
    section: "storage",
    kind: "numeric",
    name: () => t("settings.maxConcurrentFiles.name"),
    desc: (b) => t("settings.maxConcurrentFiles.desc", b),
  },
  {
    key: "allowUpload",
    section: "storage",
    kind: "boolean",
    redisplay: true,
    name: () => t("settings.allowUpload.name"),
    desc: () => t("settings.allowUpload.desc"),
  },
  {
    key: "maxUploadSizeMB",
    section: "storage",
    kind: "numeric",
    name: () => t("settings.maxUploadSize.name"),
    desc: (b) => t("settings.maxUploadSize.desc", b),
    when: (s) => s.allowUpload,
  },
  {
    key: "maxNonRangeFallbackMB",
    section: "storage",
    kind: "numeric",
    name: () => t("settings.maxNonRangeFallback.name"),
    desc: (b) => t("settings.maxNonRangeFallback.desc", b),
  },
  {
    key: "failureCooldownSeconds",
    section: "storage",
    kind: "numeric",
    name: () => t("settings.failureCooldown.name"),
    desc: (b) => t("settings.failureCooldown.desc", b),
  },
  {
    key: "showErrorNotices",
    section: "diagnostics",
    kind: "boolean",
    name: () => t("settings.showErrorNotices.name"),
    desc: () => t("settings.showErrorNotices.desc"),
  },
  {
    key: "debugLogging",
    section: "diagnostics",
    kind: "boolean",
    name: () => t("settings.debugLogging.name"),
    desc: () => t("settings.debugLogging.desc"),
  },
  {
    key: "retryFailed",
    section: "diagnostics",
    kind: "retryFailed",
    name: () => t("settings.retryFailed.name"),
    desc: () => t("settings.retryFailed.desc"),
  },
];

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

export function generateRuleId(usedIds?: ReadonlySet<string>): string {
  for (let i = 0; i < 8; i++) {
    const candidate = `rule-${window.crypto.randomUUID()}`;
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

export function createDefaultRule(
  provider: RemoteProviderId,
  id: string,
  base: {
    localFolder?: string;
    enabled?: boolean;
    customHeaders?: Record<string, string>;
  } = {},
): FolderRule {
  const common: BaseRuleFields = {
    id,
    localFolder: base.localFolder ?? "assets",
    enabled: base.enabled ?? true,
    customHeaders: base.customHeaders ? { ...base.customHeaders } : {},
  };
  return PROVIDER_DESCRIPTORS[provider].createDefault(common);
}

function sanitizeRule(
  raw: Record<string, unknown>,
  usedIds: Set<string>,
): FolderRule | null {
  if (!isSupportedProviderId(raw.provider)) {
    return null;
  }

  const rawId = readTrimmed(raw, "id");
  const id = rawId && !usedIds.has(rawId) ? rawId : generateRuleId(usedIds);
  usedIds.add(id);

  const common: BaseRuleFields = {
    id,
    localFolder: normalizeFolder(readString(raw, "localFolder")),
    enabled: raw.enabled !== false,
    customHeaders: sanitizeCustomHeaders(raw.customHeaders),
  };
  return PROVIDER_DESCRIPTORS[raw.provider].sanitize(raw, common);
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
    maxConcurrentFiles: clampSetting(merged.maxConcurrentFiles, "maxConcurrentFiles"),
    maxNonRangeFallbackMB: clampSetting(merged.maxNonRangeFallbackMB, "maxNonRangeFallbackMB"),
    maxLocalCacheMB: clampSetting(merged.maxLocalCacheMB, "maxLocalCacheMB"),
    maxUploadSizeMB: clampSetting(merged.maxUploadSizeMB, "maxUploadSizeMB"),
    allowUpload: Boolean(merged.allowUpload),
    autoUpdateDelaySeconds: clampSetting(merged.autoUpdateDelaySeconds, "autoUpdateDelaySeconds"),
    failureCooldownSeconds: clampSetting(merged.failureCooldownSeconds, "failureCooldownSeconds"),
    showErrorNotices: Boolean(merged.showErrorNotices),
    debugLogging: Boolean(merged.debugLogging),
  };
}

export function getRuleConfigWarning(
  rule: FolderRule,
  secrets: { getSecret(id: string): string | null },
  allRules?: FolderRule[],
): string | null {
  const valid =
    parseRuleFolder(rule.localFolder) !== null &&
    getProviderDescriptor(rule).isValid(rule) &&
    !hasMissingRuleSecrets(rule, secrets);
  if (!valid) {
    return t("settings.rule.incomplete");
  }
  if (allRules) {
    const shadowing = findShadowingRule(rule, allRules);
    if (shadowing) {
      return t("settings.rule.shadowed", {
        other: shadowing.localFolder || shadowing.id,
      });
    }
  }
  return null;
}
