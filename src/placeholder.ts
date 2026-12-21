import {
  collectRuleSecretValues,
  EMPTY_SECRET_RESOLVER,
  resolveWebDavPassword,
  type SecretResolver,
} from "./secrets";
import type {
  FolderRule,
  ResolvedRemoteTarget,
  S3Rule,
  WebDavRule,
} from "./types";

const HTML_EXTENSIONS = new Set(["html", "htm", "xhtml"]);
const BINARY_MEDIA_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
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
  "zip",
  "7z",
  "tar",
  "gz",
]);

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

export function encodeBasicAuth(username: string, password: string): string {
  const bytes = new TextEncoder().encode(`${username}:${password}`);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  if (typeof btoa === "function") {
    return `Basic ${btoa(binary)}`;
  }
  return `Basic ${Buffer.from(bytes).toString("base64")}`;
}

export function setHeaderIgnoreCase(
  headers: Record<string, string>,
  name: string,
  value: string,
): void {
  const lower = name.toLowerCase();
  for (const existingKey of Object.keys(headers)) {
    if (existingKey.toLowerCase() === lower) {
      delete headers[existingKey];
    }
  }
  headers[name] = value;
}

export function buildRuleAuthHeaders(
  rule: WebDavRule,
  secrets: SecretResolver = EMPTY_SECRET_RESOLVER,
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (rule.useBasicAuth && (rule.username || rule.passwordSecretId)) {
    const password = resolveWebDavPassword(rule, secrets);
    headers["Authorization"] = encodeBasicAuth(rule.username ?? "", password);
  }
  if (rule.customHeaders) {
    for (const [rawName, rawValue] of Object.entries(rule.customHeaders)) {
      const name = rawName.trim();
      const value = typeof rawValue === "string" ? rawValue : "";
      if (!name || !value) continue;
      setHeaderIgnoreCase(headers, name, value);
    }
  }
  return headers;
}

/**
 * Redacts any credentials from a rule that might accidentally appear in error messages.
 */
export function redactRuleSecrets(
  message: string,
  rule: FolderRule,
  secrets?: SecretResolver,
): string {
  let out = message;
  for (const secret of collectRuleSecretValues(rule, secrets)) {
    if (secret && secret.length > 0) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}

export interface ContentRangeInfo {
  start: number;
  end: number;
  total: number;
}

export function parseContentRange(
  headerValue: string | undefined,
): ContentRangeInfo | null {
  if (!headerValue) return null;
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(headerValue.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    !Number.isSafeInteger(total) ||
    start < 0 ||
    end < start ||
    total <= end
  ) {
    return null;
  }
  return { start, end, total };
}

export function getHeaderIgnoreCase(
  headers: Record<string, string> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return v;
    }
  }
  return undefined;
}

export interface PayloadValidationResult {
  ok: boolean;
  reason?: string;
}

/**
 * Validates downloaded bytes before overwriting a 0-byte placeholder file so that
 * HTTP error pages, captive portals, or empty responses never corrupt it.
 */
export function validateDownloadPayload(
  status: number,
  headers: Record<string, string> | undefined,
  buffer: ArrayBuffer,
  filePath: string,
): PayloadValidationResult {
  if (status < 200 || status >= 300) {
    return { ok: false, reason: `Unexpected HTTP status ${status}` };
  }
  if (buffer.byteLength === 0) {
    return { ok: false, reason: "Empty response body (0 bytes)" };
  }

  const ext = getLowerExtension(filePath);
  const contentType = (getHeaderIgnoreCase(headers, "content-type") ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();

  if (
    !HTML_EXTENSIONS.has(ext) &&
    (contentType === "text/html" || contentType === "application/xhtml+xml")
  ) {
    return {
      ok: false,
      reason: `Rejected HTML response (${contentType}) for .${ext || "unknown"} file`,
    };
  }

  if (BINARY_MEDIA_EXTENSIONS.has(ext)) {
    const sampleLen = Math.min(buffer.byteLength, 256);
    const sampleText = new TextDecoder("utf-8", { fatal: false })
      .decode(new Uint8Array(buffer, 0, sampleLen))
      .replace(/^\uFEFF/, "")
      .trimStart()
      .slice(0, 64)
      .toLowerCase();
    if (
      sampleText.startsWith("<!doctype html") ||
      sampleText.startsWith("<html")
    ) {
      return {
        ok: false,
        reason: `Response body looks like HTML error page for .${ext} file`,
      };
    }
  }

  return { ok: true };
}
