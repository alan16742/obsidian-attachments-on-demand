import { TFile, TFolder, type TAbstractFile, type Vault } from "obsidian";
import {
  errorMessage,
  findMatchingRule,
  isExtensionAllowed,
  isFileOwnedByRule,
  iterRuleFiles,
  normalizeFolder,
  remotePathToLocalPath,
} from "../core/rules";
import type {
  AttachmentsOnDemandSettings,
  FolderRule,
  RemoteProviderId,
  ResolvedRemoteTarget,
} from "../core/types";
import { openListProvider } from "./openlist";
import { redactRuleSecrets } from "./descriptors";
import { s3Provider } from "./s3";
import type { ListContext, RemoteEntry, RemoteProvider } from "./types";
import { webDavProvider } from "./webdav";

export {
  buildRuleAuthHeaders,
  getHeaderIgnoreCase,
  parseContentRange,
  requestWithRetry,
  toPutObjectResult,
  TransferCancelledError,
} from "./shared/http";
export {
  collectRuleSecretValues,
  getProviderDescriptor,
  hasMissingRuleSecrets,
  isRuleSecretMissing,
  isSupportedProviderId,
  PROVIDER_DESCRIPTORS,
  redactRuleSecrets,
  resolveRequiredRuleSecret,
  resolveRuleSecret,
} from "./descriptors";
export type {
  DeleteObjectsOptions,
  ObjectTransferContext,
  RemoteDeleteBatchResult,
  RemoteObjectStat,
  RemoteProvider,
  RequestUrlFn,
} from "./types";

const PROVIDER_REGISTRY: Record<
  RemoteProviderId,
  RemoteProvider<FolderRule>
> = {
  webdav: webDavProvider,
  s3: s3Provider,
  openlist: openListProvider,
};

export function getProviderForRule<R extends FolderRule>(
  rule: R,
): RemoteProvider<R> {
  return PROVIDER_REGISTRY[rule.provider];
}

export function buildRemoteUrlForRule(
  rule: FolderRule,
  relativePath: string,
): string {
  return getProviderForRule(rule).buildObjectUrl(rule, relativePath);
}

/**
 * Matches a vault-relative file path against enabled FolderRules in top-to-bottom
 * order and derives its deterministic remote URL.
 */
export function resolveRemoteTarget(
  filePath: string,
  rules: FolderRule[],
): ResolvedRemoteTarget | null {
  const matched = findMatchingRule(filePath, rules);
  if (!matched) return null;

  const remoteUrl = buildRemoteUrlForRule(matched.rule, matched.relativePath);
  if (!remoteUrl) return null;

  return {
    rule: matched.rule,
    relativePath: matched.relativePath,
    remoteUrl,
  };
}

export interface OwnedRemoteListResult {
  entriesByPath: Map<string, RemoteEntry>;
  scannedDirs: number;
  complete: boolean;
  errors: string[];
}

/**
 * Lists remote entries for `rule`, redacts any credential values from errors,
 * and maps entries back to vault-relative paths owned by `rule` under `allRules`
 * top-to-bottom priority.
 */
export async function listOwnedRuleEntries(
  rule: FolderRule,
  allRules: FolderRule[] | undefined,
  ctx: ListContext,
): Promise<OwnedRemoteListResult> {
  const entriesByPath = new Map<string, RemoteEntry>();
  const errors: string[] = [];
  let scannedDirs = 0;
  let complete = false;

  try {
    const listResult = await getProviderForRule(rule).list(rule, ctx);
    scannedDirs = listResult.scannedDirs;
    for (const err of listResult.errors) {
      errors.push(redactRuleSecrets(err, rule, ctx.secrets));
    }
    complete =
      !ctx.isCancelled() &&
      listResult.complete &&
      listResult.errors.length === 0;
    if (!ctx.isCancelled()) {
      for (const entry of listResult.entries) {
        const localPath = remotePathToLocalPath(entry.relativePath, rule);
        if (localPath && isFileOwnedByRule(localPath, rule, allRules)) {
          entriesByPath.set(localPath, entry);
        }
      }
    }
  } catch (err) {
    errors.push(
      `Remote list failed: ${redactRuleSecrets(errorMessage(err), rule, ctx.secrets)}`,
    );
  }

  return { entriesByPath, scannedDirs, complete, errors };
}

export interface SelectedRuleFileTarget {
  file: TFile;
  rule: FolderRule;
  relativePath: string;
}

export interface SelectedRuleFolderTarget {
  folder: TFolder;
  rule: FolderRule;
  relativePath: string;
}

/**
 * Expands selected files and folders from the Obsidian file tree into deduplicated
 * rule-owned attachment targets using `matchFolder` for folder eligibility.
 */
export function collectRuleTargetsFromSelection(
  items: TAbstractFile[],
  vault: Vault,
  settings: Pick<AttachmentsOnDemandSettings, "rules" | "extensions">,
  matchFolder: (
    folderPath: string,
  ) => { rule: FolderRule; relativePath: string } | null,
): {
  targets: SelectedRuleFileTarget[];
  expandedFolders: SelectedRuleFolderTarget[];
} {
  const byPath = new Map<string, SelectedRuleFileTarget>();
  const expandedFolders: SelectedRuleFolderTarget[] = [];
  let allVaultFiles: TFile[] | null = null;

  for (const item of items) {
    if (item instanceof TFile) {
      if (!isExtensionAllowed(item.path, settings.extensions)) continue;
      const resolved = resolveRemoteTarget(item.path, settings.rules);
      if (resolved && !byPath.has(item.path)) {
        byPath.set(item.path, {
          file: item,
          rule: resolved.rule,
          relativePath: resolved.relativePath,
        });
      }
    } else if (item instanceof TFolder) {
      const match = matchFolder(item.path);
      if (!match) continue;
      const folderPrefix = `${normalizeFolder(item.path)}/`;
      allVaultFiles ??= vault.getFiles();

      let addedFromFolder = 0;
      for (const { file, relativePath } of iterRuleFiles(
        allVaultFiles,
        match.rule,
        settings.extensions,
        settings.rules,
      )) {
        if (!file.path.startsWith(folderPrefix)) continue;
        addedFromFolder++;
        if (!byPath.has(file.path)) {
          byPath.set(file.path, { file, rule: match.rule, relativePath });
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

  return { targets: Array.from(byPath.values()), expandedFolders };
}
