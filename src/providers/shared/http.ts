import {
  requestUrl,
  type RequestUrlParam,
  type RequestUrlResponse,
} from "obsidian";
import {
  buildRemoteVersion,
  errorMessage,
  trimSlashes,
} from "../../core/rules";
import { ConcurrencyLimiter } from "../../core/concurrency-limiter";
import { EMPTY_SECRET_RESOLVER, type SecretResolver } from "../../core/secrets";
import type { FolderRule, WebDavRule } from "../../core/types";
import { redactRuleSecrets, resolveRuleSecret } from "../descriptors";
import type {
  DeleteObjectsOptions,
  ObjectTransferContext,
  PutObjectResult,
  RemoteDeleteBatchResult,
  RemoteProvider,
  RequestUrlFn,
} from "../types";

export function toPutObjectResult(
  headers: Record<string, string> | undefined,
  byteLength: number,
): PutObjectResult {
  const etag = getHeaderIgnoreCase(headers, "etag")?.trim() || undefined;
  const lastModified =
    getHeaderIgnoreCase(headers, "last-modified")?.trim() || undefined;
  return {
    etag,
    lastModified,
    remoteVersion: buildRemoteVersion({
      etag,
      size: byteLength,
      lastModified,
    }),
  };
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function encodeBasicAuth(username: string, password: string): string {
  return `Basic ${bytesToBase64(new TextEncoder().encode(`${username}:${password}`))}`;
}

export function isOkStatus(status: number): boolean {
  return status >= 200 && status < 300;
}

export function formatProviderError(
  message: string,
  rule: FolderRule,
  secrets: SecretResolver = EMPTY_SECRET_RESOLVER,
): Error {
  return new Error(redactRuleSecrets(message, rule, secrets));
}

export function assertOkStatus(
  status: number,
  message: string,
  rule: FolderRule,
  secrets: SecretResolver = EMPTY_SECRET_RESOLVER,
): void {
  if (!isOkStatus(status)) throw formatProviderError(message, rule, secrets);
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

export function applyHeaders(
  target: Record<string, string>,
  source: Record<string, string>,
  options: {
    skipEmptyValue?: boolean;
    reservedLowerNames?: ReadonlySet<string>;
  } = {},
): Record<string, string> {
  for (const [rawName, rawValue] of Object.entries(source)) {
    const name = rawName.trim();
    if (!name) continue;
    if (options.skipEmptyValue && !rawValue) continue;
    if (options.reservedLowerNames?.has(name.toLowerCase())) continue;
    setHeaderIgnoreCase(target, name, rawValue);
  }
  return target;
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

export function buildRuleAuthHeaders(
  rule: WebDavRule,
  secrets: SecretResolver,
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (rule.useBasicAuth) {
    const username = rule.username ?? "";
    const passwordSecretId = rule.passwordSecretId?.trim() ?? "";
    if (!username.trim() && !passwordSecretId) {
      throw new Error(
        "WebDAV Basic Auth is enabled, but neither username nor password secret is configured",
      );
    }
    headers["Authorization"] = encodeBasicAuth(
      username,
      resolveRuleSecret(rule, "passwordSecretId", secrets) ?? "",
    );
  }
  return applyHeaders(headers, rule.customHeaders, { skipEmptyValue: true });
}

interface ContentRangeInfo {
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

const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_BASE_MS = 400;

export class TransferCancelledError extends Error {
  constructor(message = "Transfer cancelled") {
    super(message);
    this.name = "TransferCancelledError";
  }
}

interface RequestWithRetryOptions {
  doRequest: RequestUrlFn;
  buildParam: () => Promise<RequestUrlParam>;
  rule: FolderRule;
  secrets: SecretResolver;
  isCancelled: () => boolean;
  log: (msg: string, ...args: unknown[]) => void;
  label: string;
  retryDelayBaseMs?: number;
}

/**
 * Shared HTTP retry helper with exponential backoff for transient statuses (408/429/5xx)
 * and network errors, redacting rule secrets from thrown error messages.
 */
export async function requestWithRetry(
  options: RequestWithRetryOptions,
): Promise<RequestUrlResponse> {
  const {
    doRequest,
    buildParam,
    rule,
    secrets,
    isCancelled,
    log,
    label,
    retryDelayBaseMs = DEFAULT_RETRY_DELAY_BASE_MS,
  } = options;

  for (let attempt = 1; ; attempt++) {
    if (isCancelled()) throw new TransferCancelledError();
    // Let local request-building errors (e.g. missing credentials/secrets) fail immediately without retrying.
    const param = await buildParam();
    if (isCancelled()) throw new TransferCancelledError();
    try {
      const res = await doRequest(param);
      if (
        !RETRYABLE_HTTP_STATUSES.has(res.status) ||
        attempt === MAX_ATTEMPTS
      ) {
        return res;
      }
      log(
        `${label}: transient HTTP ${res.status} (attempt ${attempt}/${MAX_ATTEMPTS}), retrying...`,
      );
    } catch (err) {
      if (err instanceof TransferCancelledError || isCancelled()) {
        throw new TransferCancelledError();
      }
      const safeErr = formatProviderError(errorMessage(err), rule, secrets);
      if (attempt === MAX_ATTEMPTS) throw safeErr;
      log(
        `${label}: network error (attempt ${attempt}/${MAX_ATTEMPTS}), retrying...`,
        safeErr.message,
      );
    }
    if (retryDelayBaseMs > 0) {
      const delayMs = retryDelayBaseMs * Math.pow(3, attempt - 1);
      await new Promise((r) => window.setTimeout(r, delayMs));
    }
  }
}

export interface ProviderRequestOptions {
  url: string;
  method: string;
  headers?: Record<string, string>;
  body?: ArrayBuffer | Uint8Array | string;
  contentType?: string;
  label: string;
}

function toArrayBufferBody(
  body: ArrayBuffer | Uint8Array | string | undefined,
): ArrayBuffer | undefined {
  if (body === undefined) return undefined;
  if (body instanceof ArrayBuffer) return body;
  const bytes =
    typeof body === "string" ? new TextEncoder().encode(body) : body;
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes.buffer;
  }
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
}

export async function providerRequest<TRule extends FolderRule>(
  provider: RemoteProvider<TRule>,
  rule: TRule,
  ctx: ObjectTransferContext,
  req: ProviderRequestOptions,
): Promise<RequestUrlResponse> {
  const secrets = ctx.secrets ?? EMPTY_SECRET_RESOLVER;
  const rawBody = toArrayBufferBody(req.body);
  return requestWithRetry({
    doRequest: ctx.requestFn ?? requestUrl,
    buildParam: async () => {
      const prepared = await provider.prepareRequest(
        rule,
        {
          url: req.url,
          method: req.method,
          headers: req.headers ?? {},
          body: rawBody,
        },
        secrets,
      );
      return {
        url: prepared.url,
        method: req.method,
        headers: prepared.headers,
        ...(rawBody !== undefined ? { body: rawBody } : {}),
        ...(req.contentType ? { contentType: req.contentType } : {}),
        throw: false,
      };
    },
    rule,
    secrets,
    isCancelled: ctx.isCancelled ?? (() => false),
    log: ctx.log ?? (() => {}),
    label: req.label,
    retryDelayBaseMs: ctx.retryDelayBaseMs,
  });
}

export async function sendPutObject<TRule extends FolderRule>(
  provider: RemoteProvider<TRule>,
  rule: TRule,
  url: string,
  relativePath: string,
  body: ArrayBuffer,
  ctx: ObjectTransferContext = {},
): Promise<RequestUrlResponse> {
  return providerRequest(provider, rule, ctx, {
    url,
    method: "PUT",
    body,
    contentType: "application/octet-stream",
    label: `PUT ${relativePath}`,
  });
}

export async function sendDeleteObject<TRule extends FolderRule>(
  provider: RemoteProvider<TRule>,
  rule: TRule,
  url: string,
  relativePath: string,
  ctx: ObjectTransferContext = {},
): Promise<void> {
  const res = await providerRequest(provider, rule, ctx, {
    url,
    method: "DELETE",
    label: `DELETE ${relativePath}`,
  });
  if (!isOkStatus(res.status) && res.status !== 404) {
    throw formatProviderError(
      `HTTP ${res.status} while deleting ${relativePath}`,
      rule,
      ctx.secrets,
    );
  }
}

export function dedupeRelativePaths(relativePaths: string[]): string[] {
  return Array.from(
    new Set(relativePaths.filter((p) => Boolean(trimSlashes(p)))),
  );
}

export function failAllDeletes(
  relativePaths: string[],
  error: string,
): RemoteDeleteBatchResult {
  return {
    deleted: [],
    failed: relativePaths.map((relativePath) => ({ relativePath, error })),
  };
}

export async function deleteObjectsIndividually<TRule extends FolderRule>(
  provider: RemoteProvider<TRule>,
  rule: TRule,
  relativePaths: string[],
  ctx: DeleteObjectsOptions = {},
): Promise<RemoteDeleteBatchResult> {
  const concurrency = Math.max(1, Math.floor(ctx.concurrency ?? 4));
  const limiter = new ConcurrencyLimiter(() => concurrency);
  const secrets = ctx.secrets ?? EMPTY_SECRET_RESOLVER;
  const deleted: string[] = [];
  const failed: Array<{ relativePath: string; error: string }> = [];

  await Promise.all(
    relativePaths.map(async (relativePath) => {
      if (ctx.isCancelled?.()) return;
      await limiter.acquire();
      try {
        if (ctx.isCancelled?.()) return;
        await provider.deleteObject(rule, relativePath, ctx);
        deleted.push(relativePath);
      } catch (err) {
        if (err instanceof TransferCancelledError || ctx.isCancelled?.()) {
          return;
        }
        failed.push({
          relativePath,
          error: redactRuleSecrets(errorMessage(err), rule, secrets),
        });
      } finally {
        limiter.release();
      }
    }),
  );

  return { deleted, failed };
}
