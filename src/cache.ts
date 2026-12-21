import type { TFile, Vault } from "obsidian";
import {
  isExtensionAllowed,
  isRuleConfigured,
  normalizeFolder,
  resolveRemoteTarget,
} from "./placeholder";
import type { SecretResolver } from "./secrets";
import type { DehydrateSummary, FolderRule } from "./types";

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
): CacheUsageStats {
  const files = getHydratedFilesForRules(vault, rules, extensions, secrets);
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
  secrets?: SecretResolver,
): Promise<DehydrateSummary> {
  if (maxBytes <= 0) {
    return { dehydratedFiles: 0, reclaimedBytes: 0 };
  }

  const isProtected =
    typeof protectedPaths === "function"
      ? protectedPaths
      : (path: string) => protectedPaths.has(path);

  const hydratedFiles = getHydratedFilesForRules(vault, rules, extensions, secrets);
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
