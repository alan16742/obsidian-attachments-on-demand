import {
  buildRemoteVersion,
  errorMessage,
  getParentRelativeDir,
  isExtensionAllowed,
  isSafeRelativePath,
  normalizeBaseUrl,
  trimSlashes,
} from "../../core/rules";
import type { SecretResolver } from "../../core/secrets";
import type { OpenListRule } from "../../core/types";
import {
  redactRuleSecrets,
  resolveRequiredRuleSecret,
  resolveRuleSecret,
} from "../descriptors";
import {
  buildOpenListFullPath,
  buildOpenListObjectUrl,
  normalizeOpenListPath,
} from "./meta";
import {
  formatOpenListFailure,
  tryOpenListMultipartUpload,
  type OpenListEnvelope,
} from "./multipart";
import {
  applyHeaders,
  dedupeRelativePaths,
  failAllDeletes,
  formatProviderError,
  isOkStatus,
  providerRequest,
  TransferCancelledError,
  type ProviderRequestOptions,
} from "../shared/http";
import { crawlDirectoryTree } from "../shared/operations";
import type {
  DeleteObjectsOptions,
  DirectoryListContext,
  DirectUrlResult,
  ListContext,
  ObjectTransferContext,
  PreparedRequest,
  PrepareRequestInput,
  PutObjectOptions,
  PutObjectResult,
  RemoteDeleteBatchResult,
  RemoteListResult,
  RemoteObjectStat,
  RemoteProvider,
} from "../types";

const OPENLIST_URL_ERROR = "Invalid OpenList baseUrl";
const OPENLIST_DIR_CONCURRENCY = 3;
const DEFAULT_LIST_PAGE_SIZE = 200;
const DEFAULT_MAX_PAGES = 10_000;
const OPENLIST_DIRECT_URL_TTL_MS = 24 * 60 * 60 * 1000;
const OPENLIST_SIGN_REFRESH_BUFFER_MS = 60 * 1000;

function computeOpenListDirectUrlExpiry(sign: string, now: number): number {
  const defaultExpiry = now + OPENLIST_DIRECT_URL_TTL_MS;
  const match = /:(\d+)$/.exec(sign);
  if (!match) return defaultExpiry;
  const expireSec = Number(match[1]);
  if (!Number.isSafeInteger(expireSec) || expireSec <= 0) {
    return defaultExpiry;
  }
  const serverExpiryMs = expireSec * 1000;
  if (serverExpiryMs <= now) return defaultExpiry;
  return Math.min(
    defaultExpiry,
    Math.max(now + 30_000, serverExpiryMs - OPENLIST_SIGN_REFRESH_BUFFER_MS),
  );
}

interface OpenListFsEntry {
  name?: string;
  size?: number;
  is_dir?: boolean;
  modified?: string;
  sign?: string;
}

interface OpenListListData {
  content?: OpenListFsEntry[] | null;
  total?: number;
}

function isOpenListObjectNotFound(code: number, message: string): boolean {
  if (code === 404) return true;
  const lower = message.toLowerCase();
  return (
    lower.includes("object not found") && !lower.includes("storage not found")
  );
}

function parseOpenListEnvelope<T>(
  status: number,
  text: string,
  rule: OpenListRule,
  secrets: SecretResolver | undefined,
  label: string,
): OpenListEnvelope<T> {
  if (!isOkStatus(status)) {
    throw formatProviderError(
      `${label} failed with HTTP ${status}`,
      rule,
      secrets,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw formatProviderError(
      `${label} returned invalid JSON response`,
      rule,
      secrets,
    );
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    typeof (parsed as { code?: unknown }).code !== "number"
  ) {
    throw formatProviderError(
      `${label} returned unexpected response envelope`,
      rule,
      secrets,
    );
  }
  const env = parsed as OpenListEnvelope<T>;
  return {
    code: env.code,
    message: typeof env.message === "string" ? env.message : "",
    data: env.data,
  };
}

function isOpenListApiUrl(url: string, baseUrl: string): boolean {
  try {
    const parsed = new URL(url);
    const base = new URL(baseUrl);
    if (parsed.origin !== base.origin) return false;
    const basePath = base.pathname.replace(/\/+$/, "");
    return parsed.pathname.startsWith(`${basePath}/api/`);
  } catch {
    return false;
  }
}

function toValidSize(size: unknown): number | undefined {
  return typeof size === "number" && Number.isFinite(size) && size >= 0
    ? size
    : undefined;
}

function toValidModified(modified: unknown): string | undefined {
  return typeof modified === "string" && modified.trim()
    ? modified.trim()
    : undefined;
}

function buildApiUrl(rule: OpenListRule, apiPath: string): string {
  const baseUrl = normalizeBaseUrl(rule.baseUrl);
  return baseUrl ? `${baseUrl}${apiPath}` : "";
}

function resolveFolderPassword(
  rule: OpenListRule,
  secrets: SecretResolver | undefined,
): string {
  return secrets
    ? (resolveRuleSecret(rule, "passwordSecretId", secrets) ?? "")
    : "";
}

function splitParentAndName(fullPath: string): { dir: string; name: string } {
  const clean = normalizeOpenListPath(fullPath);
  const slash = clean.lastIndexOf("/");
  if (slash <= 0) {
    return { dir: "/", name: clean.slice(1) };
  }
  return { dir: clean.slice(0, slash), name: clean.slice(slash + 1) };
}

class OpenListProvider implements RemoteProvider<OpenListRule> {
  buildObjectUrl(rule: OpenListRule, relativePath: string): string {
    return buildOpenListObjectUrl(rule, relativePath);
  }

  /**
   * Prepares headers for OpenList requests.
   * API endpoints (`/api/*`) receive the raw API token in `Authorization` (no `Bearer ` prefix).
   * Download URLs (`/d/*`) omit auto-injected `Authorization` so redirects to presigned cloud
   * URLs (e.g. S3/OneDrive) never leak the OpenList token or break upstream auth.
   */
  async prepareRequest(
    rule: OpenListRule,
    request: PrepareRequestInput,
    secrets: SecretResolver,
  ): Promise<PreparedRequest> {
    const headers = applyHeaders({}, rule.customHeaders, {
      skipEmptyValue: true,
    });

    const baseUrl = normalizeBaseUrl(rule.baseUrl);
    if (baseUrl && isOpenListApiUrl(request.url, baseUrl)) {
      headers["Authorization"] = resolveRequiredRuleSecret(
        rule,
        "tokenSecretId",
        secrets,
      );
    }

    applyHeaders(headers, request.headers);
    return { url: request.url, headers };
  }

  /**
   * Resolves a direct `/d/<path>` URL (attaching `?sign=...` when returned by `/api/fs/get`)
   * so OpenList's own proxy/302 policy, global signing, and folder passwords are respected.
   */
  async resolveDirectUrl(
    rule: OpenListRule,
    relativePath: string,
    ctx: ObjectTransferContext = {},
  ): Promise<DirectUrlResult | null> {
    const baseObjectUrl = this.buildObjectUrl(rule, relativePath);
    if (!baseObjectUrl) return null;

    const entry = await this.fetchFsEntry(
      rule,
      relativePath,
      ctx,
      `OpenList DIRECT-URL ${relativePath}`,
    );
    if (!entry) {
      throw formatProviderError(
        `OpenList object not found: ${relativePath}`,
        rule,
        ctx.secrets,
      );
    }

    const sign = typeof entry.sign === "string" ? entry.sign.trim() : "";
    const url = sign
      ? `${baseObjectUrl}?sign=${encodeURIComponent(sign)}`
      : baseObjectUrl;
    return {
      url,
      expiresAt: computeOpenListDirectUrlExpiry(sign, Date.now()),
    };
  }

  private async fetchFsEntry(
    rule: OpenListRule,
    relativePath: string,
    ctx: ObjectTransferContext,
    label: string,
  ): Promise<OpenListFsEntry | null> {
    const path = buildOpenListFullPath(rule, relativePath);
    const body = { path, password: resolveFolderPassword(rule, ctx.secrets) };
    const env = await this.postJson<OpenListFsEntry | null>(
      rule,
      "/api/fs/get",
      body,
      ctx,
      label,
    );
    if (env.code !== 200) {
      if (isOpenListObjectNotFound(env.code, env.message)) return null;
      throw formatProviderError(
        formatOpenListFailure("OpenList /api/fs/get", env.code, env.message),
        rule,
        ctx.secrets,
      );
    }
    return env.data && !env.data.is_dir ? env.data : null;
  }

  private async requestApi<T = unknown>(
    rule: OpenListRule,
    apiPath: string,
    ctx: ObjectTransferContext,
    req: Omit<ProviderRequestOptions, "url"> & {
      requireOk?: boolean;
      rawOnStatuses?: ReadonlySet<number>;
    },
  ): Promise<{ status: number; env: OpenListEnvelope<T> | null }> {
    const url = buildApiUrl(rule, apiPath);
    if (!url) throw new Error(OPENLIST_URL_ERROR);

    const res = await providerRequest(this, rule, ctx, { ...req, url });
    if (req.rawOnStatuses?.has(res.status)) {
      return { status: res.status, env: null };
    }
    const env = parseOpenListEnvelope<T>(
      res.status,
      res.text,
      rule,
      ctx.secrets,
      req.label,
    );
    if (req.requireOk && env.code !== 200) {
      throw formatProviderError(
        formatOpenListFailure(req.label, env.code, env.message),
        rule,
        ctx.secrets,
      );
    }
    return { status: res.status, env };
  }

  private async postJson<T>(
    rule: OpenListRule,
    apiPath: string,
    payload: Record<string, unknown>,
    ctx: ObjectTransferContext,
    label: string,
  ): Promise<OpenListEnvelope<T>> {
    const { env } = await this.requestApi<T>(rule, apiPath, ctx, {
      method: "POST",
      body: JSON.stringify(payload),
      contentType: "application/json",
      label,
    });
    return env!;
  }

  async statObject(
    rule: OpenListRule,
    relativePath: string,
    ctx: ObjectTransferContext = {},
  ): Promise<RemoteObjectStat> {
    const entry = await this.fetchFsEntry(
      rule,
      relativePath,
      ctx,
      `OpenList GET ${relativePath}`,
    );
    if (!entry) return { exists: false };

    return {
      exists: true,
      contentLength: toValidSize(entry.size),
      lastModified: toValidModified(entry.modified),
    };
  }

  /**
   * Fetches one or more pages of a single OpenList directory via `POST /api/fs/list`.
   * Always sends `refresh: false` so users control cache/refresh policy inside OpenList.
   */
  private async fetchDirectoryEntries(
    rule: OpenListRule,
    relativeDir: string,
    ctx: DirectoryListContext,
    labelPrefix: string,
  ): Promise<{
    entries: OpenListFsEntry[];
    notFound: boolean;
    exceededMaxPages: boolean;
  }> {
    const fullDir = buildOpenListFullPath(rule, relativeDir);
    const password = resolveFolderPassword(rule, ctx.secrets);
    const perPage = Math.max(
      1,
      Math.floor(ctx.maxKeysPerPage ?? DEFAULT_LIST_PAGE_SIZE),
    );
    const maxPages = Math.max(1, ctx.maxPages ?? DEFAULT_MAX_PAGES);

    const entries: OpenListFsEntry[] = [];
    let scannedPages = 0;
    const done = (
      overrides: Partial<{
        entries: OpenListFsEntry[];
        notFound: boolean;
        exceededMaxPages: boolean;
      }> = {},
    ) => ({
      entries,
      notFound: false,
      exceededMaxPages: false,
      ...overrides,
    });

    while (!ctx.isCancelled?.()) {
      if (scannedPages >= maxPages) return done({ exceededMaxPages: true });

      const page = scannedPages + 1;
      const label = `${labelPrefix} ${fullDir} p${page}`;
      ctx.log?.(label);

      const env = await this.postJson<OpenListListData | null>(
        rule,
        "/api/fs/list",
        { path: fullDir, password, page, per_page: perPage, refresh: false },
        ctx,
        label,
      );

      if (env.code !== 200) {
        if (isOpenListObjectNotFound(env.code, env.message)) {
          return done({ entries: [], notFound: true });
        }
        throw formatProviderError(
          formatOpenListFailure(
            `OpenList /api/fs/list ${fullDir}`,
            env.code,
            env.message,
          ),
          rule,
          ctx.secrets,
        );
      }

      scannedPages++;
      const pageItems = Array.isArray(env.data?.content)
        ? env.data.content
        : [];
      entries.push(...pageItems);

      const total =
        typeof env.data?.total === "number" && Number.isFinite(env.data.total)
          ? env.data.total
          : undefined;
      if (
        pageItems.length === 0 ||
        (total !== undefined && entries.length >= total) ||
        (total === undefined && pageItems.length < perPage)
      ) {
        return done();
      }
    }

    return done();
  }

  async listDirectory(
    rule: OpenListRule,
    relativeDir: string,
    ctx: DirectoryListContext = {},
  ): Promise<Map<string, RemoteObjectStat> | null> {
    if (!normalizeBaseUrl(rule.baseUrl)) throw new Error(OPENLIST_URL_ERROR);

    const cleanDir = trimSlashes(relativeDir);
    const res = await this.fetchDirectoryEntries(
      rule,
      cleanDir,
      ctx,
      "OpenList LIST-DIR",
    );

    if (res.notFound) {
      if (!cleanDir) {
        throw formatProviderError(
          `OpenList remote path "${normalizeOpenListPath(rule.remotePath)}" was not found`,
          rule,
          ctx.secrets,
        );
      }
      return new Map();
    }
    if (res.exceededMaxPages) {
      ctx.log?.(
        `OpenList batch dir "${cleanDir || "/"}" exceeded maxPages budget (${Math.max(1, ctx.maxPages ?? DEFAULT_MAX_PAGES)}); falling back to per-file probe`,
      );
      return null;
    }
    if (ctx.isCancelled?.()) {
      throw new TransferCancelledError();
    }

    const map = new Map<string, RemoteObjectStat>();
    for (const item of res.entries) {
      if (!item || item.is_dir || typeof item.name !== "string" || !item.name) {
        continue;
      }
      const rel = cleanDir ? `${cleanDir}/${item.name}` : item.name;
      if (!isSafeRelativePath(rel) || getParentRelativeDir(rel) !== cleanDir) {
        continue;
      }
      map.set(rel, {
        exists: true,
        contentLength: toValidSize(item.size),
        lastModified: toValidModified(item.modified),
      });
    }
    return map;
  }

  async list(rule: OpenListRule, ctx: ListContext): Promise<RemoteListResult> {
    if (!normalizeBaseUrl(rule.baseUrl)) {
      return {
        entries: [],
        scannedDirs: 0,
        complete: false,
        errors: [OPENLIST_URL_ERROR],
      };
    }

    return crawlDirectoryTree({
      concurrency: OPENLIST_DIR_CONCURRENCY,
      isCancelled: ctx.isCancelled,
      formatError: (relDir, err) =>
        `OpenList LIST ${relDir || "/"} error: ${redactRuleSecrets(errorMessage(err), rule, ctx.secrets)}`,
      scanDir: async (relDir, enqueueDir, entriesByPath, errors) => {
        const res = await this.fetchDirectoryEntries(
          rule,
          relDir,
          ctx,
          "OpenList LIST",
        );

        if (res.notFound) {
          errors.push(
            `OpenList /api/fs/list ${buildOpenListFullPath(rule, relDir)} failed: object not found`,
          );
          return false;
        }
        if (res.exceededMaxPages) {
          errors.push(
            `OpenList /api/fs/list ${buildOpenListFullPath(rule, relDir)} exceeded max page limit (${DEFAULT_MAX_PAGES})`,
          );
          return false;
        }
        if (ctx.isCancelled()) return false;

        for (const item of res.entries) {
          if (!item || typeof item.name !== "string" || !item.name) continue;
          const rel = relDir ? `${relDir}/${item.name}` : item.name;
          if (!isSafeRelativePath(rel)) continue;

          if (item.is_dir) {
            enqueueDir(rel);
          } else if (isExtensionAllowed(rel, ctx.extensions)) {
            entriesByPath.set(rel, {
              relativePath: rel,
              size: toValidSize(item.size),
              lastModified: toValidModified(item.modified),
            });
          }
        }
        return true;
      },
    });
  }

  async putObject(
    rule: OpenListRule,
    relativePath: string,
    body: ArrayBuffer,
    ctx: PutObjectOptions = {},
  ): Promise<PutObjectResult> {
    if (!normalizeBaseUrl(rule.baseUrl)) throw new Error(OPENLIST_URL_ERROR);

    const fullPath = buildOpenListFullPath(rule, relativePath);
    if (ctx.multipart && body.byteLength > 0) {
      const mpResult = await tryOpenListMultipartUpload(
        (apiPath, reqCtx, req) => this.requestApi(rule, apiPath, reqCtx, req),
        rule,
        fullPath,
        relativePath,
        body,
        ctx.multipart,
        ctx,
      );
      if (mpResult !== null) return mpResult;
    }

    await this.requestApi(rule, "/api/fs/put", ctx, {
      method: "PUT",
      headers: {
        "File-Path": encodeURIComponent(fullPath),
        "As-Task": "false",
      },
      body,
      contentType: "application/octet-stream",
      label: `OpenList PUT ${relativePath}`,
      requireOk: true,
    });
    return {
      remoteVersion: buildRemoteVersion({ size: body.byteLength }),
    };
  }

  async deleteObject(
    rule: OpenListRule,
    relativePath: string,
    ctx: ObjectTransferContext = {},
  ): Promise<void> {
    if (ctx.isCancelled?.()) throw new TransferCancelledError();
    const res = await this.deleteObjects(rule, [relativePath], ctx);
    if (ctx.isCancelled?.()) throw new TransferCancelledError();
    if (res.failed.length > 0) {
      throw new Error(res.failed[0].error);
    }
  }

  /**
   * Deletes one or more objects by grouping them by parent directory and issuing one
   * `POST /api/fs/remove` (`{ dir, names }`) request per directory.
   */
  async deleteObjects(
    rule: OpenListRule,
    relativePaths: string[],
    ctx: DeleteObjectsOptions = {},
  ): Promise<RemoteDeleteBatchResult> {
    const uniquePaths = dedupeRelativePaths(relativePaths);
    if (uniquePaths.length === 0) return { deleted: [], failed: [] };

    if (!normalizeBaseUrl(rule.baseUrl)) {
      return failAllDeletes(uniquePaths, OPENLIST_URL_ERROR);
    }

    const byDir = new Map<string, Array<{ rel: string; name: string }>>();
    for (const rel of uniquePaths) {
      const fullPath = buildOpenListFullPath(rule, rel);
      const { dir, name } = splitParentAndName(fullPath);
      if (!name) continue;
      let group = byDir.get(dir);
      if (!group) {
        group = [];
        byDir.set(dir, group);
      }
      group.push({ rel, name });
    }

    const deleted: string[] = [];
    const failed: Array<{ relativePath: string; error: string }> = [];

    for (const [dir, items] of byDir.entries()) {
      if (ctx.isCancelled?.()) break;
      const names = items.map((i) => i.name);
      try {
        const env = await this.postJson(
          rule,
          "/api/fs/remove",
          { dir, names },
          ctx,
          `OpenList REMOVE ${dir} (${names.length})`,
        );
        if (
          env.code === 200 ||
          isOpenListObjectNotFound(env.code, env.message)
        ) {
          deleted.push(...items.map((i) => i.rel));
        } else {
          const msg = redactRuleSecrets(
            formatOpenListFailure(
              `OpenList /api/fs/remove ${dir}`,
              env.code,
              env.message,
            ),
            rule,
            ctx.secrets,
          );
          for (const item of items) {
            failed.push({ relativePath: item.rel, error: msg });
          }
        }
      } catch (err) {
        if (err instanceof TransferCancelledError || ctx.isCancelled?.()) {
          break;
        }
        const msg = redactRuleSecrets(errorMessage(err), rule, ctx.secrets);
        for (const item of items) {
          failed.push({ relativePath: item.rel, error: msg });
        }
      }
    }

    return { deleted, failed };
  }
}

export const openListProvider = new OpenListProvider();
