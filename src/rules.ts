import type { SecretResolver } from "./secrets";
import type {
  FolderRule,
  ResolvedRemoteTarget,
  S3Rule,
  WebDavRule,
} from "./types";

export function normalizeFolder(folder: string): string {
  return folder
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
}

export function normalizeBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return "";
    }
    return trimmed;
  } catch {
    return "";
  }
}

export function normalizeExtension(ext: string): string {
  return ext.trim().toLowerCase().replace(/^\.+/, "");
}

export function getLowerExtension(filePath: string): string {
  const lastSlash = filePath.lastIndexOf("/");
  const baseName = lastSlash >= 0 ? filePath.slice(lastSlash + 1) : filePath;
  const lastDot = baseName.lastIndexOf(".");
  if (lastDot <= 0 || lastDot === baseName.length - 1) {
    return "";
  }
  return baseName.slice(lastDot + 1).toLowerCase();
}

export function isExtensionAllowed(
  filePath: string,
  extensions: string[],
): boolean {
  const ext = getLowerExtension(filePath);
  if (!ext) return false;
  for (const allowed of extensions) {
    if (normalizeExtension(allowed) === ext) {
      return true;
    }
  }
  return false;
}

export function encodePathSegments(relativePath: string): string {
  return relativePath
    .split("/")
    .filter((seg) => seg.length > 0)
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

export function encodeS3PathSegments(path: string): string {
  return path
    .split("/")
    .filter((seg) => seg.length > 0)
    .map((seg) =>
      encodeURIComponent(seg).replace(
        /[!'()*]/g,
        (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
      ),
    )
    .join("/");
}

export function normalizeS3Bucket(bucket: string): string {
  return bucket.trim().replace(/^\/+/, "").replace(/\/+$/, "");
}

export function normalizeS3Prefix(prefix: string): string {
  return normalizeFolder(prefix);
}

/**
 * Builds the bucket base URL for an S3 rule, supporting both path-style
 * (endpoint/bucket) and virtual-host style (bucket.endpoint).
 * Returns "" if endpoint or bucket is invalid.
 */
export function buildS3BucketBaseUrl(rule: S3Rule): string {
  const endpoint = normalizeBaseUrl(rule.endpoint);
  const bucket = normalizeS3Bucket(rule.bucket);
  if (!endpoint || !bucket || /[\\/\s?#]/.test(bucket)) {
    return "";
  }
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    return "";
  }
  const basePath = parsed.pathname.replace(/\/+$/, "");
  if (rule.pathStyle) {
    return `${parsed.origin}${basePath}/${encodeS3PathSegments(bucket)}`;
  }
  // Virtual-host style cannot prepend subdomain to IPv6 bracket literals or bucket with ':'
  if (parsed.hostname.startsWith("[") || bucket.includes(":")) {
    return "";
  }
  return `${parsed.protocol}//${bucket}.${parsed.host}${basePath}`;
}

export function buildS3ObjectUrl(rule: S3Rule, relativePath: string): string {
  const bucketBase = buildS3BucketBaseUrl(rule);
  if (!bucketBase) return "";
  const prefix = normalizeS3Prefix(rule.prefix);
  const key = prefix ? `${prefix}/${relativePath}` : relativePath;
  return `${bucketBase}/${encodeS3PathSegments(key)}`;
}

export function isWebDavRule(rule: FolderRule): rule is WebDavRule {
  return rule.provider === "webdav";
}

export function isS3Rule(rule: FolderRule): rule is S3Rule {
  return rule.provider === "s3";
}

/**
 * Checks whether a rule has valid localFolder and remote backend configuration.
 * When `secrets` is provided, S3 rules also verify that the referenced Secret Access Key
 * exists in Obsidian SecretStorage.
 */
export function isRuleConfigured(
  rule: FolderRule,
  secrets?: SecretResolver,
): boolean {
  if (!normalizeFolder(rule.localFolder)) return false;
  if (isS3Rule(rule)) {
    const secretId = rule.secretAccessKeySecretId?.trim() ?? "";
    if (!buildS3BucketBaseUrl(rule) || !rule.accessKeyId?.trim() || !secretId) {
      return false;
    }
    if (secrets) {
      return Boolean(secrets.getSecret(secretId));
    }
    return true;
  }
  return Boolean(normalizeBaseUrl(rule.remoteBaseUrl));
}

export function buildRemoteUrlForRule(
  rule: FolderRule,
  relativePath: string,
): string {
  if (isS3Rule(rule)) {
    return buildS3ObjectUrl(rule, relativePath);
  }
  const baseUrl = normalizeBaseUrl(rule.remoteBaseUrl);
  if (!baseUrl) return "";
  return `${baseUrl}/${encodePathSegments(relativePath)}`;
}

/**
 * Matches a vault-relative file path against enabled FolderRules using
 * longest localFolder prefix match, and derives its deterministic remote URL.
 */
export function resolveRemoteTarget(
  filePath: string,
  rules: FolderRule[],
  secrets?: SecretResolver,
): ResolvedRemoteTarget | null {
  const normalizedPath = filePath.replace(/\\/g, "/").replace(/^\/+/, "");
  let bestRule: FolderRule | null = null;
  let bestPrefixLen = -1;

  for (const rule of rules) {
    if (!rule.enabled) continue;
    if (!isRuleConfigured(rule, secrets)) continue;
    const folder = normalizeFolder(rule.localFolder);

    if (
      normalizedPath.startsWith(folder + "/") &&
      folder.length > bestPrefixLen
    ) {
      bestRule = rule;
      bestPrefixLen = folder.length;
    }
  }

  if (!bestRule) return null;

  const relativePath = normalizedPath.slice(bestPrefixLen + 1);
  if (!relativePath) return null;

  const remoteUrl = buildRemoteUrlForRule(bestRule, relativePath);
  if (!remoteUrl) return null;

  return {
    rule: bestRule,
    relativePath,
    remoteUrl,
  };
}
