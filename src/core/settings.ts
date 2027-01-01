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
  getLowerExtension,
  normalizeExtension,
  normalizeFolder,
  parseRuleFolder,
} from "./rules";
import type { SecretResolver } from "./secrets";
import type {
  AttachmentsOnDemandSettings,
  DirectLinkCategory,
  FolderRule,
  RemoteProviderId,
} from "./types";

export const DIRECT_LINK_CATEGORIES: ReadonlyArray<{
  id: DirectLinkCategory;
  label: () => string;
  extensions: ReadonlySet<string>;
}> = [
  {
    id: "image",
    label: () => t("settings.directLink.category.image"),
    extensions: new Set([
      "png",
      "jpg",
      "jpeg",
      "gif",
      "webp",
      "svg",
      "bmp",
      "avif",
      "ico",
    ]),
  },
  {
    id: "audio",
    label: () => t("settings.directLink.category.audio"),
    extensions: new Set(["mp3", "m4a", "flac", "wav", "ogg", "opus", "aac"]),
  },
  {
    id: "video",
    label: () => t("settings.directLink.category.video"),
    extensions: new Set(["mp4", "webm", "mov", "mkv"]),
  },
  {
    id: "pdf",
    label: () => t("settings.directLink.category.pdf"),
    extensions: new Set(["pdf"]),
  },
];

const DIRECT_LINK_CATEGORY_BY_EXT = new Map<string, DirectLinkCategory>();
for (const category of DIRECT_LINK_CATEGORIES) {
  for (const ext of category.extensions) {
    DIRECT_LINK_CATEGORY_BY_EXT.set(ext, category.id);
  }
}

export function getDirectLinkCategory(
  filePath: string,
): DirectLinkCategory | null {
  const ext = getLowerExtension(filePath);
  return ext ? (DIRECT_LINK_CATEGORY_BY_EXT.get(ext) ?? null) : null;
}

export const DEFAULT_EXTENSIONS = DIRECT_LINK_CATEGORIES.flatMap((c) =>
  Array.from(c.extensions),
);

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
type BooleanSettingKey = "allowUpload" | "showErrorNotices" | "debugLogging";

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
      key: "directLinkCategories";
      section: "storage" | "diagnostics";
      kind: "directLinkCategories";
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
    key: "directLinkCategories",
    section: "storage",
    kind: "directLinkCategories",
    name: () => t("settings.directLink.name"),
    desc: () => t("settings.directLink.desc"),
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

const DEFAULT_NUMERIC_SETTINGS = Object.fromEntries(
  Object.entries(NUMERIC_SETTINGS).map(([key, spec]) => [key, spec.default]),
) as Record<NumericSettingKey, number>;

export const DEFAULT_SETTINGS: AttachmentsOnDemandSettings = {
  rules: [],
  extensions: [...DEFAULT_EXTENSIONS],
  directLinkCategories: [],
  ...DEFAULT_NUMERIC_SETTINGS,
  allowUpload: false,
  showErrorNotices: true,
  debugLogging: false,
};

function clampSetting(val: unknown, key: NumericSettingKey): number {
  const { default: fallback, min, max } = NUMERIC_SETTINGS[key];
  if (
    typeof val !== "number" &&
    (typeof val !== "string" || val.trim() === "")
  ) {
    return fallback;
  }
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
  const rawObj = (raw ?? {}) as Record<string, unknown>;
  const merged: Record<string, unknown> = { ...DEFAULT_SETTINGS };
  for (const [key, value] of Object.entries(rawObj)) {
    if (value !== undefined) {
      merged[key] = value;
    }
  }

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

  const rawDirectCategories = Array.isArray(merged.directLinkCategories)
    ? new Set(merged.directLinkCategories.map((c) => String(c)))
    : null;
  const directLinkCategories: DirectLinkCategory[] = rawDirectCategories
    ? DIRECT_LINK_CATEGORIES.map((c) => c.id).filter((id) =>
        rawDirectCategories.has(id),
      )
    : [];

  const numeric = Object.fromEntries(
    Object.keys(NUMERIC_SETTINGS).map((key) => [
      key,
      clampSetting(merged[key as NumericSettingKey], key as NumericSettingKey),
    ]),
  ) as Record<NumericSettingKey, number>;

  return {
    rules,
    extensions,
    directLinkCategories,
    ...numeric,
    allowUpload: Boolean(merged.allowUpload),
    showErrorNotices: Boolean(merged.showErrorNotices),
    debugLogging: Boolean(merged.debugLogging),
  };
}

export function getRuleConfigWarning(
  rule: FolderRule,
  secrets: SecretResolver,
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
