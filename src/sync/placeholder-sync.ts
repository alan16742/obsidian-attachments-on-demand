import { requestUrl, type TFile, type Vault } from "obsidian";
import type { LocalDeletePolicy } from "../local-delete";
import {
  isExtensionAllowed,
  normalizeFolder,
  redactRuleSecrets,
  resolveRemoteTarget,
} from "../placeholder";
import {
  getProviderForRule,
  type RemoteProvider,
  type RequestUrlFn,
} from "../providers";
import { EMPTY_SECRET_RESOLVER, type SecretResolver } from "../secrets";
import type { FolderRule, SyncRuleSummary } from "../types";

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
  maxKeysPerPage?: number;
  maxPages?: number;
  provider?: RemoteProvider;
  secrets?: SecretResolver;
  isCancelled?: () => boolean;
  log?: (msg: string, ...args: unknown[]) => void;
  /** All configured rules, used to avoid pruning files owned by a more specific nested rule. */
  allRules?: FolderRule[];
  /** Paths currently hydrating that must not be deleted during sync. */
  protectedPaths?: ReadonlySet<string>;
  /**
   * Explicit deletion policy for stale 0-byte placeholders and non-empty local-only files.
   * When omitted, stale 0-byte placeholders use `vault.delete`, and non-empty local-only
   * files are never deleted.
   */
  deletePolicy?: LocalDeletePolicy;
}

/**
 * Lists remote files for a FolderRule via its RemoteProvider (WebDAV or S3),
 * creates missing 0-byte placeholder files locally, and cleans up local files
 * missing from remote once the remote listing completes cleanly.
 * Strictly cloud -> local one-way: never overwrites existing files and never writes to remote.
 */
export async function syncPlaceholdersForRule(
  vault: Vault,
  rule: FolderRule,
  extensions: string[],
  options: SyncRuleOptions = {},
): Promise<SyncRuleSummary> {
  const localFolder = normalizeFolder(rule.localFolder);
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

  const provider = options.provider ?? getProviderForRule(rule);
  if (!localFolder || !provider.isRuleConfigured(rule)) {
    summary.errors.push(
      rule.provider === "s3"
        ? "S3 rule requires valid localFolder, endpoint, bucket, Access Key ID, and Secret Access Key"
        : "Rule has empty localFolder or invalid remoteBaseUrl",
    );
    return summary;
  }

  const doRequest = options.requestFn ?? requestUrl;
  const secrets = options.secrets ?? EMPTY_SECRET_RESOLVER;
  const isCancelled = options.isCancelled ?? (() => false);
  const log = options.log ?? (() => {});

  let scanComplete = false;
  let remotePaths: string[] = [];

  try {
    const listResult = await provider.list(rule, {
      extensions,
      requestFn: doRequest,
      secrets,
      isCancelled,
      log,
      dirConcurrency: options.dirConcurrency,
      maxKeysPerPage: options.maxKeysPerPage,
      maxPages: options.maxPages,
    });

    summary.scannedDirs = listResult.scannedDirs;
    for (const err of listResult.errors) {
      summary.errors.push(redactRuleSecrets(err, rule, secrets));
    }
    scanComplete =
      !isCancelled() && listResult.complete && listResult.errors.length === 0;
    remotePaths = listResult.entries.map((entry) => entry.relativePath);
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    summary.errors.push(
      `Remote list failed: ${redactRuleSecrets(rawMsg, rule, secrets)}`,
    );
    scanComplete = false;
  }

  if (isCancelled()) return summary;

  // Deduplicate and sort for deterministic creation order.
  const uniqueRemoteFiles = Array.from(new Set(remotePaths)).sort();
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

    const deletePlaceholder = options.deletePolicy
      ? (file: TFile) => options.deletePolicy!.deletePlaceholder(file)
      : (file: TFile) => vault.delete(file);

    const removeLocalFile = options.deletePolicy?.removeLocalFile;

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
          await deletePlaceholder(file);
          summary.removedPlaceholders++;
          log("Deleted stale 0-byte placeholder:", file.path);
        } else if (removeLocalFile) {
          await removeLocalFile(file);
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
