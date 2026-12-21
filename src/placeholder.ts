import type { FolderRule, ResolvedRemoteTarget } from "./types";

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

/**
 * Matches a vault-relative file path against enabled FolderRules using
 * longest localFolder prefix match, and derives its deterministic remote URL.
 */
export function resolveRemoteTarget(
  filePath: string,
  rules: FolderRule[],
): ResolvedRemoteTarget | null {
  const normalizedPath = filePath.replace(/\\/g, "/").replace(/^\/+/, "");
  let bestRule: FolderRule | null = null;
  let bestPrefixLen = -1;

  for (const rule of rules) {
    if (!rule.enabled) continue;
    const folder = normalizeFolder(rule.localFolder);
    const baseUrl = normalizeBaseUrl(rule.remoteBaseUrl);
    if (!folder || !baseUrl) continue;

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

  const baseUrl = normalizeBaseUrl(bestRule.remoteBaseUrl);
  const remoteUrl = `${baseUrl}/${encodePathSegments(relativePath)}`;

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

export function buildRuleAuthHeaders(rule: FolderRule): Record<string, string> {
  const headers: Record<string, string> = {};
  if (rule.useBasicAuth && (rule.username || rule.password)) {
    headers["Authorization"] = encodeBasicAuth(
      rule.username ?? "",
      rule.password ?? "",
    );
  }
  if (rule.customHeaders) {
    for (const [rawName, rawValue] of Object.entries(rule.customHeaders)) {
      const name = rawName.trim();
      const value = typeof rawValue === "string" ? rawValue : "";
      if (!name || !value) continue;

      const lower = name.toLowerCase();
      for (const existingKey of Object.keys(headers)) {
        if (existingKey.toLowerCase() === lower) {
          delete headers[existingKey];
        }
      }
      headers[name] = value;
    }
  }
  return headers;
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
