import { TFile, TFolder, type App, type TAbstractFile, type Vault } from "obsidian";
import {
  buildRemoteUrlForRule,
  findMatchingRuleForFolder,
  isExtensionAllowed,
  isInsideTempDir,
  iterRuleFiles,
  normalizeFolder,
  resolveRemoteTarget,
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
import type { StaleRemoteCopyRecord } from "./types";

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

/**
 * Matches a TFolder only if it is a strict subfolder inside an enabled FolderRule
 * (never a rule root itself) and does not contain any nested rule (enabled or disabled).
 */
export function findStrictSubfolderRule(
  folderPath: string,
  rules: FolderRule[],
): { rule: FolderRule; relativePath: string } | null {
  const normalized = normalizeFolder(folderPath);
  const bestRule = findMatchingRuleForFolder(normalized, rules);
  if (!bestRule) return null;

  const ruleFolder = normalizeFolder(bestRule.localFolder);
  if (normalized === ruleFolder) return null;

  const folderPrefix = `${normalized}/`;
  for (const other of rules) {
    const otherFolder = normalizeFolder(other.localFolder);
    if (
      otherFolder &&
      (otherFolder === normalized || otherFolder.startsWith(folderPrefix))
    ) {
      return null;
    }
  }

  const relativePath = normalized.slice(ruleFolder.length + 1);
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
      if (resolved && !byPath.has(item.path)) {
        byPath.set(item.path, {
          file: item,
          rule: resolved.rule,
          relativePath: resolved.relativePath,
        });
      }
    } else if (item instanceof TFolder) {
      const match = findStrictSubfolderRule(item.path, settings.rules);
      if (!match) continue;
      const folderPrefix = `${normalizeFolder(item.path)}/`;
      const rulePrefix = `${normalizeFolder(match.rule.localFolder)}/`;
      allVaultFiles ??= vault.getFiles();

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

  return {
    targets,
    singleSubfolder:
      items.length === 1 && expandedFolders.length === 1
        ? expandedFolders[0]
        : null,
    expandedFolders,
  };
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
    if (links && Object.keys(links).some((p) => targetPaths.has(p))) {
      count++;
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
      if (listed.files.length > 0 || listed.folders.length > 0) return;
    } else if (Array.isArray(folder.children) && folder.children.length > 0) {
      return;
    }
    await vault.delete(folder);
  } catch {
    // Best-effort empty folder cleanup; never fail deletion if folder cannot be removed.
  }
}

async function deleteGroupedByRule<T extends { relativePath: string }>(
  items: Array<{ rule: FolderRule; path: string; item: T }>,
  options: RemoteDeleteExecutionOptions,
  folderForRule?: (rule: FolderRule) => string | undefined,
): Promise<{
  deleted: T[];
  remoteFailed: Array<{ path: string; error: string }>;
}> {
  const { settings, secrets, isCancelled, log, requestFn, retryDelayBaseMs } =
    options;
  const byRule = new Map<
    string,
    { rule: FolderRule; entries: Array<{ path: string; item: T }> }
  >();
  for (const entry of items) {
    let group = byRule.get(entry.rule.id);
    if (!group) {
      group = { rule: entry.rule, entries: [] };
      byRule.set(entry.rule.id, group);
    }
    group.entries.push({ path: entry.path, item: entry.item });
  }

  const deleted: T[] = [];
  const remoteFailed: Array<{ path: string; error: string }> = [];

  for (const { rule, entries } of byRule.values()) {
    if (isCancelled()) break;
    const byRel = new Map<string, { path: string; item: T }>();
    for (const e of entries) byRel.set(e.item.relativePath, e);

    const batchRes = await getProviderForRule(rule).deleteObjects(
      rule,
      Array.from(byRel.keys()),
      {
        requestFn,
        secrets,
        isCancelled,
        log,
        retryDelayBaseMs,
        folderRelativePath: folderForRule?.(rule),
        concurrency: settings.maxConcurrentFiles,
      },
    );

    for (const fail of batchRes.failed) {
      remoteFailed.push({
        path: byRel.get(fail.relativePath)?.path ?? fail.relativePath,
        error: fail.error,
      });
    }
    for (const rel of batchRes.deleted) {
      const hit = byRel.get(rel);
      if (hit) deleted.push(hit.item);
    }
  }

  return { deleted, remoteFailed };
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
  const { app, isCancelled } = options;
  const { deleted: remoteDeleted, remoteFailed } = await deleteGroupedByRule(
    selection.targets.map((t) => ({
      rule: t.rule,
      path: t.file.path,
      item: t,
    })),
    options,
    (rule) =>
      selection.singleSubfolder?.rule.id === rule.id
        ? selection.singleSubfolder.relativePath
        : undefined,
  );

  let deleted = 0;
  const localFailed: Array<{ path: string; error: string }> = [];

  for (const target of remoteDeleted) {
    if (isCancelled()) break;
    const live = app.vault.getAbstractFileByPath(target.file.path);
    if (!(live instanceof TFile)) {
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

  if (!isCancelled() && remoteFailed.length === 0 && localFailed.length === 0) {
    for (const expanded of selection.expandedFolders) {
      await removeEmptyFolderTree(app.vault, expanded.folder);
    }
  }

  return { deleted, remoteFailed, localFailed };
}

/**
 * Deletes old remote objects left behind after local file moves.
 * Verifies each entry's rule is still enabled and still resolves to the exact
 * same remote URL before issuing DELETE. Only removes a local 0-byte placeholder
 * at `oldPath` if one happens to exist after remote deletion succeeds; never
 * touches a non-empty local file.
 */
export async function executeDeleteStaleRemoteCopies(
  entries: StaleRemoteCopyRecord[],
  options: RemoteDeleteExecutionOptions,
): Promise<{
  deletedPaths: string[];
  remoteFailed: Array<{ path: string; error: string }>;
}> {
  const { app, settings, isCancelled, log } = options;
  const valid: Array<{
    rule: FolderRule;
    path: string;
    item: StaleRemoteCopyRecord;
  }> = [];
  const remoteFailed: Array<{ path: string; error: string }> = [];

  for (const entry of entries) {
    const resolved = resolveRemoteTarget(entry.oldPath, settings.rules);
    if (
      !resolved ||
      resolved.rule.id !== entry.ruleId ||
      resolved.relativePath !== entry.relativePath ||
      buildRemoteUrlForRule(resolved.rule, resolved.relativePath) !==
        entry.remoteUrl
    ) {
      remoteFailed.push({
        path: entry.oldPath,
        error: "Matching rule was changed, disabled, or removed.",
      });
      continue;
    }
    valid.push({ rule: resolved.rule, path: entry.oldPath, item: entry });
  }

  const batch = await deleteGroupedByRule(valid, options);
  remoteFailed.push(...batch.remoteFailed);

  const deletedPaths: string[] = [];
  for (const entry of batch.deleted) {
    if (isCancelled()) break;
    deletedPaths.push(entry.oldPath);
    const live = app.vault.getAbstractFileByPath(entry.oldPath);
    if (live instanceof TFile && live.stat.size === 0) {
      try {
        await app.vault.delete(live);
      } catch (err) {
        log(
          "Failed to remove 0-byte placeholder after deleting stale remote copy:",
          entry.oldPath,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  }

  return { deletedPaths, remoteFailed };
}
