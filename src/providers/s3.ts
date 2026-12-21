import { AwsV4Signer } from "aws4fetch";
import {
  buildS3BucketBaseUrl,
  buildS3ObjectUrl,
  getHeaderIgnoreCase,
  isExtensionAllowed,
  isRuleConfigured,
  normalizeS3Prefix,
  redactRuleSecrets,
  setHeaderIgnoreCase,
} from "../placeholder";
import { resolveS3Credentials, type SecretResolver } from "../secrets";
import type { S3Rule } from "../types";
import type {
  ListContext,
  PreparedRequest,
  RemoteEntry,
  RemoteListResult,
  RemoteProvider,
} from "./types";
import { decodeXmlEntities } from "./webdav";

export const EMPTY_PAYLOAD_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

const RESERVED_S3_CUSTOM_HEADERS = new Set([
  "authorization",
  "host",
  "x-amz-date",
  "x-amz-content-sha256",
  "x-amz-security-token",
]);

const DEFAULT_MAX_PAGES = 10_000;

export interface S3ObjectEntry {
  key: string;
  size?: number;
  etag?: string;
}

export interface ListObjectsV2Page {
  objects: S3ObjectEntry[];
  isTruncated: boolean;
  nextContinuationToken?: string;
}

function decodeS3UrlEncoding(value: string): string {
  const plusAsSpace = value.replace(/\+/g, " ");
  try {
    return decodeURIComponent(plusAsSpace);
  } catch {
    return plusAsSpace;
  }
}

/**
 * Namespace-agnostic parser for S3 ListObjectsV2 XML responses.
 * Throws on non-ListBucketResult, truncated/malformed XML, or S3 <Error> payloads.
 */
export function parseListObjectsV2Xml(xmlText: string): ListObjectsV2Page {
  if (!xmlText || !xmlText.trim()) {
    throw new Error("Empty S3 ListObjectsV2 XML response");
  }

  const errorBlockMatch =
    /<(?:[a-zA-Z0-9_-]+:)?Error\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?Error>/i.exec(
      xmlText,
    );
  if (errorBlockMatch) {
    const codeMatch =
      /<(?:[a-zA-Z0-9_-]+:)?Code\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?Code>/i.exec(
        errorBlockMatch[1],
      );
    const code = codeMatch ? decodeXmlEntities(codeMatch[1].trim()) : "Unknown";
    throw new Error(`S3 error response: ${code}`);
  }

  const rootMatch =
    /<(?:[a-zA-Z0-9_-]+:)?ListBucketResult\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?ListBucketResult>/i.exec(
      xmlText,
    );
  if (!rootMatch) {
    throw new Error("Invalid S3 ListObjectsV2 XML response");
  }

  const body = rootMatch[1];

  const encodingMatch =
    /<(?:[a-zA-Z0-9_-]+:)?EncodingType\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?EncodingType>/i.exec(
      body,
    );
  const isUrlEncoded =
    encodingMatch !== null &&
    decodeXmlEntities(encodingMatch[1].trim()).toLowerCase() === "url";

  const decodeValue = (raw: string): string => {
    const unescaped = decodeXmlEntities(raw);
    return isUrlEncoded ? decodeS3UrlEncoding(unescaped) : unescaped;
  };

  const truncatedMatch =
    /<(?:[a-zA-Z0-9_-]+:)?IsTruncated\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?IsTruncated>/i.exec(
      body,
    );
  const isTruncated =
    truncatedMatch !== null &&
    decodeXmlEntities(truncatedMatch[1].trim()).toLowerCase() === "true";

  const tokenMatch =
    /<(?:[a-zA-Z0-9_-]+:)?NextContinuationToken\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?NextContinuationToken>/i.exec(
      body,
    );
  const nextContinuationToken = tokenMatch
    ? decodeValue(tokenMatch[1].trim())
    : undefined;

  const objects: S3ObjectEntry[] = [];
  const contentsRe =
    /<(?:[a-zA-Z0-9_-]+:)?Contents\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?Contents>/gi;
  const keyRe =
    /<(?:[a-zA-Z0-9_-]+:)?Key\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?Key>/i;
  const sizeRe =
    /<(?:[a-zA-Z0-9_-]+:)?Size\b[^>]*>(\d+)<\/(?:[a-zA-Z0-9_-]+:)?Size>/i;
  const etagRe =
    /<(?:[a-zA-Z0-9_-]+:)?ETag\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?ETag>/i;

  let match: RegExpExecArray | null;
  while ((match = contentsRe.exec(body)) !== null) {
    const block = match[1];
    const keyMatch = keyRe.exec(block);
    if (!keyMatch) continue;

    // Do not trim leading/trailing spaces inside S3 keys; they are valid key characters.
    const key = decodeValue(keyMatch[1]);
    if (!key) continue;

    const sizeMatch = sizeRe.exec(block);
    const size = sizeMatch ? Number(sizeMatch[1]) : undefined;

    const etagMatch = etagRe.exec(block);
    const etag = etagMatch ? decodeXmlEntities(etagMatch[1].trim()) : undefined;

    objects.push({ key, size, etag });
  }

  return {
    objects,
    isTruncated,
    nextContinuationToken: nextContinuationToken || undefined,
  };
}

/**
 * Extracts a safe relative path under rule.prefix from an S3 object key.
 * Returns null for directory markers, keys outside prefix, or unsafe paths.
 */
export function extractRelativePathFromS3Key(
  key: string,
  rulePrefix: string,
): string | null {
  if (!key || key.endsWith("/")) {
    return null;
  }

  const prefix = normalizeS3Prefix(rulePrefix);
  let relative: string;
  if (prefix) {
    const requiredPrefix = `${prefix}/`;
    if (!key.startsWith(requiredPrefix)) {
      return null;
    }
    relative = key.slice(requiredPrefix.length);
  } else {
    relative = key;
  }

  if (!relative || relative.startsWith("/") || relative.endsWith("/")) {
    return null;
  }

  const segments = relative.split("/");
  for (const seg of segments) {
    if (
      !seg ||
      seg === "." ||
      seg === ".." ||
      seg.includes("\\") ||
      seg.includes("\0")
    ) {
      return null;
    }
  }

  return relative;
}

export function buildS3ListUrl(
  rule: S3Rule,
  options: { continuationToken?: string; maxKeys?: number } = {},
): string {
  const bucketBase = buildS3BucketBaseUrl(rule);
  if (!bucketBase) return "";

  const baseForQuery = rule.pathStyle
    ? bucketBase
    : bucketBase.endsWith("/")
      ? bucketBase
      : `${bucketBase}/`;
  const url = new URL(baseForQuery);
  url.searchParams.set("list-type", "2");

  const prefix = normalizeS3Prefix(rule.prefix);
  if (prefix) {
    url.searchParams.set("prefix", `${prefix}/`);
  }
  if (
    options.maxKeys !== undefined &&
    Number.isFinite(options.maxKeys) &&
    options.maxKeys > 0
  ) {
    url.searchParams.set("max-keys", String(Math.floor(options.maxKeys)));
  }
  if (options.continuationToken) {
    url.searchParams.set("continuation-token", options.continuationToken);
  }
  return url.toString();
}

export interface SignS3RequestOptions {
  /** Override signing timestamp in AWS ISO8601 basic format (YYYYMMDDTHHMMSSZ), e.g. for deterministic tests. */
  datetime?: string;
}

/**
 * Signs an S3 HTTP request using AWS SigV4 (via aws4fetch's AwsV4Signer).
 * Covers method, canonical URI & sorted query, host (incl. non-default port),
 * x-amz-date, x-amz-content-sha256, optional x-amz-security-token, Range, and any x-amz-* headers.
 */
export async function signS3Request(
  rule: S3Rule,
  request: { url: string; method: string; headers: Record<string, string> },
  secrets: SecretResolver,
  options: SignS3RequestOptions = {},
): Promise<PreparedRequest> {
  const { accessKeyId, secretAccessKey, sessionToken } = resolveS3Credentials(
    rule,
    secrets,
  );

  // Merge non-reserved custom headers first, then explicit request headers.
  const mergedHeaders: Record<string, string> = {};
  if (rule.customHeaders) {
    for (const [rawName, rawValue] of Object.entries(rule.customHeaders)) {
      const name = rawName.trim();
      const value = typeof rawValue === "string" ? rawValue : "";
      if (!name || !value) continue;
      if (RESERVED_S3_CUSTOM_HEADERS.has(name.toLowerCase())) continue;
      setHeaderIgnoreCase(mergedHeaders, name, value);
    }
  }
  for (const [rawName, rawValue] of Object.entries(request.headers)) {
    const name = rawName.trim();
    if (!name) continue;
    setHeaderIgnoreCase(mergedHeaders, name, rawValue);
  }

  // Build the exact subset of headers signed by SigV4:
  // x-amz-content-sha256 (empty payload for GET/HEAD), Range (if present), and any x-amz-* headers.
  // Transport/proxy headers (e.g. Accept-Encoding, CF-Access-*) remain on the wire without being signed.
  const headersToSign: Record<string, string> = {
    "x-amz-content-sha256": EMPTY_PAYLOAD_SHA256,
  };

  const rangeHeader = getHeaderIgnoreCase(mergedHeaders, "range");
  if (rangeHeader) {
    headersToSign["range"] = rangeHeader;
  }

  for (const [k, v] of Object.entries(mergedHeaders)) {
    const lower = k.toLowerCase();
    if (
      lower.startsWith("x-amz-") &&
      lower !== "x-amz-date" &&
      lower !== "x-amz-security-token" &&
      lower !== "x-amz-content-sha256"
    ) {
      headersToSign[lower] = v;
    }
  }

  const signer = new AwsV4Signer({
    method: request.method.toUpperCase(),
    url: request.url,
    headers: headersToSign,
    accessKeyId,
    secretAccessKey,
    sessionToken,
    service: "s3",
    region: rule.region?.trim() || "us-east-1",
    datetime: options.datetime,
    allHeaders: true,
  });

  const signed = await signer.sign();

  const finalHeaders: Record<string, string> = { ...mergedHeaders };
  signed.headers.forEach((value, key) => {
    // Normalize canonical header names for readability while avoiding case duplicates.
    if (key === "authorization") {
      setHeaderIgnoreCase(finalHeaders, "Authorization", value);
    } else if (key === "x-amz-date") {
      setHeaderIgnoreCase(finalHeaders, "X-Amz-Date", value);
    } else if (key === "x-amz-content-sha256") {
      setHeaderIgnoreCase(finalHeaders, "X-Amz-Content-Sha256", value);
    } else if (key === "x-amz-security-token") {
      setHeaderIgnoreCase(finalHeaders, "X-Amz-Security-Token", value);
    } else if (key === "range") {
      setHeaderIgnoreCase(finalHeaders, "Range", value);
    } else {
      setHeaderIgnoreCase(finalHeaders, key, value);
    }
  });

  return {
    url: signed.url.toString(),
    headers: finalHeaders,
  };
}

export class S3Provider implements RemoteProvider<S3Rule> {
  readonly id = "s3" as const;

  isRuleConfigured(rule: S3Rule, secrets?: SecretResolver): boolean {
    return isRuleConfigured(rule, secrets);
  }

  buildObjectUrl(rule: S3Rule, relativePath: string): string {
    return buildS3ObjectUrl(rule, relativePath);
  }

  async prepareRequest(
    rule: S3Rule,
    request: { url: string; method: string; headers: Record<string, string> },
    secrets: SecretResolver,
  ): Promise<PreparedRequest> {
    return signS3Request(rule, request, secrets);
  }

  async list(rule: S3Rule, ctx: ListContext): Promise<RemoteListResult> {
    if (!this.isRuleConfigured(rule)) {
      return {
        entries: [],
        scannedDirs: 0,
        complete: false,
        errors: [
          "S3 rule requires valid localFolder, endpoint, bucket, Access Key ID, and Secret Access Key",
        ],
      };
    }

    const errors: string[] = [];
    const entriesByPath = new Map<string, RemoteEntry>();
    const seenTokens = new Set<string>();
    const maxPages = Math.max(1, ctx.maxPages ?? DEFAULT_MAX_PAGES);

    let continuationToken: string | undefined;
    let scannedPages = 0;
    let complete = false;

    while (!ctx.isCancelled()) {
      if (scannedPages >= maxPages) {
        errors.push(`S3 ListObjectsV2 exceeded max page limit (${maxPages})`);
        break;
      }

      const listUrl = buildS3ListUrl(rule, {
        continuationToken,
        maxKeys: ctx.maxKeysPerPage,
      });
      if (!listUrl) {
        errors.push("Invalid S3 endpoint or bucket configuration");
        break;
      }

      ctx.log(`S3 ListObjectsV2 page ${scannedPages + 1}`, listUrl);

      let prepared: PreparedRequest;
      try {
        prepared = await this.prepareRequest(
          rule,
          {
            url: listUrl,
            method: "GET",
            headers: {},
          },
          ctx.secrets,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(
          `S3 signing failed: ${redactRuleSecrets(msg, rule, ctx.secrets)}`,
        );
        break;
      }

      let res;
      try {
        res = await ctx.requestFn({
          url: prepared.url,
          method: "GET",
          headers: prepared.headers,
          throw: false,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(
          `S3 ListObjectsV2 page ${scannedPages + 1} error: ${redactRuleSecrets(msg, rule, ctx.secrets)}`,
        );
        break;
      }

      if (res.status < 200 || res.status >= 300) {
        errors.push(
          `S3 ListObjectsV2 page ${scannedPages + 1} failed with HTTP ${res.status}`,
        );
        break;
      }

      let page: ListObjectsV2Page;
      try {
        page = parseListObjectsV2Xml(res.text);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(
          `S3 ListObjectsV2 page ${scannedPages + 1} parse error: ${redactRuleSecrets(msg, rule, ctx.secrets)}`,
        );
        break;
      }

      scannedPages++;

      for (const obj of page.objects) {
        const rel = extractRelativePathFromS3Key(obj.key, rule.prefix);
        if (!rel) continue;
        if (!isExtensionAllowed(rel, ctx.extensions)) continue;
        entriesByPath.set(rel, {
          relativePath: rel,
          size: obj.size,
          etag: obj.etag,
        });
      }

      if (!page.isTruncated) {
        complete = true;
        break;
      }

      if (!page.nextContinuationToken) {
        errors.push(
          `S3 ListObjectsV2 page ${scannedPages} was truncated without NextContinuationToken`,
        );
        break;
      }

      if (seenTokens.has(page.nextContinuationToken)) {
        errors.push("S3 ListObjectsV2 pagination token loop detected");
        break;
      }
      seenTokens.add(page.nextContinuationToken);
      continuationToken = page.nextContinuationToken;
    }

    const entries = Array.from(entriesByPath.values()).sort((a, b) =>
      a.relativePath.localeCompare(b.relativePath),
    );

    return {
      entries,
      scannedDirs: scannedPages,
      complete: !ctx.isCancelled() && complete && errors.length === 0,
      errors,
    };
  }
}

export const s3Provider = new S3Provider();
