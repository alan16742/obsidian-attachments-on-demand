import type {
  FolderRule,
  ResolvedRemoteTarget,
  S3Rule,
} from "./types";

export const RULE_TMP_DIR_NAME = ".aod-tmp";

export function isInsideTempDir(path: string): boolean {
  const norm = normalizeFolder(path);
  return (
    norm === RULE_TMP_DIR_NAME ||
    norm.startsWith(`${RULE_TMP_DIR_NAME}/`) ||
    norm.endsWith(`/${RULE_TMP_DIR_NAME}`) ||
    norm.includes(`/${RULE_TMP_DIR_NAME}/`)
  );
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function baseName(path: string): string {
  return path.split("/").pop() ?? path;
}

export function trimSlashes(value: string): string {
  return value.replace(/^\/+|\/+$/g, "");
}

export function normalizeFolder(folder: string): string {
  return trimSlashes(folder.trim().replace(/\\/g, "/"));
}

export function areSafeRelativeSegments(segments: string[]): boolean {
  for (const seg of segments) {
    if (
      !seg ||
      seg === "." ||
      seg === ".." ||
      seg.includes("/") ||
      seg.includes("\\") ||
      seg.includes("\0")
    ) {
      return false;
    }
  }
  return true;
}

export function isSafeRelativePath(path: unknown): path is string {
  return (
    typeof path === "string" &&
    path.length > 0 &&
    areSafeRelativeSegments(path.split("/"))
  );
}

export function getParentRelativeDir(relativePath: string): string {
  const clean = trimSlashes(relativePath);
  const slash = clean.lastIndexOf("/");
  return slash > 0 ? clean.slice(0, slash) : "";
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / 1024 / 1024).toFixed(2)} MiB`;
  }
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GiB`;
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
  return trimSlashes(bucket.trim());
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
  const parsed = new URL(endpoint);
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

export function isS3Rule(rule: FolderRule): rule is S3Rule {
  return rule.provider === "s3";
}

export function normalizeEtag(etag: string | undefined): string | undefined {
  if (!etag) return undefined;
  const trimmed = etag
    .trim()
    .replace(/^W\//i, "")
    .replace(/^"+|"+$/g, "")
    .trim();
  return trimmed || undefined;
}

/**
 * Builds an opaque remote version token for comparing two snapshots returned
 * by the same remote server (never compared directly against local mtime).
 * Priority: `etag:<normalized>` > `lm:<size>:<lastModified>` > `size:<size>`.
 */
export function buildRemoteVersion(meta: {
  etag?: string;
  size?: number;
  lastModified?: string;
}): string | undefined {
  const etag = normalizeEtag(meta.etag);
  if (etag) return `etag:${etag}`;
  const validSize =
    meta.size !== undefined && Number.isFinite(meta.size) && meta.size >= 0
      ? meta.size
      : undefined;
  const lastMod = meta.lastModified?.trim();
  if (lastMod && validSize !== undefined) {
    return `lm:${validSize}:${lastMod}`;
  }
  if (validSize !== undefined) {
    return `size:${validSize}`;
  }
  return undefined;
}

/**
 * True only for version tokens strong enough to allow fast-forward overwrites
 * (`etag:` or `lm:`). Weak `size:` fallbacks must downgrade to manual conflict resolution.
 */
export function isStrongRemoteVersion(version: string | undefined): boolean {
  return Boolean(
    version && (version.startsWith("etag:") || version.startsWith("lm:")),
  );
}

/**
 * Checks whether a file inside `rule`'s folder belongs to `rule` rather than
 * a more specific enabled nested rule in `allRules`.
 */
export function isFileOwnedByRule(
  filePath: string,
  rule: FolderRule,
  allRules?: FolderRule[],
): boolean {
  if (!allRules || allRules.length === 0) return true;
  const owner = resolveRemoteTarget(filePath, allRules);
  return !owner || owner.rule.id === rule.id;
}

/**
 * Yields files belonging to `rule` (inside its normalized localFolder, matching
 * allowed `extensions`, and not shadowed by a more specific nested rule in `allRules`).
 */
export function* iterRuleFiles<T extends { path: string }>(
  files: Iterable<T>,
  rule: FolderRule,
  extensions: string[],
  allRules?: FolderRule[],
): Generator<{ file: T; prefix: string }> {
  const folder = normalizeFolder(rule.localFolder);
  if (!folder) return;
  const prefix = `${folder}/`;
  for (const file of files) {
    if (
      !file.path.startsWith(prefix) ||
      !isExtensionAllowed(file.path, extensions) ||
      !isFileOwnedByRule(file.path, rule, allRules)
    ) {
      continue;
    }
    yield { file, prefix };
  }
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
 * Finds the longest localFolder prefix matching `filePath`.
 * Disabled rules are skipped unless `includeDisabled` is true.
 */
export function findLongestMatchingRule(
  filePath: string,
  rules: FolderRule[],
  options: { includeDisabled?: boolean } = {},
): { rule: FolderRule; relativePath: string } | null {
  const normalizedPath = filePath.replace(/\\/g, "/").replace(/^\/+/, "");
  let bestRule: FolderRule | null = null;
  let bestPrefixLen = -1;

  for (const rule of rules) {
    if (!options.includeDisabled && !rule.enabled) continue;
    const folder = normalizeFolder(rule.localFolder);
    if (!folder) continue;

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
  return relativePath ? { rule: bestRule, relativePath } : null;
}

/**
 * Resolves the enabled FolderRule owning `folderPath` (either the rule root
 * itself or a subfolder inside it, excluding `.aod-tmp`).
 */
export function findMatchingRuleForFolder(
  folderPath: string,
  rules: FolderRule[],
): FolderRule | null {
  const normalized = normalizeFolder(folderPath);
  if (!normalized || isInsideTempDir(normalized)) return null;
  return findLongestMatchingRule(`${normalized}/_`, rules)?.rule ?? null;
}

/**
 * Matches a vault-relative file path against enabled FolderRules using
 * longest localFolder prefix match, and derives its deterministic remote URL.
 */
export function resolveRemoteTarget(
  filePath: string,
  rules: FolderRule[],
): ResolvedRemoteTarget | null {
  const matched = findLongestMatchingRule(filePath, rules);
  if (!matched) return null;

  const remoteUrl = buildRemoteUrlForRule(matched.rule, matched.relativePath);
  if (!remoteUrl) return null;

  return {
    rule: matched.rule,
    relativePath: matched.relativePath,
    remoteUrl,
  };
}
