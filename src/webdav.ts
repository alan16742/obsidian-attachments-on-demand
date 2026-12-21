import { requestUrl, type TFile, type Vault } from "obsidian";
import type { RequestUrlFn } from "./downloader";
import {
  buildRuleAuthHeaders,
  encodePathSegments,
  isExtensionAllowed,
  normalizeBaseUrl,
  normalizeFolder,
  resolveRemoteTarget,
} from "./placeholder";
import type {
  DehydrateSummary,
  FolderRule,
  SyncRuleSummary,
} from "./types";

export interface PropfindEntry {
  href: string;
  isCollection: boolean;
  contentLength?: number;
}

export function decodeXmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) =>
      String.fromCodePoint(parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_, dec: string) =>
      String.fromCodePoint(parseInt(dec, 10)),
    )
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/**
 * Namespace-agnostic WebDAV PROPFIND multistatus XML parser.
 * Works identically in browser WebViews and Node test environments.
 */
export function parsePropfindXml(xmlText: string): PropfindEntry[] {
  const entries: PropfindEntry[] = [];
  const responseRe =
    /<(?:[a-zA-Z0-9_-]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?response>/gi;
  const hrefRe =
    /<(?:[a-zA-Z0-9_-]+:)?href\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?href>/i;
  const resTypeRe =
    /<(?:[a-zA-Z0-9_-]+:)?resourcetype\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?resourcetype>/i;
  const collectionRe = /<(?:[a-zA-Z0-9_-]+:)?collection\b/i;
  const lenRe =
    /<(?:[a-zA-Z0-9_-]+:)?getcontentlength\b[^>]*>(\d+)<\/(?:[a-zA-Z0-9_-]+:)?getcontentlength>/i;

  let match: RegExpExecArray | null;
  while ((match = responseRe.exec(xmlText)) !== null) {
    const block = match[1];
    const hrefMatch = hrefRe.exec(block);
    if (!hrefMatch) continue;

    const href = decodeXmlEntities(hrefMatch[1].trim());
    if (!href) continue;

    const resTypeMatch = resTypeRe.exec(block);
    const isCollection = resTypeMatch
      ? collectionRe.test(resTypeMatch[1])
      : href.endsWith("/");

    const lenMatch = lenRe.exec(block);
    const contentLength = lenMatch ? Number(lenMatch[1]) : undefined;

    entries.push({ href, isCollection, contentLength });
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
    if (!seg || seg === "." || seg === ".." || seg.includes("\\") || seg.includes("\0")) {
      return null;
    }
  }
  return relSegs.join("/");
}

async function ensureVaultFolderTree(
  vault: Vault,
  folderPath: string,
): Promise<void> {
  const parts = folderPath.split("/").filter(Boolean);
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    if (!(await vault.adapter.exists(current))) {
      try {
        await vault.createFolder(current);
      } catch {
        // Ignore race when folder already exists.
        if (!(await vault.adapter.exists(current))) {
          await vault.adapter.mkdir(current);
        }
      }
    }
  }
}

export interface SyncRuleOptions {
  requestFn?: RequestUrlFn;
  dirConcurrency?: number;
  isCancelled?: () => boolean;
  log?: (msg: string, ...args: unknown[]) => void;
  /** All configured rules, used to avoid pruning files owned by a more specific nested rule. */
  allRules?: FolderRule[];
  /** Paths currently hydrating that must not be deleted during sync. */
  protectedPaths?: ReadonlySet<string>;
  /**
   * Removes a non-0-byte local-only file using Obsidian's user deletion preference
   * (typically `app.fileManager.trashFile(file)`).
   */
  trashFile?: (file: TFile) => Promise<void>;
}

/**
 * Scans a rule's WebDAV remoteBaseUrl recursively (Depth: 1), creates 0-byte
 * empty placeholder files for remote files not yet present locally, and cleans
 * up local files missing from remote once the remote scan completes cleanly
 * (0-byte placeholders are deleted directly; non-empty files follow Obsidian's
 * user deletion preference).
 * Strictly cloud -> local one-way: never overwrites existing files and never writes to remote.
 */
export async function syncPlaceholdersForRule(
  vault: Vault,
  rule: FolderRule,
  extensions: string[],
  options: SyncRuleOptions = {},
): Promise<SyncRuleSummary> {
  const localFolder = normalizeFolder(rule.localFolder);
  const remoteBaseUrl = normalizeBaseUrl(rule.remoteBaseUrl);
  const summary: SyncRuleSummary = {
    localFolder,
    scannedDirs: 0,
    remoteMatchedFiles: 0,
    created: 0,
    skippedExisting: 0,
    removedPlaceholders: 0,
    removedLocalFiles: 0,
    errors: [],
  };

  if (!localFolder || !remoteBaseUrl) {
    summary.errors.push("Rule has empty localFolder or invalid remoteBaseUrl");
    return summary;
  }

  const doRequest = options.requestFn ?? requestUrl;
  const isCancelled = options.isCancelled ?? (() => false);
  const log = options.log ?? (() => {});
  const authHeaders = buildRuleAuthHeaders(rule);

  const visitedDirs = new Set<string>();
  const dirQueue: string[] = [""];
  visitedDirs.add("");

  const remoteFiles: string[] = [];

  const scanDir = async (relDir: string): Promise<void> => {
    if (isCancelled()) return;
    const url = relDir
      ? `${remoteBaseUrl}/${encodePathSegments(relDir)}/`
      : `${remoteBaseUrl}/`;

    log("PROPFIND Depth: 1", url);
    const res = await doRequest({
      url,
      method: "PROPFIND",
      headers: {
        ...authHeaders,
        Depth: "1",
      },
      throw: false,
    });

    if (res.status !== 207 && (res.status < 200 || res.status >= 300)) {
      summary.errors.push(`PROPFIND ${relDir || "/"} failed with HTTP ${res.status}`);
      return;
    }

    summary.scannedDirs++;
    const entries = parsePropfindXml(res.text);
    for (const entry of entries) {
      const rel = extractRelativePathFromHref(entry.href, remoteBaseUrl);
      if (rel === null || rel === "" || rel === relDir) {
        continue;
      }
      if (entry.isCollection) {
        if (!visitedDirs.has(rel)) {
          visitedDirs.add(rel);
          dirQueue.push(rel);
        }
      } else if (isExtensionAllowed(rel, extensions)) {
        remoteFiles.push(rel);
      }
    }
  };

  const concurrency = Math.max(1, Math.min(6, options.dirConcurrency ?? 3));
  let inFlight = 0;

  await new Promise<void>((resolve) => {
    const pump = (): void => {
      if (isCancelled()) {
        if (inFlight === 0) resolve();
        return;
      }
      while (inFlight < concurrency && dirQueue.length > 0) {
        const nextDir = dirQueue.shift()!;
        inFlight++;
        void scanDir(nextDir)
          .catch((err) => {
            summary.errors.push(
              `PROPFIND ${nextDir || "/"} error: ${err instanceof Error ? err.message : String(err)}`,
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

  if (isCancelled()) return summary;

  // Only prune local-only files when the entire remote directory tree was scanned cleanly.
  const scanComplete =
    summary.errors.length === 0 && summary.scannedDirs > 0;

  // Deduplicate and sort for deterministic creation order.
  const uniqueRemoteFiles = Array.from(new Set(remoteFiles)).sort();
  summary.remoteMatchedFiles = uniqueRemoteFiles.length;

  const emptyBuf = new ArrayBuffer(0);
  const ensuredFolders = new Set<string>();

  for (const relPath of uniqueRemoteFiles) {
    if (isCancelled()) break;
    const localPath = `${localFolder}/${relPath}`;

    if (await vault.adapter.exists(localPath)) {
      summary.skippedExisting++;
      continue;
    }

    const lastSlash = localPath.lastIndexOf("/");
    const parentDir = lastSlash > 0 ? localPath.slice(0, lastSlash) : "";
    if (parentDir && !ensuredFolders.has(parentDir)) {
      await ensureVaultFolderTree(vault, parentDir);
      ensuredFolders.add(parentDir);
    }

    try {
      await vault.createBinary(localPath, emptyBuf);
      summary.created++;
    } catch (err) {
      summary.errors.push(
        `Create ${localPath} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (scanComplete && !isCancelled()) {
    const remoteLocalPaths = new Set(
      uniqueRemoteFiles.map((relPath) => `${localFolder}/${relPath}`),
    );
    const prefix = `${localFolder}/`;
    const ownershipRules =
      options.allRules && options.allRules.length > 0
        ? options.allRules.map((r) =>
            r.id === rule.id ? { ...r, enabled: true } : r,
          )
        : null;

    for (const file of vault.getFiles()) {
      if (isCancelled()) break;
      if (!file.path.startsWith(prefix)) continue;
      if (!isExtensionAllowed(file.path, extensions)) continue;
      if (remoteLocalPaths.has(file.path)) continue;
      if (options.protectedPaths?.has(file.path)) continue;

      if (ownershipRules) {
        const owner = resolveRemoteTarget(file.path, ownershipRules);
        if (owner && owner.rule.id !== rule.id) continue;
      }

      try {
        if (file.stat.size === 0) {
          await vault.delete(file);
          summary.removedPlaceholders++;
          log("Deleted stale 0-byte placeholder:", file.path);
        } else {
          if (options.trashFile) {
            await options.trashFile(file);
          } else {
            await vault.delete(file);
          }
          summary.removedLocalFiles++;
          log("Removed local-only file:", file.path);
        }
      } catch (err) {
        summary.errors.push(
          `Remove ${file.path} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  } else if (!scanComplete) {
    log(
      `Skipping local cleanup for "${localFolder}" because remote scan was incomplete`,
    );
  }

  return summary;
}

export async function dehydrateFile(vault: Vault, file: TFile): Promise<number> {
  const prevSize = file.stat.size;
  if (prevSize === 0) return 0;
  await vault.modifyBinary(file, new ArrayBuffer(0));
  return prevSize;
}

export interface DehydrateRuleOptions {
  /** All configured rules, used to avoid dehydrating files owned by a more specific nested rule. */
  allRules?: FolderRule[];
  /** Paths currently hydrating that must not be dehydrated. */
  protectedPaths?: ReadonlySet<string>;
  /** Live predicate checked right before dehydrating each file. */
  isProtected?: (path: string) => boolean;
  log?: (msg: string, ...args: unknown[]) => void;
}

export async function dehydrateRuleFolder(
  vault: Vault,
  rule: FolderRule,
  extensions: string[],
  options: DehydrateRuleOptions = {},
): Promise<DehydrateSummary> {
  const folder = normalizeFolder(rule.localFolder);
  const remoteBaseUrl = normalizeBaseUrl(rule.remoteBaseUrl);
  if (!folder || !remoteBaseUrl) {
    return { dehydratedFiles: 0, reclaimedBytes: 0 };
  }

  let dehydratedFiles = 0;
  let reclaimedBytes = 0;
  const prefix = `${folder}/`;
  const checkProtected = (path: string): boolean =>
    Boolean(options.protectedPaths?.has(path) || options.isProtected?.(path));
  const ownershipRules =
    options.allRules && options.allRules.length > 0
      ? options.allRules.map((r) =>
          r.id === rule.id ? { ...r, enabled: true } : r,
        )
      : null;

  for (const file of vault.getFiles()) {
    if (!file.path.startsWith(prefix)) continue;
    if (!isExtensionAllowed(file.path, extensions)) continue;
    if (file.stat.size <= 0) continue;
    if (checkProtected(file.path)) continue;

    if (ownershipRules) {
      const owner = resolveRemoteTarget(file.path, ownershipRules);
      if (owner && owner.rule.id !== rule.id) continue;
    }

    try {
      const freed = await dehydrateFile(vault, file);
      if (freed > 0) {
        reclaimedBytes += freed;
        dehydratedFiles++;
      }
    } catch (err) {
      options.log?.(
        `Failed to dehydrate ${file.path}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  return { dehydratedFiles, reclaimedBytes };
}

export interface CacheUsageStats {
  hydratedFiles: number;
  totalBytes: number;
}

export function getHydratedFilesForRules(
  vault: Vault,
  rules: FolderRule[],
  extensions: string[],
): TFile[] {
  const hasValidRule = rules.some(
    (r) =>
      r.enabled &&
      Boolean(normalizeFolder(r.localFolder)) &&
      Boolean(normalizeBaseUrl(r.remoteBaseUrl)),
  );
  if (!hasValidRule) return [];

  const result: TFile[] = [];
  for (const file of vault.getFiles()) {
    if (file.stat.size <= 0) continue;
    if (!isExtensionAllowed(file.path, extensions)) continue;
    if (resolveRemoteTarget(file.path, rules)) {
      result.push(file);
    }
  }
  return result;
}

export function getCacheUsage(
  vault: Vault,
  rules: FolderRule[],
  extensions: string[],
): CacheUsageStats {
  const files = getHydratedFilesForRules(vault, rules, extensions);
  let totalBytes = 0;
  for (const f of files) {
    totalBytes += f.stat.size;
  }
  return { hydratedFiles: files.length, totalBytes };
}

/**
 * Enforces the global local cache cap by dehydrating least-recently-used files
 * back to 0-byte placeholders until total hydrated size is within maxBytes.
 * Never evicts paths in protectedPaths (e.g. just-hydrated or currently hydrating files).
 */
export async function enforceLocalCacheLimit(
  vault: Vault,
  rules: FolderRule[],
  extensions: string[],
  maxBytes: number,
  lastAccessedAt: ReadonlyMap<string, number>,
  protectedPaths: ReadonlySet<string> | ((path: string) => boolean),
  log?: (msg: string, ...args: unknown[]) => void,
): Promise<DehydrateSummary> {
  if (maxBytes <= 0) {
    return { dehydratedFiles: 0, reclaimedBytes: 0 };
  }

  const isProtected =
    typeof protectedPaths === "function"
      ? protectedPaths
      : (path: string) => protectedPaths.has(path);

  const hydratedFiles = getHydratedFilesForRules(vault, rules, extensions);
  let totalBytes = 0;
  for (const f of hydratedFiles) {
    totalBytes += f.stat.size;
  }

  if (totalBytes <= maxBytes) {
    return { dehydratedFiles: 0, reclaimedBytes: 0 };
  }

  const candidates = hydratedFiles
    .filter((f) => !isProtected(f.path))
    .sort((a, b) => {
      const aTime = lastAccessedAt.get(a.path) ?? a.stat.mtime;
      const bTime = lastAccessedAt.get(b.path) ?? b.stat.mtime;
      if (aTime !== bTime) return aTime - bTime;
      return a.path.localeCompare(b.path);
    });

  let dehydratedFiles = 0;
  let reclaimedBytes = 0;

  for (const file of candidates) {
    if (totalBytes <= maxBytes) break;
    if (isProtected(file.path)) continue;
    if (file.stat.size <= 0) continue;

    try {
      const freed = await dehydrateFile(vault, file);
      if (freed > 0) {
        totalBytes -= freed;
        reclaimedBytes += freed;
        dehydratedFiles++;
      }
    } catch (err) {
      log?.(
        `Failed to dehydrate ${file.path} during cache eviction:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  return { dehydratedFiles, reclaimedBytes };
}
