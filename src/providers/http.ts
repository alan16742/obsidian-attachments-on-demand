import {
  requestUrl,
  type RequestUrlParam,
  type RequestUrlResponse,
} from "obsidian";
import { buildRemoteVersion } from "../core/rules";
import { ConcurrencyLimiter } from "../core/concurrency-limiter";
import {
  EMPTY_SECRET_RESOLVER,
  redactRuleSecrets,
  resolveWebDavPassword,
  type SecretResolver,
} from "../core/secrets";
import type { FolderRule, WebDavRule } from "../core/types";
import type {
  DeleteObjectsOptions,
  ObjectTransferContext,
  PutObjectResult,
  RemoteDeleteBatchResult,
  RemoteProvider,
  RequestUrlFn,
} from "./types";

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

function encodeBasicAuth(username: string, password: string): string {
  const bytes = new TextEncoder().encode(`${username}:${password}`);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return `Basic ${btoa(binary)}`;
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
      resolveWebDavPassword(rule, secrets),
    );
  }
  for (const [rawName, rawValue] of Object.entries(rule.customHeaders)) {
    const name = rawName.trim();
    if (!name || !rawValue) continue;
    setHeaderIgnoreCase(headers, name, rawValue);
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

const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_BASE_MS = 400;

export class TransferCancelledError extends Error {
  constructor(message = "Transfer cancelled") {
    super(message);
    this.name = "TransferCancelledError";
  }
}

export interface RequestWithRetryOptions {
  doRequest: RequestUrlFn;
  buildParam: () => Promise<RequestUrlParam>;
  rule: FolderRule;
  secrets: SecretResolver;
  isCancelled: () => boolean;
  log: (msg: string, ...args: unknown[]) => void;
  label: string;
  retryDelayBaseMs?: number;
  createCancelError?: () => Error;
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
    createCancelError = () => new TransferCancelledError(),
  } = options;

  for (let attempt = 1; ; attempt++) {
    if (isCancelled()) throw createCancelError();
    // Let local request-building errors (e.g. missing credentials/secrets) fail immediately without retrying.
    const param = await buildParam();
    if (isCancelled()) throw createCancelError();
    try {
      const res = await doRequest(param);
      if (!RETRYABLE_HTTP_STATUSES.has(res.status) || attempt === MAX_ATTEMPTS) {
        return res;
      }
      log(
        `${label}: transient HTTP ${res.status} (attempt ${attempt}/${MAX_ATTEMPTS}), retrying...`,
      );
    } catch (err) {
      if (err instanceof TransferCancelledError || isCancelled()) {
        throw createCancelError();
      }
      const safeErr = formatProviderError(
        err instanceof Error ? err.message : String(err),
        rule,
        secrets,
      );
      if (attempt === MAX_ATTEMPTS) throw safeErr;
      log(
        `${label}: network error (attempt ${attempt}/${MAX_ATTEMPTS}), retrying...`,
        safeErr.message,
      );
    }
    if (retryDelayBaseMs > 0) {
      const delayMs = retryDelayBaseMs * Math.pow(3, attempt - 1);
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

export interface ProviderRequestOptions {
  url: string;
  method: string;
  headers?: Record<string, string>;
  body?: ArrayBuffer;
  contentType?: string;
  label: string;
}

export async function providerRequest<TRule extends FolderRule>(
  provider: RemoteProvider<TRule>,
  rule: TRule,
  ctx: ObjectTransferContext,
  req: ProviderRequestOptions,
): Promise<RequestUrlResponse> {
  const secrets = ctx.secrets ?? EMPTY_SECRET_RESOLVER;
  return requestWithRetry({
    doRequest: ctx.requestFn ?? requestUrl,
    buildParam: async () => {
      const prepared = await provider.prepareRequest(
        rule,
        {
          url: req.url,
          method: req.method,
          headers: req.headers ?? {},
          body: req.body,
        },
        secrets,
      );
      return {
        url: prepared.url,
        method: req.method,
        headers: prepared.headers,
        ...(req.body !== undefined ? { body: req.body } : {}),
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
        const rawMsg = err instanceof Error ? err.message : String(err);
        failed.push({
          relativePath,
          error: redactRuleSecrets(rawMsg, rule, secrets),
        });
      } finally {
        limiter.release();
      }
    }),
  );

  return { deleted, failed };
}
