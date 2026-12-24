import {
  areSafeRelativeSegments,
  encodePathSegments,
  getParentRelativeDir,
  isExtensionAllowed,
  normalizeBaseUrl,
} from "../core/rules";
import { redactRuleSecrets, type SecretResolver } from "../core/secrets";
import type { WebDavRule } from "../core/types";
import {
  buildRuleAuthHeaders,
  deleteObjectsIndividually,
  formatProviderError,
  isOkStatus,
  providerRequest,
  sendDeleteObject,
  sendPutObject,
  setHeaderIgnoreCase,
  toPutObjectResult,
  TransferCancelledError,
} from "./http";
import type {
  DeleteObjectsOptions,
  DirectoryListContext,
  ListContext,
  ObjectTransferContext,
  PreparedRequest,
  PrepareRequestInput,
  PutObjectResult,
  RemoteDeleteBatchResult,
  RemoteEntry,
  RemoteListResult,
  RemoteObjectStat,
  RemoteProvider,
} from "./types";
import { asXmlArray, asXmlText, isXmlRecord, parseXmlRoot } from "./xml";

const MKCOL_OK_STATUSES = new Set([200, 201, 204, 301, 405]);
const WEBDAV_DIR_CONCURRENCY = 3;
/**
 * For WebDAV uploads up to this size, issue PUT optimistically without pre-flight MKCOL
 * (saves 1+ RTTs when parent folders already exist) and fall back to MKCOL only on 404/409.
 * Larger bodies pre-create unverified nested folders via bottom-up MKCOL to avoid re-uploading large payloads.
 */
const OPTIMISTIC_WEBDAV_PUT_MAX_BYTES = 2 * 1024 * 1024;
const WEBDAV_URL_ERROR = "Invalid WebDAV remoteBaseUrl";

export interface PropfindEntry {
  href: string;
  isCollection: boolean;
  contentLength?: number;
  etag?: string;
  lastModified?: string;
}

export function getWebDavParentDirs(relativePath: string): string[] {
  const segments = relativePath.split("/").filter(Boolean);
  if (segments.length <= 1) return [];
  const dirs: string[] = [];
  let current = "";
  for (let i = 0; i < segments.length - 1; i++) {
    current = current ? `${current}/${segments[i]}` : segments[i];
    dirs.push(current);
  }
  return dirs;
}

function isDavNamespace(uri: string): boolean {
  return uri === "" || uri.toLowerCase() === "dav:";
}

/**
 * Namespace-aware WebDAV PROPFIND multistatus XML parser powered by `saxes`.
 * Fail-closed: throws on empty, malformed, HTML, or non-DAV multistatus payloads
 * so protocol/parse errors can never be mistaken for an empty remote directory.
 * Properly handles multiple <propstat> blocks (ignoring non-200 propstats), CDATA, and XML entities.
 */
export function parsePropfindXml(xmlText: string): PropfindEntry[] {
  if (!xmlText || !xmlText.trim()) {
    throw new Error("Empty WebDAV PROPFIND XML response");
  }

  let parsedRoot;
  try {
    parsedRoot = parseXmlRoot(xmlText, { namespaceFilter: isDavNamespace });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid WebDAV PROPFIND XML response: ${msg}`);
  }

  if (
    parsedRoot.rootName !== "multistatus" ||
    !isDavNamespace(parsedRoot.rootUri)
  ) {
    throw new Error(
      `Invalid WebDAV PROPFIND XML response: unexpected root <${parsedRoot.rootName}>`,
    );
  }

  if (typeof parsedRoot.value === "string") {
    if (parsedRoot.value.trim() === "") {
      // Valid empty <D:multistatus xmlns:D="DAV:"/> with zero responses.
      return [];
    }
    throw new Error(
      "Invalid WebDAV PROPFIND XML response: unexpected text content in <multistatus>",
    );
  }

  const entries: PropfindEntry[] = [];
  for (const response of asXmlArray(parsedRoot.value.response)) {
    if (!isXmlRecord(response)) continue;

    const href = asXmlText(response.href)?.trim();
    if (!href) continue;

    const allPropstats = asXmlArray(response.propstat).filter(isXmlRecord);
    const okPropstats = allPropstats.filter((ps) => {
      const status = asXmlText(ps.status)?.trim();
      return !status || /\b200\b/.test(status);
    });
    const activePropstats = okPropstats.length > 0 ? okPropstats : allPropstats;

    let hasResourceType = false;
    let isCollection = false;
    let contentLength: number | undefined;
    let etag: string | undefined;
    let lastModified: string | undefined;

    for (const ps of activePropstats) {
      const prop = ps.prop;
      if (!isXmlRecord(prop)) continue;

      if ("resourcetype" in prop) {
        hasResourceType = true;
        if (isXmlRecord(prop.resourcetype) && "collection" in prop.resourcetype) {
          isCollection = true;
        }
      }

      if (contentLength === undefined && "getcontentlength" in prop) {
        const rawLen = asXmlText(prop.getcontentlength)?.trim();
        if (rawLen && /^\d+$/.test(rawLen)) {
          contentLength = Number(rawLen);
        }
      }

      if (etag === undefined && "getetag" in prop) {
        const rawEtag = asXmlText(prop.getetag)?.trim();
        if (rawEtag) etag = rawEtag;
      }

      if (lastModified === undefined && "getlastmodified" in prop) {
        const rawLastMod = asXmlText(prop.getlastmodified)?.trim();
        if (rawLastMod) lastModified = rawLastMod;
      }
    }

    if (!hasResourceType) {
      isCollection = href.endsWith("/");
    }

    const entry: PropfindEntry = { href, isCollection, contentLength };
    if (etag !== undefined) entry.etag = etag;
    if (lastModified !== undefined) entry.lastModified = lastModified;
    entries.push(entry);
  }

  return entries;
}

function decodePathnameSegments(pathname: string): string[] {
  return pathname
    .split("/")
    .filter((s) => s.length > 0)
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    });
}

/**
 * Extracts a safe relative path under ruleBaseUrl from a WebDAV href.
 * Returns "" for the base directory itself, or null if outside baseUrl or unsafe.
 */
export function extractRelativePathFromHref(
  href: string,
  ruleBaseUrl: string,
): string | null {
  let base: URL;
  let resolved: URL;
  try {
    base = new URL(ruleBaseUrl.endsWith("/") ? ruleBaseUrl : `${ruleBaseUrl}/`);
    resolved = new URL(href, base);
  } catch {
    return null;
  }

  if (resolved.origin !== base.origin) return null;

  const baseSegs = decodePathnameSegments(base.pathname);
  const itemSegs = decodePathnameSegments(resolved.pathname);
  if (itemSegs.length < baseSegs.length) return null;
  for (let i = 0; i < baseSegs.length; i++) {
    if (itemSegs[i] !== baseSegs[i]) return null;
  }

  const relSegs = itemSegs.slice(baseSegs.length);
  return areSafeRelativeSegments(relSegs) ? relSegs.join("/") : null;
}

export class WebDavProvider implements RemoteProvider<WebDavRule> {
  private readonly verifiedDirsByScope = new WeakMap<object, Set<string>>();

  buildObjectUrl(rule: WebDavRule, relativePath: string): string {
    const baseUrl = normalizeBaseUrl(rule.remoteBaseUrl);
    return baseUrl ? `${baseUrl}/${encodePathSegments(relativePath)}` : "";
  }

  buildCollectionUrl(rule: WebDavRule, relativeDir: string): string {
    const baseUrl = normalizeBaseUrl(rule.remoteBaseUrl);
    if (!baseUrl) return "";
    const trimmed = relativeDir.replace(/^\/+|\/+$/g, "");
    return trimmed ? `${baseUrl}/${encodePathSegments(trimmed)}/` : `${baseUrl}/`;
  }

  async prepareRequest(
    rule: WebDavRule,
    request: PrepareRequestInput,
    secrets: SecretResolver,
  ): Promise<PreparedRequest> {
    const headers = buildRuleAuthHeaders(rule, secrets);
    for (const [k, v] of Object.entries(request.headers)) {
      setHeaderIgnoreCase(headers, k, v);
    }
    return { url: request.url, headers };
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
    if (!isOkStatus(res.status)) {
      throw formatProviderError(
        `PROPFIND Depth: 0 failed with HTTP ${res.status}`,
        rule,
        ctx.secrets,
      );
    }

    const parsed = parsePropfindXml(res.text);
    if (parsed.length === 0) return { exists: false };
    const normalizedTarget = relativePath.replace(/^\/+|\/+$/g, "");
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
    const cleanDir = relativeDir.replace(/^\/+|\/+$/g, "");
    const dirUrl = cleanDir
      ? `${remoteBaseUrl}/${encodePathSegments(cleanDir)}/`
      : `${remoteBaseUrl}/`;

    ctx.log?.("PROPFIND Depth: 1 (batch dir)", dirUrl);
    const res = await providerRequest(this, rule, ctx, {
      url: dirUrl,
      method: "PROPFIND",
      headers: { Depth: "1" },
      label: `PROPFIND Depth: 1 ${cleanDir || "/"}`,
    });

    if (res.status === 404) return new Map();
    if (!isOkStatus(res.status)) {
      throw formatProviderError(
        `PROPFIND Depth: 1 ${cleanDir || "/"} failed with HTTP ${res.status}`,
        rule,
        ctx.secrets,
      );
    }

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

      this.markDirsVerified(verifiedDirs, rule.id, parentDirs.slice(0, idx + 1));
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
      !deepestParent || Boolean(verifiedDirs?.has(`${rule.id}:${deepestParent}`));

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

    if (!isOkStatus(res.status)) {
      throw formatProviderError(
        `HTTP ${res.status} while uploading ${relativePath}`,
        rule,
        ctx.secrets,
      );
    }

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
    const uniquePaths = Array.from(new Set(relativePaths.filter(Boolean)));
    if (uniquePaths.length === 0) return { deleted: [], failed: [] };
    if (uniquePaths.length === 1) {
      return deleteObjectsIndividually(this, rule, uniquePaths, ctx);
    }

    const remoteBaseUrl = normalizeBaseUrl(rule.remoteBaseUrl);
    if (!remoteBaseUrl) {
      return {
        deleted: [],
        failed: uniquePaths.map((relativePath) => ({
          relativePath,
          error: WEBDAV_URL_ERROR,
        })),
      };
    }

    const cleanDir = ctx.folderRelativePath?.replace(/^\/+|\/+$/g, "") ?? "";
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
        ctx.log?.(`WebDAV fast collection DELETE ${cleanDir}/ (${uniquePaths.length} files)`);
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
            const msg = formatProviderError(
              `HTTP ${res.status} while deleting ${cleanDir}/`,
              rule,
              ctx.secrets,
            ).message;
            return {
              deleted: [],
              failed: uniquePaths.map((relativePath) => ({
                relativePath,
                error: msg,
              })),
            };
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

    const errors: string[] = [];
    const visitedDirs = new Set<string>([""]);
    const dirQueue: string[] = [""];
    const entriesByPath = new Map<string, RemoteEntry>();
    let scannedDirs = 0;

    const scanDir = async (relDir: string): Promise<void> => {
      if (ctx.isCancelled()) return;
      const url = relDir
        ? `${remoteBaseUrl}/${encodePathSegments(relDir)}/`
        : `${remoteBaseUrl}/`;

      ctx.log("PROPFIND Depth: 1", url);
      const res = await providerRequest(this, rule, ctx, {
        url,
        method: "PROPFIND",
        headers: { Depth: "1" },
        label: `PROPFIND Depth: 1 ${relDir || "/"}`,
      });

      if (!isOkStatus(res.status)) {
        errors.push(`PROPFIND ${relDir || "/"} failed with HTTP ${res.status}`);
        return;
      }

      let parsed: PropfindEntry[];
      try {
        parsed = parsePropfindXml(res.text);
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : String(err);
        errors.push(
          `PROPFIND ${relDir || "/"} parse error: ${redactRuleSecrets(rawMsg, rule, ctx.secrets)}`,
        );
        return;
      }

      scannedDirs++;
      for (const entry of parsed) {
        const rel = extractRelativePathFromHref(entry.href, remoteBaseUrl);
        if (!rel || rel === relDir) continue;
        if (entry.isCollection) {
          if (!visitedDirs.has(rel)) {
            visitedDirs.add(rel);
            dirQueue.push(rel);
          }
        } else if (isExtensionAllowed(rel, ctx.extensions)) {
          entriesByPath.set(rel, {
            relativePath: rel,
            size: entry.contentLength,
            etag: entry.etag,
            lastModified: entry.lastModified,
          });
        }
      }
    };

    let inFlight = 0;
    await new Promise<void>((resolve) => {
      const pump = (): void => {
        if (ctx.isCancelled()) {
          if (inFlight === 0) resolve();
          return;
        }
        while (inFlight < WEBDAV_DIR_CONCURRENCY && dirQueue.length > 0) {
          const nextDir = dirQueue.shift()!;
          inFlight++;
          void scanDir(nextDir)
            .catch((err) => {
              if (err instanceof TransferCancelledError || ctx.isCancelled()) {
                return;
              }
              const rawMsg = err instanceof Error ? err.message : String(err);
              errors.push(
                `PROPFIND ${nextDir || "/"} error: ${redactRuleSecrets(rawMsg, rule, ctx.secrets)}`,
              );
            })
            .finally(() => {
              inFlight--;
              if (dirQueue.length === 0 && inFlight === 0) {
                resolve();
              } else {
                pump();
              }
            });
        }
        if (dirQueue.length === 0 && inFlight === 0) {
          resolve();
        }
      };
      pump();
    });

    const entries = Array.from(entriesByPath.values()).sort((a, b) =>
      a.relativePath.localeCompare(b.relativePath),
    );

    return {
      entries,
      scannedDirs,
      complete: !ctx.isCancelled() && errors.length === 0,
      errors,
    };
  }
}

export const webDavProvider = new WebDavProvider();
