import {
  encodePathSegments,
  errorMessage,
  getParentRelativeDir,
  isExtensionAllowed,
  normalizeBaseUrl,
  trimSlashes,
} from "../../core/rules";
import type { SecretResolver } from "../../core/secrets";
import type { WebDavRule } from "../../core/types";
import { redactRuleSecrets } from "../descriptors";
import {
  applyHeaders,
  assertOkStatus,
  buildRuleAuthHeaders,
  dedupeRelativePaths,
  deleteObjectsIndividually,
  failAllDeletes,
  formatProviderError,
  isOkStatus,
  providerRequest,
  sendDeleteObject,
  sendPutObject,
  toPutObjectResult,
  TransferCancelledError,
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
  PutObjectResult,
  RemoteDeleteBatchResult,
  RemoteListResult,
  RemoteObjectStat,
  RemoteProvider,
} from "../types";
import {
  extractRelativePathFromHref,
  getWebDavParentDirs,
  parsePropfindXml,
  type PropfindEntry,
} from "./xml";

const MKCOL_OK_STATUSES = new Set([200, 201, 204, 301, 405]);
const WEBDAV_DIR_CONCURRENCY = 3;
/**
 * For WebDAV uploads up to this size, issue PUT optimistically without pre-flight MKCOL
 * (saves 1+ RTTs when parent folders already exist) and fall back to MKCOL only on 404/409.
 * Larger bodies pre-create unverified nested folders via bottom-up MKCOL to avoid re-uploading large payloads.
 */
const OPTIMISTIC_WEBDAV_PUT_MAX_BYTES = 2 * 1024 * 1024;
const WEBDAV_URL_ERROR = "Invalid WebDAV remoteBaseUrl";

class WebDavProvider implements RemoteProvider<WebDavRule> {
  private readonly verifiedDirsByScope = new WeakMap<object, Set<string>>();

  buildObjectUrl(rule: WebDavRule, relativePath: string): string {
    const baseUrl = normalizeBaseUrl(rule.remoteBaseUrl);
    return baseUrl ? `${baseUrl}/${encodePathSegments(relativePath)}` : "";
  }

  private buildCollectionUrl(rule: WebDavRule, relativeDir: string): string {
    const baseUrl = normalizeBaseUrl(rule.remoteBaseUrl);
    if (!baseUrl) return "";
    const trimmed = trimSlashes(relativeDir);
    return trimmed
      ? `${baseUrl}/${encodePathSegments(trimmed)}/`
      : `${baseUrl}/`;
  }

  async prepareRequest(
    rule: WebDavRule,
    request: PrepareRequestInput,
    secrets: SecretResolver,
  ): Promise<PreparedRequest> {
    const headers = applyHeaders(
      buildRuleAuthHeaders(rule, secrets),
      request.headers,
    );
    return { url: request.url, headers };
  }

  async resolveDirectUrl(
    rule: WebDavRule,
    relativePath: string,
  ): Promise<DirectUrlResult | null> {
    if (rule.useBasicAuth) return null;
    const url = this.buildObjectUrl(rule, relativePath);
    return url ? { url } : null;
  }

  /**
   * Queries single-object existence and metadata via `PROPFIND Depth: 0` (mandatory per RFC 4918,
   * uniform across Desktop and Android; avoids Android Obsidian's HttpURLConnection `HEAD` 4xx bug).
   */
  async statObject(
    rule: WebDavRule,
    relativePath: string,
    ctx: ObjectTransferContext = {},
  ): Promise<RemoteObjectStat> {
    const remoteBaseUrl = normalizeBaseUrl(rule.remoteBaseUrl);
    if (!remoteBaseUrl) throw new Error(WEBDAV_URL_ERROR);

    const res = await providerRequest(this, rule, ctx, {
      url: `${remoteBaseUrl}/${encodePathSegments(relativePath)}`,
      method: "PROPFIND",
      headers: { Depth: "0" },
      label: `PROPFIND Depth: 0 ${relativePath}`,
    });

    if (res.status === 404) return { exists: false };
    assertOkStatus(
      res.status,
      `PROPFIND Depth: 0 failed with HTTP ${res.status}`,
      rule,
      ctx.secrets,
    );

    const parsed = parsePropfindXml(res.text);
    if (parsed.length === 0) return { exists: false };
    const normalizedTarget = trimSlashes(relativePath);
    const matched =
      parsed.find(
        (entry) =>
          extractRelativePathFromHref(entry.href, remoteBaseUrl) ===
          normalizedTarget,
      ) ?? (parsed.length === 1 ? parsed[0] : undefined);
    if (!matched) return { exists: false };
    return {
      exists: true,
      contentLength: matched.contentLength,
      etag: matched.etag,
      lastModified: matched.lastModified,
    };
  }

  /**
   * Shallowly lists direct non-collection children inside `relativeDir` via `PROPFIND Depth: 1`.
   * Returns an empty Map when the directory does not exist (404).
   */
  async listDirectory(
    rule: WebDavRule,
    relativeDir: string,
    ctx: DirectoryListContext = {},
  ): Promise<Map<string, RemoteObjectStat>> {
    const remoteBaseUrl = normalizeBaseUrl(rule.remoteBaseUrl);
    if (!remoteBaseUrl) throw new Error(WEBDAV_URL_ERROR);
    const cleanDir = trimSlashes(relativeDir);
    const dirUrl = this.buildCollectionUrl(rule, cleanDir);

    ctx.log?.("PROPFIND Depth: 1 (batch dir)", dirUrl);
    const res = await providerRequest(this, rule, ctx, {
      url: dirUrl,
      method: "PROPFIND",
      headers: { Depth: "1" },
      label: `PROPFIND Depth: 1 ${cleanDir || "/"}`,
    });

    if (res.status === 404) {
      if (!cleanDir) {
        throw formatProviderError(
          `WebDAV remote path "${remoteBaseUrl}" was not found (HTTP 404)`,
          rule,
          ctx.secrets,
        );
      }
      return new Map();
    }
    assertOkStatus(
      res.status,
      `PROPFIND Depth: 1 ${cleanDir || "/"} failed with HTTP ${res.status}`,
      rule,
      ctx.secrets,
    );

    const entries = new Map<string, RemoteObjectStat>();
    for (const entry of parsePropfindXml(res.text)) {
      if (entry.isCollection) continue;
      const rel = extractRelativePathFromHref(entry.href, remoteBaseUrl);
      if (!rel || rel === cleanDir || getParentRelativeDir(rel) !== cleanDir) {
        continue;
      }
      entries.set(rel, {
        exists: true,
        contentLength: entry.contentLength,
        etag: entry.etag,
        lastModified: entry.lastModified,
      });
    }
    return entries;
  }

  private getVerifiedDirSet(cacheScope?: object): Set<string> | undefined {
    if (!cacheScope) return undefined;
    let set = this.verifiedDirsByScope.get(cacheScope);
    if (!set) {
      set = new Set<string>();
      this.verifiedDirsByScope.set(cacheScope, set);
    }
    return set;
  }

  private markDirsVerified(
    verifiedDirs: Set<string> | undefined,
    ruleId: string,
    dirs: string[],
  ): void {
    if (!verifiedDirs) return;
    for (const dir of dirs) verifiedDirs.add(`${ruleId}:${dir}`);
  }

  /**
   * Ensures WebDAV parent collections exist using a bottom-up strategy:
   * tries creating the deepest missing folder first (1 RTT when ancestors already exist),
   * and only recurses upward if the server responds with 404/409 (missing ancestor).
   */
  private async ensureParentDirs(
    rule: WebDavRule,
    parentDirs: string[],
    verifiedDirs: Set<string> | undefined,
    ctx: ObjectTransferContext,
  ): Promise<void> {
    const mkcolDir = (dir: string) => {
      const dirUrl = this.buildCollectionUrl(rule, dir);
      ctx.log?.("WebDAV MKCOL", dirUrl);
      return providerRequest(this, rule, ctx, {
        url: dirUrl,
        method: "MKCOL",
        label: `MKCOL ${dir}`,
      });
    };

    const ensureAtIndex = async (idx: number): Promise<void> => {
      if (idx < 0) return;
      if (ctx.isCancelled?.()) throw new TransferCancelledError();
      const dir = parentDirs[idx];
      if (verifiedDirs?.has(`${rule.id}:${dir}`)) return;

      let res = await mkcolDir(dir);
      if ((res.status === 409 || res.status === 404) && idx > 0) {
        verifiedDirs?.delete(`${rule.id}:${parentDirs[idx - 1]}`);
        await ensureAtIndex(idx - 1);
        res = await mkcolDir(dir);
      }

      if (!MKCOL_OK_STATUSES.has(res.status)) {
        throw formatProviderError(
          `WebDAV MKCOL ${dir} failed with HTTP ${res.status}`,
          rule,
          ctx.secrets,
        );
      }

      this.markDirsVerified(
        verifiedDirs,
        rule.id,
        parentDirs.slice(0, idx + 1),
      );
    };

    await ensureAtIndex(parentDirs.length - 1);
  }

  async putObject(
    rule: WebDavRule,
    relativePath: string,
    body: ArrayBuffer,
    ctx: ObjectTransferContext = {},
  ): Promise<PutObjectResult> {
    const url = this.buildObjectUrl(rule, relativePath);
    if (!url) throw new Error(WEBDAV_URL_ERROR);

    const verifiedDirs = this.getVerifiedDirSet(ctx.cacheScope);
    const parentDirs = getWebDavParentDirs(relativePath);
    const deepestParent = parentDirs[parentDirs.length - 1] ?? "";
    const parentAlreadyVerified =
      !deepestParent ||
      Boolean(verifiedDirs?.has(`${rule.id}:${deepestParent}`));

    if (
      parentDirs.length > 0 &&
      !parentAlreadyVerified &&
      body.byteLength > OPTIMISTIC_WEBDAV_PUT_MAX_BYTES
    ) {
      await this.ensureParentDirs(rule, parentDirs, verifiedDirs, ctx);
    }

    let res = await sendPutObject(this, rule, url, relativePath, body, ctx);

    if (parentDirs.length > 0 && (res.status === 409 || res.status === 404)) {
      for (const dir of parentDirs) verifiedDirs?.delete(`${rule.id}:${dir}`);
      ctx.log?.(
        `WebDAV PUT got HTTP ${res.status} for ${relativePath}, ensuring parent dirs via MKCOL and retrying`,
      );
      await this.ensureParentDirs(rule, parentDirs, verifiedDirs, ctx);
      res = await sendPutObject(this, rule, url, relativePath, body, ctx);
    }

    assertOkStatus(
      res.status,
      `HTTP ${res.status} while uploading ${relativePath}`,
      rule,
      ctx.secrets,
    );

    if (parentDirs.length > 0) {
      this.markDirsVerified(verifiedDirs, rule.id, parentDirs);
    }

    return toPutObjectResult(res.headers, body.byteLength);
  }

  private clearVerifiedDirsUnder(
    verifiedDirs: Set<string> | undefined,
    ruleId: string,
    cleanDir: string,
  ): void {
    if (!verifiedDirs) return;
    const exact = `${ruleId}:${cleanDir}`;
    const nestedPrefix = `${exact}/`;
    for (const key of Array.from(verifiedDirs)) {
      if (key === exact || key.startsWith(nestedPrefix)) {
        verifiedDirs.delete(key);
      }
    }
  }

  /**
   * Recursively checks a remote WebDAV subdirectory via PROPFIND Depth: 1 to confirm
   * that every remote file inside it belongs to `targetSet` (no extra or un-synced files).
   */
  private async verifySubtreeMatchesTargets(
    rule: WebDavRule,
    remoteBaseUrl: string,
    cleanDir: string,
    targetSet: ReadonlySet<string>,
    ctx: ObjectTransferContext,
  ): Promise<"already_absent" | "verified_match" | "mismatch"> {
    const queue: string[] = [cleanDir];
    const visited = new Set<string>([cleanDir]);
    const dirPrefix = `${cleanDir}/`;

    while (queue.length > 0) {
      if (ctx.isCancelled?.()) return "mismatch";
      const currentDir = queue.shift()!;
      const dirUrl = this.buildCollectionUrl(rule, currentDir);

      const res = await providerRequest(this, rule, ctx, {
        url: dirUrl,
        method: "PROPFIND",
        headers: { Depth: "1" },
        label: `PROPFIND Depth: 1 (verify delete) ${currentDir}`,
      });

      if (res.status === 404) {
        if (currentDir === cleanDir) return "already_absent";
        continue;
      }
      if (!isOkStatus(res.status)) return "mismatch";

      let entries: PropfindEntry[];
      try {
        entries = parsePropfindXml(res.text);
      } catch {
        return "mismatch";
      }

      for (const entry of entries) {
        const rel = extractRelativePathFromHref(entry.href, remoteBaseUrl);
        if (rel === null) return "mismatch";
        if (rel === currentDir) continue;
        if (!rel.startsWith(dirPrefix)) return "mismatch";

        if (entry.isCollection) {
          if (!visited.has(rel)) {
            visited.add(rel);
            queue.push(rel);
          }
        } else if (!targetSet.has(rel)) {
          ctx.log?.(
            `WebDAV fast folder delete skipped for "${cleanDir}": remote contains extra file "${rel}"`,
          );
          return "mismatch";
        }
      }
    }

    return "verified_match";
  }

  async deleteObject(
    rule: WebDavRule,
    relativePath: string,
    ctx: ObjectTransferContext = {},
  ): Promise<void> {
    const url = this.buildObjectUrl(rule, relativePath);
    if (!url) throw new Error(WEBDAV_URL_ERROR);
    await sendDeleteObject(this, rule, url, relativePath, ctx);
  }

  /**
   * Deletes one or more WebDAV objects. When deleting a single subfolder with >=2 files,
   * verifies via PROPFIND that the remote subtree contains no extra files and issues a
   * single collection DELETE (2 RTTs for a flat folder); otherwise falls back safely to
   * concurrent per-file DELETEs.
   */
  async deleteObjects(
    rule: WebDavRule,
    relativePaths: string[],
    ctx: DeleteObjectsOptions = {},
  ): Promise<RemoteDeleteBatchResult> {
    const uniquePaths = dedupeRelativePaths(relativePaths);
    if (uniquePaths.length === 0) return { deleted: [], failed: [] };
    if (uniquePaths.length === 1) {
      return deleteObjectsIndividually(this, rule, uniquePaths, ctx);
    }

    const remoteBaseUrl = normalizeBaseUrl(rule.remoteBaseUrl);
    if (!remoteBaseUrl) {
      return failAllDeletes(uniquePaths, WEBDAV_URL_ERROR);
    }

    const cleanDir = ctx.folderRelativePath
      ? trimSlashes(ctx.folderRelativePath)
      : "";
    if (cleanDir) {
      const targetSet = new Set(uniquePaths);
      const verifiedDirs = this.getVerifiedDirSet(ctx.cacheScope);
      let verification: "already_absent" | "verified_match" | "mismatch" =
        "mismatch";
      try {
        verification = await this.verifySubtreeMatchesTargets(
          rule,
          remoteBaseUrl,
          cleanDir,
          targetSet,
          ctx,
        );
      } catch (err) {
        if (err instanceof TransferCancelledError || ctx.isCancelled?.()) {
          return { deleted: [], failed: [] };
        }
        verification = "mismatch";
      }

      if (verification === "already_absent") {
        this.clearVerifiedDirsUnder(verifiedDirs, rule.id, cleanDir);
        return { deleted: uniquePaths, failed: [] };
      }

      if (verification === "verified_match") {
        const dirUrl = this.buildCollectionUrl(rule, cleanDir);
        ctx.log?.(
          `WebDAV fast collection DELETE ${cleanDir}/ (${uniquePaths.length} files)`,
        );
        try {
          const res = await providerRequest(this, rule, ctx, {
            url: dirUrl,
            method: "DELETE",
            label: `DELETE ${cleanDir}/`,
          });
          if (isOkStatus(res.status) || res.status === 404) {
            this.clearVerifiedDirsUnder(verifiedDirs, rule.id, cleanDir);
            return { deleted: uniquePaths, failed: [] };
          }
          if (res.status === 401 || res.status === 403) {
            return failAllDeletes(
              uniquePaths,
              redactRuleSecrets(
                `HTTP ${res.status} while deleting ${cleanDir}/`,
                rule,
                ctx.secrets,
              ),
            );
          }
          ctx.log?.(
            `WebDAV collection DELETE ${cleanDir}/ returned HTTP ${res.status}; falling back to per-file DELETE`,
          );
        } catch (err) {
          if (err instanceof TransferCancelledError || ctx.isCancelled?.()) {
            return { deleted: [], failed: [] };
          }
          ctx.log?.(
            `WebDAV collection DELETE ${cleanDir}/ failed; falling back to per-file DELETE`,
          );
        }
      }
    }

    return deleteObjectsIndividually(this, rule, uniquePaths, ctx);
  }

  async list(rule: WebDavRule, ctx: ListContext): Promise<RemoteListResult> {
    const remoteBaseUrl = normalizeBaseUrl(rule.remoteBaseUrl);
    if (!remoteBaseUrl) {
      return {
        entries: [],
        scannedDirs: 0,
        complete: false,
        errors: [WEBDAV_URL_ERROR],
      };
    }

    return crawlDirectoryTree({
      concurrency: WEBDAV_DIR_CONCURRENCY,
      isCancelled: ctx.isCancelled,
      formatError: (relDir, err) =>
        `PROPFIND ${relDir || "/"} error: ${redactRuleSecrets(errorMessage(err), rule, ctx.secrets)}`,
      scanDir: async (relDir, enqueueDir, entriesByPath, errors) => {
        const url = this.buildCollectionUrl(rule, relDir);

        ctx.log("PROPFIND Depth: 1", url);
        const res = await providerRequest(this, rule, ctx, {
          url,
          method: "PROPFIND",
          headers: { Depth: "1" },
          label: `PROPFIND Depth: 1 ${relDir || "/"}`,
        });

        if (!isOkStatus(res.status)) {
          errors.push(
            `PROPFIND ${relDir || "/"} failed with HTTP ${res.status}`,
          );
          return false;
        }

        let parsed: PropfindEntry[];
        try {
          parsed = parsePropfindXml(res.text);
        } catch (err) {
          errors.push(
            `PROPFIND ${relDir || "/"} parse error: ${redactRuleSecrets(errorMessage(err), rule, ctx.secrets)}`,
          );
          return false;
        }

        for (const entry of parsed) {
          const rel = extractRelativePathFromHref(entry.href, remoteBaseUrl);
          if (!rel || rel === relDir) continue;
          if (entry.isCollection) {
            enqueueDir(rel);
          } else if (isExtensionAllowed(rel, ctx.extensions)) {
            entriesByPath.set(rel, {
              relativePath: rel,
              size: entry.contentLength,
              etag: entry.etag,
              lastModified: entry.lastModified,
            });
          }
        }
        return true;
      },
    });
  }
}

export const webDavProvider = new WebDavProvider();
