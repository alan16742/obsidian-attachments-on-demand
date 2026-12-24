import { AwsV4Signer } from "aws4fetch";
import {
  buildS3BucketBaseUrl,
  buildS3ObjectUrl,
  getParentRelativeDir,
  isExtensionAllowed,
  isSafeRelativePath,
  normalizeS3Prefix,
} from "../core/rules";
import {
  redactRuleSecrets,
  resolveS3Credentials,
  type SecretResolver,
} from "../core/secrets";
import type { S3Rule } from "../core/types";
import {
  deleteObjectsIndividually,
  formatProviderError,
  getHeaderIgnoreCase,
  isOkStatus,
  providerRequest,
  sendDeleteObject,
  sendPutObject,
  setHeaderIgnoreCase,
  TransferCancelledError,
} from "./http";
import { computeMd5Base64 } from "./md5";
import type {
  DeleteObjectsOptions,
  DirectoryListContext,
  ListContext,
  ObjectTransferContext,
  PreparedRequest,
  PrepareRequestInput,
  RemoteDeleteBatchResult,
  RemoteEntry,
  RemoteListResult,
  RemoteObjectStat,
  RemoteProvider,
} from "./types";
import { asXmlArray, asXmlText, isXmlRecord, parseXmlRoot } from "./xml";

const S3_URL_ERROR = "Invalid S3 endpoint or bucket configuration";

export const EMPTY_PAYLOAD_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export async function computePayloadSha256Hex(
  body?: ArrayBuffer | Uint8Array,
): Promise<string> {
  if (!body || body.byteLength === 0) {
    return EMPTY_PAYLOAD_SHA256;
  }
  const hashBuf = await globalThis.crypto.subtle.digest(
    "SHA-256",
    body as BufferSource,
  );
  const hashBytes = new Uint8Array(hashBuf);
  let hex = "";
  for (let i = 0; i < hashBytes.length; i++) {
    hex += hashBytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

const RESERVED_S3_CUSTOM_HEADERS = new Set([
  "authorization",
  "host",
  "x-amz-date",
  "x-amz-content-sha256",
  "x-amz-security-token",
]);

const CANONICAL_S3_HEADERS: Record<string, string> = {
  authorization: "Authorization",
  "content-md5": "Content-MD5",
  "x-amz-date": "X-Amz-Date",
  "x-amz-content-sha256": "X-Amz-Content-Sha256",
  "x-amz-security-token": "X-Amz-Security-Token",
  range: "Range",
};

const DEFAULT_MAX_PAGES = 10_000;
const S3_DELETE_BATCH_LIMIT = 1000;

function escapeXmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function buildS3DeleteObjectsXml(keys: string[]): string {
  const objects = keys
    .map((key) => `<Object><Key>${escapeXmlText(key)}</Key></Object>`)
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?><Delete xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Quiet>false</Quiet>${objects}</Delete>`;
}

export interface ParsedS3DeleteResult {
  deletedKeys: string[];
  errors: Array<{ key: string; code: string; message: string }>;
}

/**
 * Strictly parses an S3 DeleteObjects `<DeleteResult>` XML response.
 * Throws on malformed/non-DeleteResult XML or top-level S3 `<Error>` payloads.
 */
export function parseDeleteObjectsXml(xmlText: string): ParsedS3DeleteResult {
  if (!xmlText || !xmlText.trim()) {
    throw new Error("Empty S3 DeleteObjects XML response");
  }

  let parsedRoot;
  try {
    parsedRoot = parseXmlRoot(xmlText);
  } catch {
    throw new Error("Invalid S3 DeleteObjects XML response");
  }

  if (parsedRoot.rootName === "error") {
    const code = isXmlRecord(parsedRoot.value)
      ? asXmlText(parsedRoot.value.code)?.trim() || "Unknown"
      : "Unknown";
    throw new Error(`S3 error response: ${code}`);
  }

  if (parsedRoot.rootName !== "deleteresult") {
    throw new Error("Invalid S3 DeleteObjects XML response");
  }

  if (typeof parsedRoot.value === "string") {
    if (parsedRoot.value.trim() === "") {
      return { deletedKeys: [], errors: [] };
    }
    throw new Error("Invalid S3 DeleteObjects XML response");
  }

  const root = parsedRoot.value;
  const deletedKeys: string[] = [];
  for (const item of asXmlArray(root.deleted)) {
    if (!isXmlRecord(item)) continue;
    const key = asXmlText(item.key);
    if (key) deletedKeys.push(key);
  }

  const errors: Array<{ key: string; code: string; message: string }> = [];
  for (const item of asXmlArray(root.error)) {
    if (!isXmlRecord(item)) continue;
    const key = asXmlText(item.key) ?? "";
    const code = asXmlText(item.code)?.trim() || "Error";
    const message = asXmlText(item.message)?.trim() || code;
    errors.push({ key, code, message });
  }

  return { deletedKeys, errors };
}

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
 * Namespace-aware parser for S3 ListObjectsV2 XML responses powered by `saxes`.
 * Throws on non-ListBucketResult, truncated/malformed XML, or S3 <Error> payloads.
 */
export function parseListObjectsV2Xml(xmlText: string): ListObjectsV2Page {
  if (!xmlText || !xmlText.trim()) {
    throw new Error("Empty S3 ListObjectsV2 XML response");
  }

  let parsedRoot;
  try {
    parsedRoot = parseXmlRoot(xmlText);
  } catch {
    throw new Error("Invalid S3 ListObjectsV2 XML response");
  }

  if (parsedRoot.rootName === "error") {
    const code = isXmlRecord(parsedRoot.value)
      ? asXmlText(parsedRoot.value.code)?.trim() || "Unknown"
      : "Unknown";
    throw new Error(`S3 error response: ${code}`);
  }

  if (parsedRoot.rootName !== "listbucketresult") {
    throw new Error("Invalid S3 ListObjectsV2 XML response");
  }

  if (typeof parsedRoot.value === "string") {
    if (parsedRoot.value.trim() === "") {
      return { objects: [], isTruncated: false };
    }
    throw new Error("Invalid S3 ListObjectsV2 XML response");
  }

  const root = parsedRoot.value;
  const isUrlEncoded =
    asXmlText(root.encodingtype)?.trim().toLowerCase() === "url";
  const decodeValue = (raw: string): string =>
    isUrlEncoded ? decodeS3UrlEncoding(raw) : raw;

  const isTruncated =
    asXmlText(root.istruncated)?.trim().toLowerCase() === "true";
  const rawToken = asXmlText(root.nextcontinuationtoken)?.trim();
  const nextContinuationToken = rawToken ? decodeValue(rawToken) : undefined;

  const objects: S3ObjectEntry[] = [];
  for (const item of asXmlArray(root.contents)) {
    if (!isXmlRecord(item)) continue;

    // Do not trim leading/trailing spaces inside S3 keys; they are valid key characters.
    const rawKey = asXmlText(item.key);
    if (!rawKey) continue;
    const key = decodeValue(rawKey);
    if (!key) continue;

    const rawSize = asXmlText(item.size)?.trim();
    const size = rawSize && /^\d+$/.test(rawSize) ? Number(rawSize) : undefined;
    const etag = asXmlText(item.etag)?.trim() || undefined;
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
  if (!key || key.endsWith("/")) return null;

  const prefix = normalizeS3Prefix(rulePrefix);
  let relative: string;
  if (prefix) {
    const requiredPrefix = `${prefix}/`;
    if (!key.startsWith(requiredPrefix)) return null;
    relative = key.slice(requiredPrefix.length);
  } else {
    relative = key;
  }

  return isSafeRelativePath(relative) ? relative : null;
}

function buildS3FullKey(rule: S3Rule, relativePath: string): string {
  const cleanRel = relativePath.replace(/^\/+|\/+$/g, "");
  const prefix = normalizeS3Prefix(rule.prefix);
  return prefix ? `${prefix}/${cleanRel}` : cleanRel;
}

export interface BuildS3ListUrlOptions {
  continuationToken?: string;
  maxKeys?: number;
  /** Exact S3 prefix override (used verbatim without appending a trailing slash). */
  rawPrefix?: string;
  /** Optional hierarchy delimiter (e.g. "/" for shallow single-directory listing). */
  delimiter?: string;
}

export function buildS3ListUrl(
  rule: S3Rule,
  options: BuildS3ListUrlOptions = {},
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

  if (options.rawPrefix !== undefined) {
    if (options.rawPrefix) url.searchParams.set("prefix", options.rawPrefix);
  } else {
    const prefix = normalizeS3Prefix(rule.prefix);
    if (prefix) url.searchParams.set("prefix", `${prefix}/`);
  }
  if (options.delimiter) url.searchParams.set("delimiter", options.delimiter);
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
  request: PrepareRequestInput,
  secrets: SecretResolver,
  options: SignS3RequestOptions = {},
): Promise<PreparedRequest> {
  const { accessKeyId, secretAccessKey, sessionToken } = resolveS3Credentials(
    rule,
    secrets,
  );

  // Merge non-reserved custom headers first, then explicit request headers.
  const mergedHeaders: Record<string, string> = {};
  for (const [rawName, rawValue] of Object.entries(rule.customHeaders)) {
    const name = rawName.trim();
    if (!name || !rawValue || RESERVED_S3_CUSTOM_HEADERS.has(name.toLowerCase())) {
      continue;
    }
    setHeaderIgnoreCase(mergedHeaders, name, rawValue);
  }
  for (const [rawName, rawValue] of Object.entries(request.headers)) {
    const name = rawName.trim();
    if (name) setHeaderIgnoreCase(mergedHeaders, name, rawValue);
  }

  // Build the exact subset of headers signed by SigV4:
  // x-amz-content-sha256 (empty hash for GET/HEAD, real SHA-256 when body is provided),
  // Range (if present), and any x-amz-* headers.
  // Content-Type and transport/proxy headers remain unsigned so requestUrl normalization cannot break SigV4.
  const headersToSign: Record<string, string> = {
    "x-amz-content-sha256": await computePayloadSha256Hex(request.body),
  };

  const rangeHeader = getHeaderIgnoreCase(mergedHeaders, "range");
  if (rangeHeader) headersToSign["range"] = rangeHeader;

  const contentMd5Header = getHeaderIgnoreCase(mergedHeaders, "content-md5");
  if (contentMd5Header) headersToSign["content-md5"] = contentMd5Header;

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
    setHeaderIgnoreCase(finalHeaders, CANONICAL_S3_HEADERS[key] ?? key, value);
  });

  return { url: signed.url.toString(), headers: finalHeaders };
}

export class S3Provider implements RemoteProvider<S3Rule> {
  buildObjectUrl(rule: S3Rule, relativePath: string): string {
    return buildS3ObjectUrl(rule, relativePath);
  }

  async prepareRequest(
    rule: S3Rule,
    request: PrepareRequestInput,
    secrets: SecretResolver,
  ): Promise<PreparedRequest> {
    return signS3Request(rule, request, secrets);
  }

  private async fetchListPage(
    rule: S3Rule,
    listOptions: BuildS3ListUrlOptions,
    ctx: ObjectTransferContext,
    label: string,
    errorPrefix: string,
  ): Promise<ListObjectsV2Page> {
    const listUrl = buildS3ListUrl(rule, listOptions);
    if (!listUrl) throw new Error(S3_URL_ERROR);

    ctx.log?.(label, listUrl);
    const res = await providerRequest(this, rule, ctx, {
      url: listUrl,
      method: "GET",
      label,
    });
    if (!isOkStatus(res.status)) {
      throw formatProviderError(
        `${errorPrefix} failed with HTTP ${res.status}`,
        rule,
        ctx.secrets,
      );
    }
    return parseListObjectsV2Xml(res.text);
  }

  /**
   * Queries single-object existence and metadata via `ListObjectsV2(prefix=fullKey, max-keys=1)`.
   * Metadata query (avoids downloading object body, uniform across Desktop & Android, never hits HEAD 4xx bugs).
   * Lexicographical key ordering guarantees that if `fullKey` exists it is the first returned entry.
   */
  async statObject(
    rule: S3Rule,
    relativePath: string,
    ctx: ObjectTransferContext = {},
  ): Promise<RemoteObjectStat> {
    const fullKey = buildS3FullKey(rule, relativePath);
    if (!fullKey) throw new Error("Invalid S3 object key");

    const page = await this.fetchListPage(
      rule,
      { rawPrefix: fullKey, maxKeys: 1 },
      ctx,
      `S3 STAT ${relativePath}`,
      "S3 metadata probe",
    );
    const matched = page.objects.find((obj) => obj.key === fullKey);
    return matched
      ? { exists: true, contentLength: matched.size, etag: matched.etag }
      : { exists: false };
  }

  /**
   * Shallowly lists direct objects inside `relativeDir` via `ListObjectsV2(prefix=<dir/>, delimiter=/)`.
   * Returns null if pagination exceeds `ctx.maxPages` (or pagination metadata is invalid) so the caller
   * can fall back cleanly to per-file `statObject`.
   */
  async listDirectory(
    rule: S3Rule,
    relativeDir: string,
    ctx: DirectoryListContext = {},
  ): Promise<Map<string, RemoteObjectStat> | null> {
    const cleanDir = relativeDir.replace(/^\/+|\/+$/g, "");
    const dirPrefix = [normalizeS3Prefix(rule.prefix), cleanDir]
      .filter(Boolean)
      .join("/");
    const rawPrefix = dirPrefix ? `${dirPrefix}/` : "";
    const maxPages = Math.max(1, ctx.maxPages ?? DEFAULT_MAX_PAGES);

    const entries = new Map<string, RemoteObjectStat>();
    const seenTokens = new Set<string>();
    let continuationToken: string | undefined;
    let scannedPages = 0;

    while (!ctx.isCancelled?.()) {
      const page = await this.fetchListPage(
        rule,
        {
          rawPrefix,
          delimiter: "/",
          continuationToken,
          maxKeys: ctx.maxKeysPerPage,
        },
        ctx,
        `S3 LIST-DIR ${cleanDir || "/"} page ${scannedPages + 1}/${maxPages}`,
        "S3 directory list",
      );
      scannedPages++;

      for (const obj of page.objects) {
        const rel = extractRelativePathFromS3Key(obj.key, rule.prefix);
        if (!rel || getParentRelativeDir(rel) !== cleanDir) continue;
        entries.set(rel, {
          exists: true,
          contentLength: obj.size,
          etag: obj.etag,
        });
      }

      if (!page.isTruncated) return entries;
      if (scannedPages >= maxPages) {
        ctx.log?.(
          `S3 batch dir "${cleanDir || "/"}" exceeded maxPages budget (${maxPages}); falling back to per-file probe`,
        );
        return null;
      }
      if (!page.nextContinuationToken || seenTokens.has(page.nextContinuationToken)) {
        return null;
      }
      seenTokens.add(page.nextContinuationToken);
      continuationToken = page.nextContinuationToken;
    }

    return null;
  }

  async putObject(
    rule: S3Rule,
    relativePath: string,
    body: ArrayBuffer,
    ctx: ObjectTransferContext = {},
  ): Promise<void> {
    const url = this.buildObjectUrl(rule, relativePath);
    if (!url) throw new Error(S3_URL_ERROR);

    const res = await sendPutObject(this, rule, url, relativePath, body, ctx);
    if (!isOkStatus(res.status)) {
      throw formatProviderError(
        `HTTP ${res.status} while uploading ${relativePath}`,
        rule,
        ctx.secrets,
      );
    }
  }

  async deleteObject(
    rule: S3Rule,
    relativePath: string,
    ctx: ObjectTransferContext = {},
  ): Promise<void> {
    const url = this.buildObjectUrl(rule, relativePath);
    if (!url) throw new Error(S3_URL_ERROR);
    await sendDeleteObject(this, rule, url, relativePath, ctx);
  }

  /**
   * Deletes one or more S3 objects. Uses single DELETE for 1 object, and S3 batch
   * `POST ?delete` (`DeleteObjects`, up to 1000 keys / 1 RTT) for multiple objects,
   * falling back to concurrent single DELETEs if a gateway returns 405/501.
   */
  async deleteObjects(
    rule: S3Rule,
    relativePaths: string[],
    ctx: DeleteObjectsOptions = {},
  ): Promise<RemoteDeleteBatchResult> {
    const uniquePaths = Array.from(new Set(relativePaths.filter(Boolean)));
    if (uniquePaths.length === 0) return { deleted: [], failed: [] };
    if (uniquePaths.length === 1) {
      return deleteObjectsIndividually(this, rule, uniquePaths, ctx);
    }

    const bucketBase = buildS3BucketBaseUrl(rule);
    if (!bucketBase) {
      const err = S3_URL_ERROR;
      return {
        deleted: [],
        failed: uniquePaths.map((relativePath) => ({ relativePath, error: err })),
      };
    }

    const baseForQuery = rule.pathStyle
      ? bucketBase
      : bucketBase.endsWith("/")
        ? bucketBase
        : `${bucketBase}/`;
    const deleteUrl = `${baseForQuery}?delete`;

    const deleted: string[] = [];
    const failed: Array<{ relativePath: string; error: string }> = [];

    for (let offset = 0; offset < uniquePaths.length; offset += S3_DELETE_BATCH_LIMIT) {
      if (ctx.isCancelled?.()) break;
      const chunk = uniquePaths.slice(offset, offset + S3_DELETE_BATCH_LIMIT);
      const keyToRel = new Map<string, string>();
      const keys: string[] = [];

      for (const rel of chunk) {
        const fullKey = buildS3FullKey(rule, rel);
        if (!fullKey) {
          failed.push({ relativePath: rel, error: "Invalid S3 object key" });
          continue;
        }
        keyToRel.set(fullKey, rel);
        keys.push(fullKey);
      }
      if (keys.length === 0) continue;

      const xml = buildS3DeleteObjectsXml(keys);
      const bytes = new TextEncoder().encode(xml);
      const body = bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      );
      const contentMd5 = computeMd5Base64(bytes);

      try {
        const res = await providerRequest(this, rule, ctx, {
          url: deleteUrl,
          method: "POST",
          headers: { "Content-MD5": contentMd5 },
          body,
          contentType: "application/xml",
          label: `S3 DeleteObjects (${keys.length} keys)`,
        });

        if (res.status === 405 || res.status === 501) {
          ctx.log?.(
            `S3 DeleteObjects returned HTTP ${res.status}; falling back to per-file DELETE`,
          );
          const fallback = await deleteObjectsIndividually(
            this,
            rule,
            keys.map((k) => keyToRel.get(k)!),
            ctx,
          );
          deleted.push(...fallback.deleted);
          failed.push(...fallback.failed);
          continue;
        }

        if (!isOkStatus(res.status)) {
          const msg = formatProviderError(
            `S3 DeleteObjects failed with HTTP ${res.status}`,
            rule,
            ctx.secrets,
          ).message;
          for (const key of keys) {
            failed.push({ relativePath: keyToRel.get(key)!, error: msg });
          }
          continue;
        }

        const parsed = parseDeleteObjectsXml(res.text);
        const errorByRel = new Map<string, string>();
        for (const errItem of parsed.errors) {
          const rel = keyToRel.get(errItem.key);
          if (rel) {
            const detail =
              errItem.message && errItem.message !== errItem.code
                ? `${errItem.code}: ${errItem.message}`
                : errItem.code;
            errorByRel.set(
              rel,
              redactRuleSecrets(detail, rule, ctx.secrets),
            );
          }
        }

        for (const key of keys) {
          const rel = keyToRel.get(key)!;
          const errMsg = errorByRel.get(rel);
          if (errMsg) {
            failed.push({ relativePath: rel, error: errMsg });
          } else {
            deleted.push(rel);
          }
        }
      } catch (err) {
        if (err instanceof TransferCancelledError || ctx.isCancelled?.()) {
          break;
        }
        const msg = formatProviderError(
          err instanceof Error ? err.message : String(err),
          rule,
          ctx.secrets,
        ).message;
        for (const key of keys) {
          failed.push({ relativePath: keyToRel.get(key)!, error: msg });
        }
      }
    }

    return { deleted, failed };
  }

  async list(rule: S3Rule, ctx: ListContext): Promise<RemoteListResult> {
    const errors: string[] = [];
    const entriesByPath = new Map<string, RemoteEntry>();
    const seenTokens = new Set<string>();
    let continuationToken: string | undefined;
    let scannedPages = 0;
    let complete = false;

    while (!ctx.isCancelled()) {
      if (scannedPages >= DEFAULT_MAX_PAGES) {
        errors.push(`S3 ListObjectsV2 exceeded max page limit (${DEFAULT_MAX_PAGES})`);
        break;
      }

      const pageLabel = `S3 ListObjectsV2 page ${scannedPages + 1}`;
      let page: ListObjectsV2Page;
      try {
        page = await this.fetchListPage(
          rule,
          { continuationToken, maxKeys: ctx.maxKeysPerPage },
          ctx,
          pageLabel,
          pageLabel,
        );
      } catch (err) {
        if (err instanceof TransferCancelledError || ctx.isCancelled()) break;
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(redactRuleSecrets(msg, rule, ctx.secrets));
        break;
      }

      scannedPages++;
      for (const obj of page.objects) {
        const rel = extractRelativePathFromS3Key(obj.key, rule.prefix);
        if (!rel || !isExtensionAllowed(rel, ctx.extensions)) continue;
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
