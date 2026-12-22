import {
  requestUrl,
  type RequestUrlParam,
  type RequestUrlResponse,
} from "obsidian";
import {
  EMPTY_SECRET_RESOLVER,
  redactRuleSecrets,
  resolveWebDavPassword,
  type SecretResolver,
} from "../secrets";
import type { FolderRule, WebDavRule } from "../types";
import type {
  ObjectTransferContext,
  RemoteHeadResult,
  RemoteProvider,
  RequestUrlFn,
} from "./types";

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

export const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const DEFAULT_MAX_ATTEMPTS = 3;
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
  maxAttempts?: number;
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
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    retryDelayBaseMs = DEFAULT_RETRY_DELAY_BASE_MS,
    createCancelError = () => new TransferCancelledError(),
  } = options;

  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (isCancelled()) {
      throw createCancelError();
    }
    try {
      const param = await buildParam();
      const res = await doRequest(param);
      if (!RETRYABLE_HTTP_STATUSES.has(res.status) || attempt === maxAttempts) {
        return res;
      }
      log(
        `${label}: transient HTTP ${res.status} (attempt ${attempt}/${maxAttempts}), retrying...`,
      );
    } catch (err) {
      if (err instanceof TransferCancelledError || isCancelled()) {
        throw createCancelError();
      }
      const safeErr =
        err instanceof Error
          ? new Error(redactRuleSecrets(err.message, rule, secrets))
          : new Error(redactRuleSecrets(String(err), rule, secrets));
      lastErr = safeErr;
      if (attempt === maxAttempts) {
        throw safeErr;
      }
      log(
        `${label}: network error (attempt ${attempt}/${maxAttempts}), retrying...`,
        safeErr.message,
      );
    }
    if (retryDelayBaseMs > 0) {
      const delayMs = retryDelayBaseMs * Math.pow(3, attempt - 1);
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastErr ?? new Error(`Failed after ${maxAttempts} attempts`);
}

function parseContentLength(
  headers: Record<string, string> | undefined,
): number | undefined {
  const raw = getHeaderIgnoreCase(headers, "content-length");
  if (!raw) return undefined;
  const parsed = Number(raw.trim());
  if (!Number.isSafeInteger(parsed) || parsed < 0) return undefined;
  return parsed;
}

export async function sendHeadObject<TRule extends FolderRule>(
  provider: RemoteProvider<TRule>,
  rule: TRule,
  relativePath: string,
  ctx: ObjectTransferContext = {},
): Promise<RemoteHeadResult> {
  const url = provider.buildObjectUrl(rule, relativePath);
  if (!url) {
    throw new Error("Rule has invalid remote URL configuration");
  }

  const doRequest = ctx.requestFn ?? requestUrl;
  const secrets = ctx.secrets ?? EMPTY_SECRET_RESOLVER;
  const isCancelled = ctx.isCancelled ?? (() => false);
  const log = ctx.log ?? (() => {});

  const res = await requestWithRetry({
    doRequest,
    buildParam: async () => {
      const prepared = await provider.prepareRequest(
        rule,
        { url, method: "HEAD", headers: {} },
        secrets,
      );
      return {
        url: prepared.url,
        method: "HEAD",
        headers: prepared.headers,
        throw: false,
      };
    },
    rule,
    secrets,
    isCancelled,
    log,
    label: `HEAD ${relativePath}`,
    retryDelayBaseMs: ctx.retryDelayBaseMs,
  });

  if (res.status === 404) {
    return { exists: false };
  }
  if (res.status >= 200 && res.status < 300) {
    return {
      exists: true,
      contentLength: parseContentLength(res.headers),
      etag: getHeaderIgnoreCase(res.headers, "etag"),
    };
  }
  throw new Error(
    redactRuleSecrets(`HEAD failed with HTTP ${res.status}`, rule, secrets),
  );
}

export async function sendPutObject<TRule extends FolderRule>(
  provider: RemoteProvider<TRule>,
  rule: TRule,
  url: string,
  relativePath: string,
  body: ArrayBuffer,
  ctx: ObjectTransferContext = {},
): Promise<RequestUrlResponse> {
  const doRequest = ctx.requestFn ?? requestUrl;
  const secrets = ctx.secrets ?? EMPTY_SECRET_RESOLVER;
  const isCancelled = ctx.isCancelled ?? (() => false);
  const log = ctx.log ?? (() => {});

  return requestWithRetry({
    doRequest,
    buildParam: async () => {
      const prepared = await provider.prepareRequest(
        rule,
        { url, method: "PUT", headers: {}, body },
        secrets,
      );
      return {
        url: prepared.url,
        method: "PUT",
        headers: prepared.headers,
        body,
        contentType: "application/octet-stream",
        throw: false,
      };
    },
    rule,
    secrets,
    isCancelled,
    log,
    label: `PUT ${relativePath}`,
    retryDelayBaseMs: ctx.retryDelayBaseMs,
  });
}
