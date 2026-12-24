import { TFile, TFolder, type App, type TAbstractFile, type Vault } from "obsidian";
import {
  isExtensionAllowed,
  iterRuleFiles,
  normalizeFolder,
  resolveRemoteTarget,
  RULE_TMP_DIR_NAME,
} from "../core/rules";
import type { SecretResolver } from "../core/secrets";
import type {
  AttachmentsOnDemandSettings,
  FolderRule,
} from "../core/types";
import {
  getProviderForRule,
  type RequestUrlFn,
} from "../providers";

export const MAX_REMOTE_DELETE_FILES = 100;

export interface RemoteDeleteTarget {
  file: TFile;
  rule: FolderRule;
  relativePath: string;
}

export interface RemoteDeleteFolderTarget {
  folder: TFolder;
  rule: FolderRule;
  relativePath: string;
}

export interface RemoteDeleteSelection {
  targets: RemoteDeleteTarget[];
  /** Non-null only when the user right-clicked a single valid rule subfolder (enables WebDAV 2-RTT fast path). */
  singleSubfolder: RemoteDeleteFolderTarget | null;
  /** All valid rule subfolders expanded into `targets` (eligible for empty-folder cleanup after deletion). */
  expandedFolders: RemoteDeleteFolderTarget[];
}

export interface RemoteDeleteExecutionOptions {
  app: App;
  settings: AttachmentsOnDemandSettings;
  secrets: SecretResolver;
  isCancelled: () => boolean;
  log: (msg: string, ...args: unknown[]) => void;
  requestFn?: RequestUrlFn;
  retryDelayBaseMs?: number;
}

export interface RemoteDeleteExecutionSummary {
  deleted: number;
  remoteFailed: Array<{ path: string; error: string }>;
  localFailed: Array<{ path: string; error: string }>;
}

function isInsideTempDir(path: string): boolean {
  const normalized = normalizeFolder(path);
  return (
    normalized === RULE_TMP_DIR_NAME ||
    normalized.startsWith(`${RULE_TMP_DIR_NAME}/`) ||
    normalized.endsWith(`/${RULE_TMP_DIR_NAME}`) ||
    normalized.includes(`/${RULE_TMP_DIR_NAME}/`)
  );
}

/**
 * Matches a TFolder only if it is a strict subfolder inside an enabled FolderRule
 * (never a rule root itself) and does not contain any nested rule (enabled or disabled).
 */
export function findStrictSubfolderRule(
  folderPath: string,
  rules: FolderRule[],
): { rule: FolderRule; relativePath: string } | null {
  const normalized = normalizeFolder(folderPath);
  if (!normalized || isInsideTempDir(normalized)) return null;

  let bestRule: FolderRule | null = null;
  let bestPrefixLen = -1;
  for (const rule of rules) {
    if (!rule.enabled) continue;
    const ruleFolder = normalizeFolder(rule.localFolder);
    if (!ruleFolder) continue;
    if (
      normalized.startsWith(`${ruleFolder}/`) &&
      ruleFolder.length > bestPrefixLen
    ) {
      bestRule = rule;
      bestPrefixLen = ruleFolder.length;
    }
  }
  if (!bestRule) return null;

  const folderPrefix = `${normalized}/`;
  for (const other of rules) {
    const otherFolder = normalizeFolder(other.localFolder);
    if (!otherFolder) continue;
    if (otherFolder === normalized || otherFolder.startsWith(folderPrefix)) {
      return null;
    }
  }

  const relativePath = normalized.slice(bestPrefixLen + 1);
  return relativePath ? { rule: bestRule, relativePath } : null;
}

/**
 * Resolves right-clicked file(s) and/or strict rule subfolder(s) into a deduplicated
 * list of remote-backed attachment targets. Returns null if uploads are disabled or
 * no eligible rule-owned attachments are selected.
 */
export function resolveRemoteDeleteSelection(
  items: TAbstractFile[],
  vault: Vault,
  settings: AttachmentsOnDemandSettings,
): RemoteDeleteSelection | null {
  if (!settings.allowUpload || items.length === 0) return null;

  const byPath = new Map<string, RemoteDeleteTarget>();
  const expandedFolders: RemoteDeleteFolderTarget[] = [];
  let allVaultFiles: TFile[] | null = null;

  for (const item of items) {
    if (item instanceof TFile) {
      if (
        isInsideTempDir(item.path) ||
        !isExtensionAllowed(item.path, settings.extensions)
      ) {
        continue;
      }
      const resolved = resolveRemoteTarget(item.path, settings.rules);
      if (!resolved) continue;
      if (!byPath.has(item.path)) {
        byPath.set(item.path, {
          file: item,
          rule: resolved.rule,
          relativePath: resolved.relativePath,
        });
      }
    } else if (item instanceof TFolder) {
      const match = findStrictSubfolderRule(item.path, settings.rules);
      if (!match) continue;
      const folderNorm = normalizeFolder(item.path);
      const folderPrefix = `${folderNorm}/`;
      const rulePrefix = `${normalizeFolder(match.rule.localFolder)}/`;
      if (!allVaultFiles) allVaultFiles = vault.getFiles();

      let addedFromFolder = 0;
      for (const { file } of iterRuleFiles(
        allVaultFiles,
        match.rule,
        settings.extensions,
        settings.rules,
      )) {
        if (isInsideTempDir(file.path) || !file.path.startsWith(folderPrefix)) {
          continue;
        }
        addedFromFolder++;
        if (!byPath.has(file.path)) {
          byPath.set(file.path, {
            file,
            rule: match.rule,
            relativePath: file.path.slice(rulePrefix.length),
          });
        }
      }
      if (addedFromFolder > 0) {
        expandedFolders.push({
          folder: item,
          rule: match.rule,
          relativePath: match.relativePath,
        });
      }
    }
  }

  const targets = Array.from(byPath.values());
  if (targets.length === 0) return null;

  const singleSubfolder =
    items.length === 1 && expandedFolders.length === 1
      ? expandedFolders[0]
      : null;

  return { targets, singleSubfolder, expandedFolders };
}

/**
 * Counts how many distinct notes currently link to any path in `targetPaths`.
 */
export function countReferencingNotes(
  app: App,
  targetPaths: ReadonlySet<string>,
): number {
  const resolvedLinks = app.metadataCache?.resolvedLinks;
  if (!resolvedLinks || targetPaths.size === 0) return 0;

  let count = 0;
  for (const links of Object.values(resolvedLinks)) {
    if (!links) continue;
    for (const linkedPath of Object.keys(links)) {
      if (targetPaths.has(linkedPath)) {
        count++;
        break;
      }
    }
  }
  return count;
}

async function removeEmptyFolderTree(
  vault: Vault,
  folder: TFolder,
): Promise<void> {
  const children = Array.isArray(folder.children) ? [...folder.children] : [];
  for (const child of children) {
    if (child instanceof TFolder) {
      await removeEmptyFolderTree(vault, child);
    }
  }

  try {
    if (typeof vault.adapter?.list === "function") {
      const listed = await vault.adapter.list(folder.path);
      if (listed.files.length > 0 || listed.folders.length > 0) {
        return;
      }
    } else if (Array.isArray(folder.children) && folder.children.length > 0) {
      return;
    }
    await vault.delete(folder);
  } catch {
    // Best-effort empty folder cleanup; never fail deletion if folder cannot be removed.
  }
}

/**
 * Deletes remote objects first (using S3 batch DeleteObjects or WebDAV verified
 * collection DELETE when applicable), then deletes only the confirmed-deleted
 * local files (0-byte via `vault.delete`, non-empty via `fileManager.trashFile`).
 */
export async function executeRemoteDelete(
  selection: RemoteDeleteSelection,
  options: RemoteDeleteExecutionOptions,
): Promise<RemoteDeleteExecutionSummary> {
  const { app, settings, secrets, isCancelled, log, requestFn, retryDelayBaseMs } =
    options;

  const byRule = new Map<
    string,
    { rule: FolderRule; targets: RemoteDeleteTarget[] }
  >();
  for (const target of selection.targets) {
    let group = byRule.get(target.rule.id);
    if (!group) {
      group = { rule: target.rule, targets: [] };
      byRule.set(target.rule.id, group);
    }
    group.targets.push(target);
  }

  let deleted = 0;
  const remoteFailed: Array<{ path: string; error: string }> = [];
  const localFailed: Array<{ path: string; error: string }> = [];

  for (const { rule, targets } of byRule.values()) {
    if (isCancelled()) break;

    const provider = getProviderForRule(rule);
    const byRel = new Map<string, RemoteDeleteTarget>();
    for (const t of targets) byRel.set(t.relativePath, t);

    const folderRelativePath =
      selection.singleSubfolder && selection.singleSubfolder.rule.id === rule.id
        ? selection.singleSubfolder.relativePath
        : undefined;

    const batchRes = await provider.deleteObjects(
      rule,
      Array.from(byRel.keys()),
      {
        requestFn,
        secrets,
        isCancelled,
        log,
        retryDelayBaseMs,
        folderRelativePath,
        concurrency: settings.maxConcurrentFiles,
      },
    );

    for (const fail of batchRes.failed) {
      const target = byRel.get(fail.relativePath);
      remoteFailed.push({
        path: target?.file.path ?? fail.relativePath,
        error: fail.error,
      });
    }

    for (const rel of batchRes.deleted) {
      if (isCancelled()) break;
      const target = byRel.get(rel);
      if (!target) continue;

      const live = app.vault.getAbstractFileByPath(target.file.path);
      if (!(live instanceof TFile)) {
        // Already removed locally while remote delete ran.
        deleted++;
        continue;
      }

      try {
        if (live.stat.size === 0) {
          await app.vault.delete(live);
        } else {
          await app.fileManager.trashFile(live);
        }
        deleted++;
      } catch (err) {
        localFailed.push({
          path: live.path,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  if (
    !isCancelled() &&
    remoteFailed.length === 0 &&
    localFailed.length === 0 &&
    selection.expandedFolders.length > 0
  ) {
    for (const expanded of selection.expandedFolders) {
      await removeEmptyFolderTree(app.vault, expanded.folder);
    }
  }

  return { deleted, remoteFailed, localFailed };
}
