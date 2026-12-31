import {
  requestUrl,
  type FileManager,
  type TFile,
  type Vault,
} from "obsidian";
import {
  getProviderForRule,
  redactRuleSecrets,
  type RequestUrlFn,
} from "../providers";
import type { RemoteEntry } from "../providers/types";
import {
  errorMessage,
  isFileOwnedByRule,
  iterRuleFiles,
  normalizeFolder,
  parseRuleFolder,
  remotePathToLocalPath,
} from "../core/rules";
import {
  EMPTY_SECRET_RESOLVER,
  type SecretResolver,
} from "../core/secrets";
import type { FolderRule, SyncRuleSummary } from "../core/types";
import {
  withOptionalSuppression,
  type InternalWriteSuppressor,
} from "../core/write-suppressor";

async function ensureVaultFolderTree(
  vault: Vault,
  folderPath: string,
): Promise<void> {
  let current = "";
  for (const part of folderPath.split("/").filter(Boolean)) {
    current = current ? `${current}/${part}` : part;
    if (await vault.adapter.exists(current)) continue;
    try {
      await vault.createFolder(current);
    } catch {
      if (!(await vault.adapter.exists(current))) {
        await vault.adapter.mkdir(current);
      }
    }
  }
}

export interface SyncRuleOptions {
  /** Obsidian FileManager used to remove stale 0-byte placeholders via the user's trash preference. */
  fileManager?: Pick<FileManager, "trashFile">;
  requestFn?: RequestUrlFn;
  maxKeysPerPage?: number;
  retryDelayBaseMs?: number;
  secrets?: SecretResolver;
  isCancelled?: () => boolean;
  log?: (msg: string, ...args: unknown[]) => void;
  /** All configured rules, used to avoid pruning files owned by a more specific nested rule. */
  allRules?: FolderRule[];
  /** Live predicate checked right before handling each local file (avoids snapshot race while listing remote). */
  isProtected?: (path: string) => boolean;
  /** Optional internal write suppressor so placeholder creation never triggers upload listeners. */
  suppressor?: InternalWriteSuppressor;
  /**
   * Optional callback invoked for each non-empty local file confirmed absent from remote
   * after a complete listing (e.g. to drop its managed-cache mark so LRU eviction or
   * dehydration will never truncate it).
   */
  onLocalOnlyFile?: (path: string) => void;
  /**
   * Optional callback invoked once after a complete, uncancelled remote scan with all
   * non-empty unprotected local-only files for this rule (1:1 match with `summary.localOnlyFiles`).
   */
  onCompleteLocalOnlyFiles?: (files: TFile[]) => void;
  /**
   * Optional callback invoked once the remote listing completes cleanly with the
   * map of vault-relative paths -> remote entries (used for read-only conflict detection).
   */
  onCompleteRemoteEntries?: (entriesByPath: Map<string, RemoteEntry>) => void;
}

/**
 * Lists remote files for a FolderRule via its RemoteProvider (WebDAV or S3),
 * creates missing 0-byte placeholder files locally, and deletes stale 0-byte
 * placeholders once the remote listing completes cleanly.
 * Strictly cloud -> local one-way: never writes to remote and never deletes or
 * modifies non-empty local files (they are reported via `localOnlyFiles` and
 * `onLocalOnlyFile`).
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
    localOnlyFiles: 0,
    errors: [],
  };

  const parsedFolder = parseRuleFolder(rule.localFolder);
  if (!parsedFolder) {
    summary.errors.push("Rule has an empty or invalid local folder");
    return summary;
  }

  const provider = getProviderForRule(rule);
  const secrets = options.secrets ?? EMPTY_SECRET_RESOLVER;
  const isCancelled = options.isCancelled ?? (() => false);
  const log = options.log ?? (() => {});

  let scanComplete = false;
  let remoteEntries: RemoteEntry[] = [];

  try {
    const listResult = await provider.list(rule, {
      extensions,
      requestFn: options.requestFn ?? requestUrl,
      secrets,
      isCancelled,
      log,
      maxKeysPerPage: options.maxKeysPerPage,
      retryDelayBaseMs: options.retryDelayBaseMs,
    });

    summary.scannedDirs = listResult.scannedDirs;
    for (const err of listResult.errors) {
      summary.errors.push(redactRuleSecrets(err, rule, secrets));
    }
    scanComplete =
      !isCancelled() && listResult.complete && listResult.errors.length === 0;
    remoteEntries = listResult.entries;
  } catch (err) {
    summary.errors.push(
      `Remote list failed: ${redactRuleSecrets(errorMessage(err), rule, secrets)}`,
    );
  }

  if (isCancelled()) return summary;

  const ownedEntries: Array<{ localPath: string; entry: RemoteEntry }> = [];
  for (const entry of remoteEntries) {
    const localPath = remotePathToLocalPath(entry.relativePath, rule);
    if (!localPath) continue;
    if (!isFileOwnedByRule(localPath, rule, options.allRules)) continue;
    ownedEntries.push({ localPath, entry });
  }

  summary.remoteMatchedFiles = ownedEntries.length;

  const emptyBuf = new ArrayBuffer(0);
  const ensuredFolders = new Set<string>();

  for (const { localPath } of ownedEntries) {
    if (isCancelled()) break;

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
      await withOptionalSuppression(options.suppressor, localPath, () =>
        vault.createBinary(localPath, emptyBuf),
      );
      summary.created++;
    } catch (err) {
      summary.errors.push(`Create ${localPath} failed: ${errorMessage(err)}`);
    }
  }

  if (scanComplete && !isCancelled()) {
    const remoteByPath = new Map<string, RemoteEntry>();
    for (const { localPath, entry } of ownedEntries) {
      remoteByPath.set(localPath, entry);
    }
    options.onCompleteRemoteEntries?.(remoteByPath);

    const localOnlyFiles: TFile[] = [];
    for (const { file } of iterRuleFiles(
      vault.getFiles(),
      rule,
      extensions,
      options.allRules,
    )) {
      if (isCancelled()) break;
      if (remoteByPath.has(file.path) || options.isProtected?.(file.path)) {
        continue;
      }

      if (file.stat.size === 0) {
        if (!options.fileManager) {
          summary.errors.push(
            `Remove ${file.path} failed: FileManager is unavailable`,
          );
          continue;
        }
        try {
          await options.fileManager.trashFile(file);
          summary.removedPlaceholders++;
          log("Removed stale 0-byte placeholder:", file.path);
        } catch (err) {
          summary.errors.push(
            `Remove ${file.path} failed: ${errorMessage(err)}`,
          );
        }
      } else {
        options.onLocalOnlyFile?.(file.path);
        localOnlyFiles.push(file);
        summary.localOnlyFiles++;
        log("Kept local-only non-empty file during sync:", file.path);
      }
    }
    if (!isCancelled()) {
      options.onCompleteLocalOnlyFiles?.(localOnlyFiles);
    }
  } else if (!scanComplete) {
    log(
      `Skipping stale placeholder cleanup for "${localFolder}" because remote scan was incomplete`,
    );
  }

  return summary;
}
