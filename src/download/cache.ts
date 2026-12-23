import type { TFile, Vault } from "obsidian";
import {
  buildRemoteUrlForRule,
  isExtensionAllowed,
  iterRuleFiles,
  normalizeFolder,
  resolveRemoteTarget,
} from "../core/rules";
import { isLruManagedMatch, type LruManagedEntry } from "../storage";
import type { DehydrateSummary, FolderRule } from "../core/types";
import type { InternalWriteSuppressor } from "../core/write-suppressor";

export interface DehydrateRuleOptions {
  /** All configured rules, used to avoid dehydrating files owned by a more specific nested rule. */
  allRules?: FolderRule[];
  /** Live predicate checked right before dehydrating each file. */
  isProtected?: (path: string) => boolean;
  /** Optional internal write suppressor so dehydrate writes never trigger upload listeners. */
  suppressor?: InternalWriteSuppressor;
  /** Optional callback invoked after each file is dehydrated (e.g. to prune LRU store). */
  onDehydrated?: (path: string) => void;
  /** Optional managed-cache registry used to distinguish synced cache from unmanaged local files. */
  managedEntries?: ReadonlyMap<string, LruManagedEntry>;
  /** When `managedEntries` is supplied, set `false` to skip unmanaged local files (default: true). */
  includeUnmanaged?: boolean;
  log?: (msg: string, ...args: unknown[]) => void;
}

export interface DehydratePreview {
  managedFiles: number;
  managedBytes: number;
  unmanagedFiles: number;
  unmanagedBytes: number;
}

export interface CacheUsageStats {
  hydratedFiles: number;
  totalBytes: number;
}

export interface EnforceCacheLimitOptions {
  /** Paths excluded from both eviction and cache-cap byte accounting (e.g. pending uploads). */
  isExcludedFromUsage?: (path: string) => boolean;
  /** Optional internal write suppressor so eviction writes never trigger upload listeners. */
  suppressor?: InternalWriteSuppressor;
  /** Optional callback invoked after each file is evicted (e.g. to prune LRU store). */
  onDehydrated?: (path: string) => void;
}

interface CacheFileItem {
  file: TFile;
  remoteUrl: string;
  entry?: LruManagedEntry;
}

function isFileManagedForRule(
  file: TFile,
  rule: FolderRule,
  prefix: string,
  managedEntries?: ReadonlyMap<string, LruManagedEntry>,
): boolean {
  if (!managedEntries) return false;
  const remoteUrl = buildRemoteUrlForRule(rule, file.path.slice(prefix.length));
  return Boolean(
    remoteUrl &&
      isLruManagedMatch(managedEntries.get(file.path), file.stat, remoteUrl),
  );
}

function* iterDehydrateCandidates(
  files: TFile[],
  rule: FolderRule,
  extensions: string[],
  options: Pick<DehydrateRuleOptions, "allRules" | "isProtected">,
): Generator<{ file: TFile; prefix: string }> {
  for (const item of iterRuleFiles(files, rule, extensions, options.allRules)) {
    if (item.file.stat.size <= 0 || options.isProtected?.(item.file.path)) {
      continue;
    }
    yield item;
  }
}

async function dehydrateOne(
  vault: Vault,
  file: TFile,
  options: Pick<DehydrateRuleOptions, "suppressor" | "onDehydrated" | "log">,
  errorSuffix = "",
): Promise<number> {
  const prevSize = file.stat.size;
  try {
    const truncate = () => vault.modifyBinary(file, new ArrayBuffer(0));
    if (options.suppressor) {
      await options.suppressor.withSuppression(file.path, truncate);
    } else {
      await truncate();
    }
    options.onDehydrated?.(file.path);
    return prevSize;
  } catch (err) {
    options.log?.(
      `Failed to dehydrate ${file.path}${errorSuffix}:`,
      err instanceof Error ? err.message : String(err),
    );
    return 0;
  }
}

function collectCacheFiles(
  vault: Vault,
  rules: FolderRule[],
  extensions: string[],
  isExcluded?: (path: string) => boolean,
  managedEntries?: ReadonlyMap<string, LruManagedEntry>,
): CacheFileItem[] {
  if (!rules.some((r) => r.enabled)) return [];
  const items: CacheFileItem[] = [];
  for (const file of vault.getFiles()) {
    if (
      file.stat.size <= 0 ||
      !isExtensionAllowed(file.path, extensions) ||
      isExcluded?.(file.path)
    ) {
      continue;
    }
    const target = resolveRemoteTarget(file.path, rules);
    if (!target) continue;
    const entry = managedEntries?.get(file.path);
    if (managedEntries && !isLruManagedMatch(entry, file.stat, target.remoteUrl)) {
      continue;
    }
    items.push({ file, remoteUrl: target.remoteUrl, entry });
  }
  return items;
}

export function previewDehydrateCandidates(
  vault: Vault,
  targetRules: FolderRule[],
  extensions: string[],
  options: Pick<DehydrateRuleOptions, "allRules" | "isProtected" | "managedEntries"> = {},
): DehydratePreview {
  const preview: DehydratePreview = {
    managedFiles: 0,
    managedBytes: 0,
    unmanagedFiles: 0,
    unmanagedBytes: 0,
  };
  const files = vault.getFiles();

  for (const rule of targetRules) {
    for (const { file, prefix } of iterDehydrateCandidates(files, rule, extensions, options)) {
      if (isFileManagedForRule(file, rule, prefix, options.managedEntries)) {
        preview.managedFiles++;
        preview.managedBytes += file.stat.size;
      } else {
        preview.unmanagedFiles++;
        preview.unmanagedBytes += file.stat.size;
      }
    }
  }
  return preview;
}

export async function dehydrateRuleFolder(
  vault: Vault,
  rule: FolderRule,
  extensions: string[],
  options: DehydrateRuleOptions = {},
): Promise<DehydrateSummary> {
  let dehydratedFiles = 0;
  let reclaimedBytes = 0;
  const skipUnmanaged =
    Boolean(options.managedEntries) && options.includeUnmanaged === false;

  for (const { file, prefix } of iterDehydrateCandidates(vault.getFiles(), rule, extensions, options)) {
    if (skipUnmanaged && !isFileManagedForRule(file, rule, prefix, options.managedEntries)) {
      continue;
    }
    const freed = await dehydrateOne(vault, file, options);
    if (freed > 0) {
      reclaimedBytes += freed;
      dehydratedFiles++;
    }
  }
  return { dehydratedFiles, reclaimedBytes };
}

export function getCacheUsage(
  vault: Vault,
  rules: FolderRule[],
  extensions: string[],
  isExcluded?: (path: string) => boolean,
  managedEntries?: ReadonlyMap<string, LruManagedEntry>,
): CacheUsageStats {
  const items = collectCacheFiles(vault, rules, extensions, isExcluded, managedEntries);
  let totalBytes = 0;
  for (const item of items) totalBytes += item.file.stat.size;
  return { hydratedFiles: items.length, totalBytes };
}

/**
 * Enforces the global local cache cap by dehydrating least-recently-used managed
 * cache files back to 0-byte placeholders until total managed cache size is within
 * maxBytes. Unmanaged local-only files and locally modified files whose fingerprint
 * no longer matches `managedEntries` are excluded from both byte accounting and
 * eviction. Never evicts paths in protectedPaths (e.g. just-hydrated, currently
 * hydrating, or pending upload files).
 */
export async function enforceLocalCacheLimit(
  vault: Vault,
  rules: FolderRule[],
  extensions: string[],
  maxBytes: number,
  managedEntries: ReadonlyMap<string, LruManagedEntry>,
  protectedPaths: ReadonlySet<string> | ((path: string) => boolean),
  log?: (msg: string, ...args: unknown[]) => void,
  options: EnforceCacheLimitOptions = {},
): Promise<DehydrateSummary> {
  if (maxBytes <= 0) return { dehydratedFiles: 0, reclaimedBytes: 0 };

  const managedFiles = collectCacheFiles(
    vault,
    rules,
    extensions,
    options.isExcludedFromUsage,
    managedEntries,
  );
  let totalBytes = 0;
  for (const item of managedFiles) totalBytes += item.file.stat.size;
  if (totalBytes <= maxBytes) return { dehydratedFiles: 0, reclaimedBytes: 0 };

  const isProtected =
    typeof protectedPaths === "function"
      ? protectedPaths
      : (path: string) => protectedPaths.has(path);

  const candidates = managedFiles
    .filter((item) => !isProtected(item.file.path))
    .sort(
      (a, b) =>
        a.entry!.accessedAt - b.entry!.accessedAt ||
        a.file.path.localeCompare(b.file.path),
    );

  let dehydratedFiles = 0;
  let reclaimedBytes = 0;
  const dehydrateOpts = { ...options, log };

  for (const { file, remoteUrl } of candidates) {
    if (totalBytes <= maxBytes) break;
    if (
      file.stat.size <= 0 ||
      isProtected(file.path) ||
      options.isExcludedFromUsage?.(file.path) ||
      !isLruManagedMatch(managedEntries.get(file.path), file.stat, remoteUrl)
    ) {
      continue;
    }
    const freed = await dehydrateOne(vault, file, dehydrateOpts, " during cache eviction");
    if (freed > 0) {
      totalBytes -= freed;
      reclaimedBytes += freed;
      dehydratedFiles++;
    }
  }
  return { dehydratedFiles, reclaimedBytes };
}

/**
 * Dehydrates all enabled folder rules with a non-empty localFolder and aggregates totals.
 */
export async function dehydrateAllRules(
  vault: Vault,
  rules: FolderRule[],
  extensions: string[],
  options: Omit<DehydrateRuleOptions, "allRules"> = {},
): Promise<DehydrateSummary> {
  let dehydratedFiles = 0;
  let reclaimedBytes = 0;
  for (const rule of rules) {
    if (!rule.enabled || !normalizeFolder(rule.localFolder)) continue;
    const s = await dehydrateRuleFolder(vault, rule, extensions, { ...options, allRules: rules });
    dehydratedFiles += s.dehydratedFiles;
    reclaimedBytes += s.reclaimedBytes;
  }
  return { dehydratedFiles, reclaimedBytes };
}
