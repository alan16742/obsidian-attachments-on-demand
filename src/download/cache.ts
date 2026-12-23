import type { TFile, Vault } from "obsidian";
import {
  isExtensionAllowed,
  isRuleConfigured,
  normalizeFolder,
  resolveRemoteTarget,
} from "../rules";
import type { SecretResolver } from "../secrets";
import { isLruManagedMatch, type LruManagedEntry } from "../storage";
import type { DehydrateSummary, FolderRule } from "../types";
import type { InternalWriteSuppressor } from "../write-suppressor";

export async function dehydrateFile(vault: Vault, file: TFile): Promise<number> {
  const prevSize = file.stat.size;
  if (prevSize === 0) return 0;
  await vault.modifyBinary(file, new ArrayBuffer(0));
  return prevSize;
}

export interface DehydrateRuleOptions {
  /** All configured rules, used to avoid dehydrating files owned by a more specific nested rule. */
  allRules?: FolderRule[];
  /** Paths currently hydrating/uploading that must not be dehydrated. */
  protectedPaths?: ReadonlySet<string>;
  /** Live predicate checked right before dehydrating each file. */
  isProtected?: (path: string) => boolean;
  /** Optional internal write suppressor so dehydrate writes never trigger upload listeners. */
  suppressor?: InternalWriteSuppressor;
  /** Optional callback invoked after each file is dehydrated (e.g. to prune LRU store). */
  onDehydrated?: (path: string) => void;
  /** Optional secret resolver to ensure S3 rules have their secret available before dehydrating. */
  secrets?: SecretResolver;
  log?: (msg: string, ...args: unknown[]) => void;
}

export async function dehydrateRuleFolder(
  vault: Vault,
  rule: FolderRule,
  extensions: string[],
  options: DehydrateRuleOptions = {},
): Promise<DehydrateSummary> {
  const folder = normalizeFolder(rule.localFolder);
  if (!folder || !isRuleConfigured(rule, options.secrets)) {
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
      const owner = resolveRemoteTarget(file.path, ownershipRules, options.secrets);
      if (owner && owner.rule.id !== rule.id) continue;
    }

    try {
      const freed = options.suppressor
        ? await options.suppressor.withSuppression(file.path, () =>
            dehydrateFile(vault, file),
          )
        : await dehydrateFile(vault, file);
      if (freed > 0) {
        reclaimedBytes += freed;
        dehydratedFiles++;
        options.onDehydrated?.(file.path);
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
  secrets?: SecretResolver,
): TFile[] {
  const hasValidRule = rules.some(
    (r) => r.enabled && isRuleConfigured(r, secrets),
  );
  if (!hasValidRule) return [];

  const result: TFile[] = [];
  for (const file of vault.getFiles()) {
    if (file.stat.size <= 0) continue;
    if (!isExtensionAllowed(file.path, extensions)) continue;
    if (resolveRemoteTarget(file.path, rules, secrets)) {
      result.push(file);
    }
  }
  return result;
}

export function getCacheUsage(
  vault: Vault,
  rules: FolderRule[],
  extensions: string[],
  secrets?: SecretResolver,
  isExcluded?: (path: string) => boolean,
  managedEntries?: ReadonlyMap<string, LruManagedEntry>,
): CacheUsageStats {
  const hasValidRule = rules.some(
    (r) => r.enabled && isRuleConfigured(r, secrets),
  );
  if (!hasValidRule) return { hydratedFiles: 0, totalBytes: 0 };

  let hydratedFiles = 0;
  let totalBytes = 0;
  for (const f of vault.getFiles()) {
    if (f.stat.size <= 0) continue;
    if (!isExtensionAllowed(f.path, extensions)) continue;
    if (isExcluded?.(f.path)) continue;
    const target = resolveRemoteTarget(f.path, rules, secrets);
    if (!target) continue;
    if (
      managedEntries &&
      !isLruManagedMatch(managedEntries.get(f.path), f.stat, target.remoteUrl)
    ) {
      continue;
    }
    hydratedFiles++;
    totalBytes += f.stat.size;
  }
  return { hydratedFiles, totalBytes };
}

export interface EnforceCacheLimitOptions {
  /** Paths excluded from both eviction and cache-cap byte accounting (e.g. pending uploads). */
  isExcludedFromUsage?: (path: string) => boolean;
  /** Optional internal write suppressor so eviction writes never trigger upload listeners. */
  suppressor?: InternalWriteSuppressor;
  /** Optional callback invoked after each file is evicted (e.g. to prune LRU store). */
  onDehydrated?: (path: string) => void;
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
  secrets?: SecretResolver,
  options: EnforceCacheLimitOptions = {},
): Promise<DehydrateSummary> {
  if (maxBytes <= 0) {
    return { dehydratedFiles: 0, reclaimedBytes: 0 };
  }

  const hasValidRule = rules.some(
    (r) => r.enabled && isRuleConfigured(r, secrets),
  );
  if (!hasValidRule) {
    return { dehydratedFiles: 0, reclaimedBytes: 0 };
  }

  const isProtected =
    typeof protectedPaths === "function"
      ? protectedPaths
      : (path: string) => protectedPaths.has(path);

  const managedFiles: Array<{
    file: TFile;
    remoteUrl: string;
    entry: LruManagedEntry;
  }> = [];

  for (const file of vault.getFiles()) {
    if (file.stat.size <= 0) continue;
    if (!isExtensionAllowed(file.path, extensions)) continue;
    if (options.isExcludedFromUsage?.(file.path)) continue;
    const target = resolveRemoteTarget(file.path, rules, secrets);
    if (!target) continue;
    const entry = managedEntries.get(file.path);
    if (!isLruManagedMatch(entry, file.stat, target.remoteUrl)) continue;
    managedFiles.push({ file, remoteUrl: target.remoteUrl, entry: entry! });
  }

  let totalBytes = 0;
  for (const item of managedFiles) {
    totalBytes += item.file.stat.size;
  }

  if (totalBytes <= maxBytes) {
    return { dehydratedFiles: 0, reclaimedBytes: 0 };
  }

  const candidates = managedFiles
    .filter((item) => !isProtected(item.file.path))
    .sort((a, b) => {
      if (a.entry.accessedAt !== b.entry.accessedAt) {
        return a.entry.accessedAt - b.entry.accessedAt;
      }
      return a.file.path.localeCompare(b.file.path);
    });

  let dehydratedFiles = 0;
  let reclaimedBytes = 0;

  for (const { file, remoteUrl } of candidates) {
    if (totalBytes <= maxBytes) break;
    if (isProtected(file.path)) continue;
    if (options.isExcludedFromUsage?.(file.path)) continue;
    if (file.stat.size <= 0) continue;
    if (!isLruManagedMatch(managedEntries.get(file.path), file.stat, remoteUrl)) {
      continue;
    }

    try {
      const freed = options.suppressor
        ? await options.suppressor.withSuppression(file.path, () =>
            dehydrateFile(vault, file),
          )
        : await dehydrateFile(vault, file);
      if (freed > 0) {
        totalBytes -= freed;
        reclaimedBytes += freed;
        dehydratedFiles++;
        options.onDehydrated?.(file.path);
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

/**
 * Dehydrates all enabled, properly configured folder rules and aggregates totals.
 */
export async function dehydrateAllRules(
  vault: Vault,
  rules: FolderRule[],
  extensions: string[],
  options: Omit<DehydrateRuleOptions, "allRules"> = {},
): Promise<{
  configuredRules: number;
  dehydratedFiles: number;
  reclaimedBytes: number;
}> {
  const enabledRules = rules.filter(
    (r) => r.enabled && isRuleConfigured(r, options.secrets),
  );
  let dehydratedFiles = 0;
  let reclaimedBytes = 0;
  for (const rule of enabledRules) {
    const s = await dehydrateRuleFolder(vault, rule, extensions, {
      ...options,
      allRules: rules,
    });
    dehydratedFiles += s.dehydratedFiles;
    reclaimedBytes += s.reclaimedBytes;
  }
  return {
    configuredRules: enabledRules.length,
    dehydratedFiles,
    reclaimedBytes,
  };
}
