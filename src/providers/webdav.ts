import { requestUrl, type RequestUrlResponse } from "obsidian";
import {
  encodePathSegments,
  isExtensionAllowed,
  isRuleConfigured,
  normalizeBaseUrl,
} from "../rules";
import {
  EMPTY_SECRET_RESOLVER,
  redactRuleSecrets,
  type SecretResolver,
} from "../secrets";
import type { WebDavRule } from "../types";
import {
  buildRuleAuthHeaders,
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

const MKCOL_OK_STATUSES = new Set([200, 201, 204, 301, 405]);
/**
 * For WebDAV uploads up to this size, issue PUT optimistically without pre-flight MKCOL
 * (saves 1+ RTTs when parent folders already exist) and fall back to MKCOL only on 404/409.
 * Larger bodies pre-create unverified nested folders via bottom-up MKCOL to avoid re-uploading large payloads.
 */
const OPTIMISTIC_WEBDAV_PUT_MAX_BYTES = 2 * 1024 * 1024;
const WEBDAV_CONFIG_ERROR = "Rule has empty localFolder or invalid remoteBaseUrl";

export interface PropfindEntry {
  href: string;
  isCollection: boolean;
  contentLength?: number;
  etag?: string;
}

function getParentRelativeDir(relativePath: string): string {
  const clean = relativePath.replace(/^\/+|\/+$/g, "");
  const slash = clean.lastIndexOf("/");
  return slash > 0 ? clean.slice(0, slash) : "";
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

  const multistatus = parsedRoot.value;

  const entries: PropfindEntry[] = [];
  for (const response of asXmlArray(multistatus.response)) {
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

    for (const ps of activePropstats) {
      const prop = ps.prop;
      if (!isXmlRecord(prop)) continue;

      if ("resourcetype" in prop) {
        hasResourceType = true;
        const rt = prop.resourcetype;
        if (isXmlRecord(rt) && "collection" in rt) {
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
        if (rawEtag) {
          etag = rawEtag;
        }
      }
    }

    if (!hasResourceType) {
      isCollection = href.endsWith("/");
    }

    const entry: PropfindEntry = { href, isCollection, contentLength };
    if (etag !== undefined) {
      entry.etag = etag;
    }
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

  if (resolved.origin !== base.origin) {
    return null;
  }

  const baseSegs = decodePathnameSegments(base.pathname);
  const itemSegs = decodePathnameSegments(resolved.pathname);

  if (itemSegs.length < baseSegs.length) {
    return null;
  }
  for (let i = 0; i < baseSegs.length; i++) {
    if (itemSegs[i] !== baseSegs[i]) {
      return null;
    }
  }

  const relSegs = itemSegs.slice(baseSegs.length);
  for (const seg of relSegs) {
    if (
      !seg ||
      seg === "." ||
      seg === ".." ||
      seg.includes("/") ||
      seg.includes("\\") ||
      seg.includes("\0")
    ) {
      return null;
    }
  }
  return relSegs.join("/");
}

export class WebDavProvider implements RemoteProvider<WebDavRule> {
  readonly id = "webdav" as const;
  private readonly verifiedDirsByScope = new WeakMap<object, Set<string>>();

  isRuleConfigured(rule: WebDavRule, secrets?: SecretResolver): boolean {
    return isRuleConfigured(rule, secrets);
  }

  getConfigError(rule: WebDavRule, secrets?: SecretResolver): string | null {
    return this.isRuleConfigured(rule, secrets) ? null : WEBDAV_CONFIG_ERROR;
  }

  buildObjectUrl(rule: WebDavRule, relativePath: string): string {
    const baseUrl = normalizeBaseUrl(rule.remoteBaseUrl);
    if (!baseUrl) return "";
    return `${baseUrl}/${encodePathSegments(relativePath)}`;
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
    secrets: SecretResolver = EMPTY_SECRET_RESOLVER,
  ): Promise<PreparedRequest> {
    const headers: Record<string, string> = {};
    const authHeaders = buildRuleAuthHeaders(rule, secrets);
    for (const [k, v] of Object.entries(authHeaders)) {
      setHeaderIgnoreCase(headers, k, v);
    }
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
    const url = this.buildObjectUrl(rule, relativePath);
    const remoteBaseUrl = normalizeBaseUrl(rule.remoteBaseUrl);
    if (!url || !remoteBaseUrl) {
      throw new Error(WEBDAV_CONFIG_ERROR);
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
          { url, method: "PROPFIND", headers: { Depth: "0" } },
          secrets,
        );
        return {
          url: prepared.url,
          method: "PROPFIND",
          headers: prepared.headers,
          throw: false,
        };
      },
      rule,
      secrets,
      isCancelled,
      log,
      label: `PROPFIND Depth: 0 ${relativePath}`,
      retryDelayBaseMs: ctx.retryDelayBaseMs,
    });

    if (res.status === 404) {
      return { exists: false };
    }
    if (res.status === 207 || (res.status >= 200 && res.status < 300)) {
      const parsed = parsePropfindXml(res.text);
      if (parsed.length === 0) {
        return { exists: false };
      }
      const normalizedTarget = relativePath.replace(/^\/+|\/+$/g, "");
      const matched =
        parsed.find(
          (entry) =>
            extractRelativePathFromHref(entry.href, remoteBaseUrl) ===
            normalizedTarget,
        ) ?? (parsed.length === 1 ? parsed[0] : undefined);
      if (!matched) {
        return { exists: false };
      }
      return {
        exists: true,
        contentLength: matched.contentLength,
        etag: matched.etag,
      };
    }
    throw new Error(
      redactRuleSecrets(
        `PROPFIND Depth: 0 failed with HTTP ${res.status}`,
        rule,
        secrets,
      ),
    );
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
    const cleanDir = relativeDir.replace(/^\/+|\/+$/g, "");
    const dirUrl = this.buildCollectionUrl(rule, cleanDir);
    if (!remoteBaseUrl || !dirUrl) {
      throw new Error(WEBDAV_CONFIG_ERROR);
    }

    const doRequest = ctx.requestFn ?? requestUrl;
    const secrets = ctx.secrets ?? EMPTY_SECRET_RESOLVER;
    const isCancelled = ctx.isCancelled ?? (() => false);
    const log = ctx.log ?? (() => {});

    log("PROPFIND Depth: 1 (batch dir)", dirUrl);
    const res = await requestWithRetry({
      doRequest,
      buildParam: async () => {
        const prepared = await this.prepareRequest(
          rule,
          { url: dirUrl, method: "PROPFIND", headers: { Depth: "1" } },
          secrets,
        );
        return {
          url: prepared.url,
          method: "PROPFIND",
          headers: prepared.headers,
          throw: false,
        };
      },
      rule,
      secrets,
      isCancelled,
      log,
      label: `PROPFIND Depth: 1 ${cleanDir || "/"}`,
      retryDelayBaseMs: ctx.retryDelayBaseMs,
    });

    if (res.status === 404) {
      return new Map();
    }
    if (res.status !== 207 && (res.status < 200 || res.status >= 300)) {
      throw new Error(
        redactRuleSecrets(
          `PROPFIND Depth: 1 ${cleanDir || "/"} failed with HTTP ${res.status}`,
          rule,
          secrets,
        ),
      );
    }

    const parsed = parsePropfindXml(res.text);
    const entries = new Map<string, RemoteObjectStat>();
    for (const entry of parsed) {
      if (entry.isCollection) continue;
      const rel = extractRelativePathFromHref(entry.href, remoteBaseUrl);
      if (!rel || rel === cleanDir) continue;
      if (getParentRelativeDir(rel) !== cleanDir) continue;
      entries.set(rel, {
        exists: true,
        contentLength: entry.contentLength,
        etag: entry.etag,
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
    for (const dir of dirs) {
      verifiedDirs.add(`${ruleId}:${dir}`);
    }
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
    if (parentDirs.length === 0) return;

    const doRequest = ctx.requestFn ?? requestUrl;
    const secrets = ctx.secrets ?? EMPTY_SECRET_RESOLVER;
    const isCancelled = ctx.isCancelled ?? (() => false);
    const log = ctx.log ?? (() => {});

    const mkcolDir = async (dir: string): Promise<RequestUrlResponse> => {
      const dirUrl = this.buildCollectionUrl(rule, dir);
      if (!dirUrl) {
        throw new Error("Invalid WebDAV remoteBaseUrl");
      }
      log("WebDAV MKCOL", dirUrl);
      return requestWithRetry({
        doRequest,
        buildParam: async () => {
          const prepared = await this.prepareRequest(
            rule,
            { url: dirUrl, method: "MKCOL", headers: {} },
            secrets,
          );
          return {
            url: prepared.url,
            method: "MKCOL",
            headers: prepared.headers,
            throw: false,
          };
        },
        rule,
        secrets,
        isCancelled,
        log,
        label: `MKCOL ${dir}`,
        retryDelayBaseMs: ctx.retryDelayBaseMs,
      });
    };

    const ensureAtIndex = async (idx: number): Promise<void> => {
      if (idx < 0) return;
      if (isCancelled()) {
        throw new TransferCancelledError();
      }
      const dir = parentDirs[idx];
      if (verifiedDirs?.has(`${rule.id}:${dir}`)) {
        return;
      }

      let res = await mkcolDir(dir);
      if ((res.status === 409 || res.status === 404) && idx > 0) {
        await ensureAtIndex(idx - 1);
        res = await mkcolDir(dir);
      }

      if (!MKCOL_OK_STATUSES.has(res.status)) {
        throw new Error(
          redactRuleSecrets(
            `WebDAV MKCOL ${dir} failed with HTTP ${res.status}`,
            rule,
            secrets,
          ),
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
  ): Promise<void> {
    const url = this.buildObjectUrl(rule, relativePath);
    if (!url) {
      throw new Error(WEBDAV_CONFIG_ERROR);
    }

    const secrets = ctx.secrets ?? EMPTY_SECRET_RESOLVER;
    const log = ctx.log ?? (() => {});
    const verifiedDirs = this.getVerifiedDirSet(ctx.cacheScope);
    const parentDirs = getWebDavParentDirs(relativePath);
    const deepestParent =
      parentDirs.length > 0 ? parentDirs[parentDirs.length - 1] : "";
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
      for (const dir of parentDirs) {
        verifiedDirs?.delete(`${rule.id}:${dir}`);
      }
      log(
        `WebDAV PUT got HTTP ${res.status} for ${relativePath}, ensuring parent dirs via MKCOL and retrying`,
      );
      await this.ensureParentDirs(rule, parentDirs, verifiedDirs, ctx);
      res = await sendPutObject(this, rule, url, relativePath, body, ctx);
    }

    if (res.status < 200 || res.status >= 300) {
      throw new Error(
        redactRuleSecrets(
          `HTTP ${res.status} while uploading ${relativePath}`,
          rule,
          secrets,
        ),
      );
    }

    if (parentDirs.length > 0) {
      this.markDirsVerified(verifiedDirs, rule.id, parentDirs);
    }
  }

  async list(rule: WebDavRule, ctx: ListContext): Promise<RemoteListResult> {
    const remoteBaseUrl = normalizeBaseUrl(rule.remoteBaseUrl);
    if (!remoteBaseUrl) {
      return {
        entries: [],
        scannedDirs: 0,
        complete: false,
        errors: [WEBDAV_CONFIG_ERROR],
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
      const res = await requestWithRetry({
        doRequest: ctx.requestFn,
        buildParam: async () => {
          const prepared = await this.prepareRequest(
            rule,
            {
              url,
              method: "PROPFIND",
              headers: { Depth: "1" },
            },
            ctx.secrets,
          );
          return {
            url: prepared.url,
            method: "PROPFIND",
            headers: prepared.headers,
            throw: false,
          };
        },
        rule,
        secrets: ctx.secrets,
        isCancelled: ctx.isCancelled,
        log: ctx.log,
        label: `PROPFIND Depth: 1 ${relDir || "/"}`,
        retryDelayBaseMs: ctx.retryDelayBaseMs,
      });

      if (res.status !== 207 && (res.status < 200 || res.status >= 300)) {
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
        if (rel === null || rel === "" || rel === relDir) {
          continue;
        }
        if (entry.isCollection) {
          if (!visitedDirs.has(rel)) {
            visitedDirs.add(rel);
            dirQueue.push(rel);
          }
        } else if (isExtensionAllowed(rel, ctx.extensions)) {
          entriesByPath.set(rel, {
            relativePath: rel,
            size: entry.contentLength,
          });
        }
      }
    };

    const concurrency = Math.max(1, Math.min(6, ctx.dirConcurrency ?? 3));
    let inFlight = 0;

    await new Promise<void>((resolve) => {
      const pump = (): void => {
        if (ctx.isCancelled()) {
          if (inFlight === 0) resolve();
          return;
        }
        while (inFlight < concurrency && dirQueue.length > 0) {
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
    const complete =
      !ctx.isCancelled() && errors.length === 0 && scannedDirs > 0;

    return {
      entries,
      scannedDirs,
      complete,
      errors,
    };
  }
}

export const webDavProvider = new WebDavProvider();
