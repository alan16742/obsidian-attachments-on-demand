import {
  buildS3BucketBaseUrl,
  normalizeBaseUrl,
  normalizeExtension,
  normalizeFolder,
  normalizeS3Bucket,
  normalizeS3Prefix,
} from "./rules";
import type {
  AttachmentsOnDemandSettings,
  FolderRule,
  RemoteProviderId,
} from "./types";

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

export function generateRuleId(usedIds?: ReadonlySet<string>): string {
  for (let i = 0; i < 8; i++) {
    const candidate = `rule-${globalThis.crypto.randomUUID()}`;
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

export function getRuleConfigWarning(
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
