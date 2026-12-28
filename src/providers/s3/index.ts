import { ConcurrencyLimiter } from "../../core/concurrency-limiter";
import {
  buildRemoteVersion,
  buildS3BucketBaseUrl,
  buildS3ObjectUrl,
  errorMessage,
  getParentRelativeDir,
  isExtensionAllowed,
  isSafeRelativePath,
  normalizeS3Prefix,
  trimSlashes,
} from "../../core/rules";
import { redactRuleSecrets, type SecretResolver } from "../../core/secrets";
import type { S3Rule } from "../../core/types";
import {
  deleteObjectsIndividually,
  formatProviderError,
  getHeaderIgnoreCase,
  isOkStatus,
  providerRequest,
  sendDeleteObject,
  sendPutObject,
  toPutObjectResult,
  TransferCancelledError,
} from "../shared/http";
import { computeMd5Base64 } from "../shared/md5";
import type {
  DeleteObjectsOptions,
  DirectoryListContext,
  ListContext,
  MultipartUploadConfig,
  ObjectTransferContext,
  PreparedRequest,
  PrepareRequestInput,
  PutObjectOptions,
  PutObjectResult,
  RemoteDeleteBatchResult,
  RemoteEntry,
  RemoteListResult,
  RemoteObjectStat,
  RemoteProvider,
} from "../types";
import { signS3Request } from "./signing";
import {
  buildCompleteMultipartUploadXml,
  buildS3DeleteObjectsXml,
  parseCompleteMultipartUploadResult,
  parseDeleteObjectsXml,
  parseInitiateMultipartUploadId,
  parseListObjectsV2Xml,
  type ListObjectsV2Page,
} from "./xml";

export {
  computePayloadSha256Hex,
  EMPTY_PAYLOAD_SHA256,
  signS3Request,
  type SignS3RequestOptions,
} from "./signing";
export {
  buildS3DeleteObjectsXml,
  parseDeleteObjectsXml,
  parseListObjectsV2Xml,
  type ListObjectsV2Page,
  type ParsedS3DeleteResult,
  type S3ObjectEntry,
} from "./xml";

const S3_URL_ERROR = "Invalid S3 endpoint or bucket configuration";
const S3_MAX_MULTIPART_PARTS = 10_000;
const DEFAULT_MAX_PAGES = 10_000;
const S3_DELETE_BATCH_LIMIT = 1000;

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
  const cleanRel = trimSlashes(relativePath);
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
      ? {
          exists: true,
          contentLength: matched.size,
          etag: matched.etag,
          lastModified: matched.lastModified,
        }
      : { exists: false };
  }

  private async paginateListObjects(
    rule: S3Rule,
    ctx: ObjectTransferContext & { maxKeysPerPage?: number; maxPages?: number },
    baseOptions: Omit<BuildS3ListUrlOptions, "continuationToken" | "maxKeys">,
    pageLabel: (pageNum: number, maxPages: number) => string,
    errorPrefix: (pageNum: number) => string,
    onObject: (obj: ListObjectsV2Page["objects"][number]) => void,
  ): Promise<{ scannedPages: number; complete: boolean; error?: string }> {
    const maxPages = Math.max(1, ctx.maxPages ?? DEFAULT_MAX_PAGES);
    const seenTokens = new Set<string>();
    let continuationToken: string | undefined;
    let scannedPages = 0;

    while (!ctx.isCancelled?.()) {
      if (scannedPages >= maxPages) {
        return {
          scannedPages,
          complete: false,
          error: `S3 ListObjectsV2 exceeded max page limit (${maxPages})`,
        };
      }
      const pageNum = scannedPages + 1;
      const page = await this.fetchListPage(
        rule,
        { ...baseOptions, continuationToken, maxKeys: ctx.maxKeysPerPage },
        ctx,
        pageLabel(pageNum, maxPages),
        errorPrefix(pageNum),
      );
      scannedPages++;
      for (const obj of page.objects) onObject(obj);

      if (!page.isTruncated) return { scannedPages, complete: true };
      if (!page.nextContinuationToken) {
        return {
          scannedPages,
          complete: false,
          error: `S3 ListObjectsV2 page ${scannedPages} was truncated without NextContinuationToken`,
        };
      }
      if (seenTokens.has(page.nextContinuationToken)) {
        return {
          scannedPages,
          complete: false,
          error: "S3 ListObjectsV2 pagination token loop detected",
        };
      }
      seenTokens.add(page.nextContinuationToken);
      continuationToken = page.nextContinuationToken;
    }

    return { scannedPages, complete: false };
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
    const cleanDir = trimSlashes(relativeDir);
    const dirPrefix = [normalizeS3Prefix(rule.prefix), cleanDir]
      .filter(Boolean)
      .join("/");
    const rawPrefix = dirPrefix ? `${dirPrefix}/` : "";
    const entries = new Map<string, RemoteObjectStat>();

    const res = await this.paginateListObjects(
      rule,
      ctx,
      { rawPrefix, delimiter: "/" },
      (n, max) => `S3 LIST-DIR ${cleanDir || "/"} page ${n}/${max}`,
      () => "S3 directory list",
      (obj) => {
        const rel = extractRelativePathFromS3Key(obj.key, rule.prefix);
        if (!rel || getParentRelativeDir(rel) !== cleanDir) return;
        entries.set(rel, {
          exists: true,
          contentLength: obj.size,
          etag: obj.etag,
          lastModified: obj.lastModified,
        });
      },
    );
    if (!res.complete && res.error?.includes("max page limit")) {
      ctx.log?.(
        `S3 batch dir "${cleanDir || "/"}" exceeded maxPages budget (${Math.max(1, ctx.maxPages ?? DEFAULT_MAX_PAGES)}); falling back to per-file probe`,
      );
    }
    return res.complete ? entries : null;
  }

  async putObject(
    rule: S3Rule,
    relativePath: string,
    body: ArrayBuffer,
    ctx: PutObjectOptions = {},
  ): Promise<PutObjectResult> {
    const url = this.buildObjectUrl(rule, relativePath);
    if (!url) throw new Error(S3_URL_ERROR);

    if (ctx.multipart) {
      return this.putObjectMultipart(
        rule,
        url,
        relativePath,
        body,
        ctx.multipart,
        ctx,
      );
    }

    const res = await sendPutObject(this, rule, url, relativePath, body, ctx);
    if (!isOkStatus(res.status)) {
      throw formatProviderError(
        `HTTP ${res.status} while uploading ${relativePath}`,
        rule,
        ctx.secrets,
      );
    }
    return toPutObjectResult(res.headers, body.byteLength);
  }

  private async putObjectMultipart(
    rule: S3Rule,
    url: string,
    relativePath: string,
    body: ArrayBuffer,
    multipart: MultipartUploadConfig,
    ctx: ObjectTransferContext,
  ): Promise<PutObjectResult> {
    const chunkSizeBytes = multipart.chunkSizeBytes;
    const initRes = await providerRequest(this, rule, ctx, {
      url: `${url}?uploads`,
      method: "POST",
      contentType: "application/octet-stream",
      label: `S3 InitiateMultipartUpload ${relativePath}`,
    });
    if (!isOkStatus(initRes.status)) {
      throw formatProviderError(
        `HTTP ${initRes.status} while initiating multipart upload for ${relativePath}`,
        rule,
        ctx.secrets,
      );
    }

    let uploadId: string;
    try {
      uploadId = parseInitiateMultipartUploadId(initRes.text);
    } catch (err) {
      throw formatProviderError(errorMessage(err), rule, ctx.secrets);
    }

    const encodedUploadId = encodeURIComponent(uploadId);
    const effectiveChunkSize = Math.max(
      Math.floor(chunkSizeBytes),
      Math.ceil(body.byteLength / S3_MAX_MULTIPART_PARTS),
    );
    const partCount = Math.ceil(body.byteLength / effectiveChunkSize);
    const concurrency = Math.max(
      1,
      Math.floor(multipart.chunkConcurrency ?? 3),
    );
    const limiter = new ConcurrencyLimiter(() => concurrency);

    ctx.log?.(
      `S3 multipart upload started for ${relativePath}: ${body.byteLength} bytes across ${partCount} part(s) (chunk=${effectiveChunkSize}, concurrency=${concurrency})`,
    );

    const abortQuietly = async (): Promise<void> => {
      try {
        await providerRequest(
          this,
          rule,
          {
            ...ctx,
            // Always try to abort even when the caller cancelled the upload.
            isCancelled: () => false,
          },
          {
            url: `${url}?uploadId=${encodedUploadId}`,
            method: "DELETE",
            label: `S3 AbortMultipartUpload ${relativePath}`,
          },
        );
      } catch (abortErr) {
        ctx.log?.(
          `S3 AbortMultipartUpload failed for ${relativePath}:`,
          redactRuleSecrets(errorMessage(abortErr), rule, ctx.secrets),
        );
      }
    };

    try {
      const partTasks: Array<Promise<{ partNumber: number; etag: string }>> = [];
      for (let i = 0; i < partCount; i++) {
        const partNumber = i + 1;
        const start = i * effectiveChunkSize;
        const end = Math.min(body.byteLength, start + effectiveChunkSize);
        const partBody = body.slice(start, end);

        partTasks.push(
          (async () => {
            await limiter.acquire();
            try {
              if (ctx.isCancelled?.()) {
                throw new TransferCancelledError();
              }
              const partRes = await providerRequest(this, rule, ctx, {
                url: `${url}?partNumber=${partNumber}&uploadId=${encodedUploadId}`,
                method: "PUT",
                body: partBody,
                contentType: "application/octet-stream",
                label: `S3 UploadPart ${relativePath} #${partNumber}/${partCount}`,
              });
              if (!isOkStatus(partRes.status)) {
                throw formatProviderError(
                  `HTTP ${partRes.status} while uploading part ${partNumber} of ${relativePath}`,
                  rule,
                  ctx.secrets,
                );
              }
              const etag = getHeaderIgnoreCase(partRes.headers, "etag")?.trim();
              if (!etag) {
                throw formatProviderError(
                  `Missing ETag for part ${partNumber} of ${relativePath}`,
                  rule,
                  ctx.secrets,
                );
              }
              return { partNumber, etag };
            } finally {
              limiter.release();
            }
          })(),
        );
      }

      const uploadedParts = await Promise.all(partTasks);
      uploadedParts.sort((a, b) => a.partNumber - b.partNumber);

      if (ctx.isCancelled?.()) {
        throw new TransferCancelledError();
      }

      const xmlBytes = new TextEncoder().encode(
        buildCompleteMultipartUploadXml(uploadedParts),
      );
      const completeBody = xmlBytes.buffer.slice(
        xmlBytes.byteOffset,
        xmlBytes.byteOffset + xmlBytes.byteLength,
      );
      const completeRes = await providerRequest(this, rule, ctx, {
        url: `${url}?uploadId=${encodedUploadId}`,
        method: "POST",
        body: completeBody,
        contentType: "application/xml",
        label: `S3 CompleteMultipartUpload ${relativePath}`,
      });
      if (!isOkStatus(completeRes.status)) {
        throw formatProviderError(
          `HTTP ${completeRes.status} while completing multipart upload for ${relativePath}`,
          rule,
          ctx.secrets,
        );
      }

      const parsed = completeRes.text?.trim()
        ? parseCompleteMultipartUploadResult(completeRes.text)
        : {};
      if (parsed.error) {
        throw formatProviderError(
          `S3 CompleteMultipartUpload failed for ${relativePath}: ${parsed.error}`,
          rule,
          ctx.secrets,
        );
      }

      const etag =
        parsed.etag ??
        (getHeaderIgnoreCase(completeRes.headers, "etag")?.trim() || undefined);
      const lastModified =
        getHeaderIgnoreCase(completeRes.headers, "last-modified")?.trim() ||
        undefined;
      return {
        etag,
        lastModified,
        remoteVersion: buildRemoteVersion({
          etag,
          size: body.byteLength,
          lastModified,
        }),
      };
    } catch (err) {
      await abortQuietly();
      throw err;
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
          errorMessage(err),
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
    let scannedPages = 0;
    let complete = false;

    try {
      const res = await this.paginateListObjects(
        rule,
        ctx,
        {},
        (n) => `S3 ListObjectsV2 page ${n}`,
        (n) => `S3 ListObjectsV2 page ${n}`,
        (obj) => {
          const rel = extractRelativePathFromS3Key(obj.key, rule.prefix);
          if (!rel || !isExtensionAllowed(rel, ctx.extensions)) return;
          entriesByPath.set(rel, {
            relativePath: rel,
            size: obj.size,
            etag: obj.etag,
            lastModified: obj.lastModified,
          });
        },
      );
      scannedPages = res.scannedPages;
      complete = res.complete;
      if (res.error) errors.push(res.error);
    } catch (err) {
      if (!(err instanceof TransferCancelledError) && !ctx.isCancelled()) {
        errors.push(redactRuleSecrets(errorMessage(err), rule, ctx.secrets));
      }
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
