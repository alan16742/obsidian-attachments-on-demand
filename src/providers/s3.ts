import { AwsV4Signer } from "aws4fetch";
import { requestUrl } from "obsidian";
import {
  buildS3BucketBaseUrl,
  buildS3ObjectUrl,
  isExtensionAllowed,
  isRuleConfigured,
  normalizeS3Prefix,
} from "../rules";
import {
  EMPTY_SECRET_RESOLVER,
  redactRuleSecrets,
  resolveS3Credentials,
  type SecretResolver,
} from "../secrets";
import type { S3Rule } from "../types";
import {
  getHeaderIgnoreCase,
  requestWithRetry,
  sendPutObject,
  setHeaderIgnoreCase,
  TransferCancelledError,
} from "./http";
import type {
  DirectoryListContext,
  ListContext,
  ObjectTransferContext,
  PreparedRequest,
  PrepareRequestInput,
  RemoteEntry,
  RemoteListResult,
  RemoteObjectStat,
  RemoteProvider,
} from "./types";
import {
  asXmlArray,
  asXmlText,
  isXmlRecord,
  parseXmlRoot,
} from "./xml";

const S3_CONFIG_ERROR =
  "S3 rule requires valid localFolder, endpoint, bucket, Access Key ID, and Secret Access Key";

export const EMPTY_PAYLOAD_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export async function computePayloadSha256Hex(
  body?: ArrayBuffer | Uint8Array,
): Promise<string> {
  if (!body || body.byteLength === 0) {
    return EMPTY_PAYLOAD_SHA256;
  }
  const bytes =
    body instanceof Uint8Array
      ? new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
      : new Uint8Array(body);
  // Copy only if backed by a SharedArrayBuffer or slice view if needed for subtle.digest compatibility.
  const digestInput =
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength &&
    bytes.buffer instanceof ArrayBuffer
      ? bytes.buffer
      : bytes.slice().buffer;
  const hashBuf = await globalThis.crypto.subtle.digest("SHA-256", digestInput);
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

  const encodingType = asXmlText(root.encodingtype)?.trim().toLowerCase();
  const isUrlEncoded = encodingType === "url";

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
    const parsedSize = rawSize && /^\d+$/.test(rawSize) ? Number(rawSize) : undefined;

    const rawEtag = asXmlText(item.etag)?.trim();
    const etag = rawEtag || undefined;

    objects.push({ key, size: parsedSize, etag });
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

function getParentRelativeDir(relativePath: string): string {
  const clean = relativePath.replace(/^\/+|\/+$/g, "");
  const slash = clean.lastIndexOf("/");
  return slash > 0 ? clean.slice(0, slash) : "";
}

function buildS3FullKey(rule: S3Rule, relativePath: string): string {
  const cleanRel = relativePath.replace(/^\/+|\/+$/g, "");
  const prefix = normalizeS3Prefix(rule.prefix);
  return prefix ? `${prefix}/${cleanRel}` : cleanRel;
}

export function buildS3ListUrl(
  rule: S3Rule,
  options: {
    continuationToken?: string;
    maxKeys?: number;
    /** Exact S3 prefix override (used verbatim without appending a trailing slash). */
    rawPrefix?: string;
    /** Optional hierarchy delimiter (e.g. "/" for shallow single-directory listing). */
    delimiter?: string;
  } = {},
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
    if (options.rawPrefix) {
      url.searchParams.set("prefix", options.rawPrefix);
    }
  } else {
    const prefix = normalizeS3Prefix(rule.prefix);
    if (prefix) {
      url.searchParams.set("prefix", `${prefix}/`);
    }
  }
  if (options.delimiter) {
    url.searchParams.set("delimiter", options.delimiter);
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
  // x-amz-content-sha256 (empty hash for GET/HEAD, real SHA-256 when body is provided),
  // Range (if present), and any x-amz-* headers.
  // Content-Type and transport/proxy headers remain unsigned so requestUrl normalization cannot break SigV4.
  const payloadSha256 = await computePayloadSha256Hex(request.body);
  const headersToSign: Record<string, string> = {
    "x-amz-content-sha256": payloadSha256,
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

  getConfigError(rule: S3Rule, secrets?: SecretResolver): string | null {
    return this.isRuleConfigured(rule, secrets) ? null : S3_CONFIG_ERROR;
  }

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

  /**
   * Queries single-object existence and metadata via `ListObjectsV2(prefix=fullKey, max-keys=1)`.
   * Pure metadata query (0 bytes body, uniform across Desktop & Android, never hits HEAD 4xx bugs).
   * Lexicographical key ordering guarantees that if `fullKey` exists it is the first returned entry.
   */
  async statObject(
    rule: S3Rule,
    relativePath: string,
    ctx: ObjectTransferContext = {},
  ): Promise<RemoteObjectStat> {
    const fullKey = buildS3FullKey(rule, relativePath);
    const listUrl = buildS3ListUrl(rule, {
      rawPrefix: fullKey,
      maxKeys: 1,
    });
    if (!fullKey || !listUrl) {
      throw new Error(S3_CONFIG_ERROR);
    }

    const doRequest = ctx.requestFn ?? requestUrl;
    const secrets = ctx.secrets ?? EMPTY_SECRET_RESOLVER;
    const isCancelled = ctx.isCancelled ?? (() => false);
    const log = ctx.log ?? (() => {});

    const res = await requestWithRetry({
      doRequest,
      buildParam: async () => {
        const prepared = await this.prepareRequest(
          rule,
          { url: listUrl, method: "GET", headers: {} },
          secrets,
        );
        return {
          url: prepared.url,
          method: "GET",
          headers: prepared.headers,
          throw: false,
        };
      },
      rule,
      secrets,
      isCancelled,
      log,
      label: `S3 STAT ${relativePath}`,
      retryDelayBaseMs: ctx.retryDelayBaseMs,
    });

    if (res.status < 200 || res.status >= 300) {
      throw new Error(
        redactRuleSecrets(
          `S3 metadata probe failed with HTTP ${res.status}`,
          rule,
          secrets,
        ),
      );
    }

    const page = parseListObjectsV2Xml(res.text);
    const matched = page.objects.find((obj) => obj.key === fullKey);
    if (!matched) {
      return { exists: false };
    }
    return {
      exists: true,
      contentLength: matched.size,
      etag: matched.etag,
    };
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
    const rulePrefix = normalizeS3Prefix(rule.prefix);
    const dirPrefix = [rulePrefix, cleanDir].filter(Boolean).join("/");
    const rawPrefix = dirPrefix ? `${dirPrefix}/` : "";

    const doRequest = ctx.requestFn ?? requestUrl;
    const secrets = ctx.secrets ?? EMPTY_SECRET_RESOLVER;
    const isCancelled = ctx.isCancelled ?? (() => false);
    const log = ctx.log ?? (() => {});
    const maxPages = Math.max(
      1,
      Math.floor(ctx.maxPages ?? DEFAULT_MAX_PAGES),
    );

    const entries = new Map<string, RemoteObjectStat>();
    const seenTokens = new Set<string>();
    let continuationToken: string | undefined;
    let scannedPages = 0;

    while (!isCancelled()) {
      const listUrl = buildS3ListUrl(rule, {
        rawPrefix,
        delimiter: "/",
        continuationToken,
        maxKeys: ctx.maxKeysPerPage,
      });
      if (!listUrl) {
        throw new Error(S3_CONFIG_ERROR);
      }

      log(
        `S3 ListObjectsV2 (batch dir "${cleanDir || "/"}" page ${scannedPages + 1}/${maxPages})`,
        listUrl,
      );
      const res = await requestWithRetry({
        doRequest,
        buildParam: async () => {
          const prepared = await this.prepareRequest(
            rule,
            { url: listUrl, method: "GET", headers: {} },
            secrets,
          );
          return {
            url: prepared.url,
            method: "GET",
            headers: prepared.headers,
            throw: false,
          };
        },
        rule,
        secrets,
        isCancelled,
        log,
        label: `S3 LIST-DIR ${cleanDir || "/"} page ${scannedPages + 1}`,
        retryDelayBaseMs: ctx.retryDelayBaseMs,
      });

      if (res.status < 200 || res.status >= 300) {
        throw new Error(
          redactRuleSecrets(
            `S3 directory list failed with HTTP ${res.status}`,
            rule,
            secrets,
          ),
        );
      }

      const page = parseListObjectsV2Xml(res.text);
      scannedPages++;

      for (const obj of page.objects) {
        const rel = extractRelativePathFromS3Key(obj.key, rule.prefix);
        if (!rel) continue;
        if (getParentRelativeDir(rel) !== cleanDir) continue;
        entries.set(rel, {
          exists: true,
          contentLength: obj.size,
          etag: obj.etag,
        });
      }

      if (!page.isTruncated) {
        return entries;
      }

      if (scannedPages >= maxPages) {
        log(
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
    if (!url) {
      throw new Error(S3_CONFIG_ERROR);
    }
    const secrets = ctx.secrets ?? EMPTY_SECRET_RESOLVER;
    const res = await sendPutObject(this, rule, url, relativePath, body, ctx);
    if (res.status < 200 || res.status >= 300) {
      throw new Error(
        redactRuleSecrets(
          `HTTP ${res.status} while uploading ${relativePath}`,
          rule,
          secrets,
        ),
      );
    }
  }

  async list(rule: S3Rule, ctx: ListContext): Promise<RemoteListResult> {
    const configErr = this.getConfigError(rule, ctx.secrets);
    if (configErr) {
      return {
        entries: [],
        scannedDirs: 0,
        complete: false,
        errors: [configErr],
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

      let res;
      try {
        res = await requestWithRetry({
          doRequest: ctx.requestFn,
          buildParam: async () => {
            const prepared = await this.prepareRequest(
              rule,
              {
                url: listUrl,
                method: "GET",
                headers: {},
              },
              ctx.secrets,
            );
            return {
              url: prepared.url,
              method: "GET",
              headers: prepared.headers,
              throw: false,
            };
          },
          rule,
          secrets: ctx.secrets,
          isCancelled: ctx.isCancelled,
          log: ctx.log,
          label: `S3 ListObjectsV2 page ${scannedPages + 1}`,
          retryDelayBaseMs: ctx.retryDelayBaseMs,
        });
      } catch (err) {
        if (err instanceof TransferCancelledError || ctx.isCancelled()) {
          break;
        }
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
