import {
  TFile,
  TFolder,
  type FileManager,
  type TAbstractFile,
  type Vault,
} from "obsidian";

async function isVerifiedEmptyItem(
  vault: Vault,
  item: TAbstractFile,
): Promise<boolean> {
  if (item instanceof TFile) {
    if (item.stat.size !== 0) return false;
    if (typeof vault.adapter?.stat === "function") {
      const diskStat = await vault.adapter.stat(item.path);
      if (diskStat && diskStat.size !== 0) return false;
    }
    return true;
  }
  if (item instanceof TFolder) {
    if (typeof vault.adapter?.list === "function") {
      const listed = await vault.adapter.list(item.path);
      return listed.files.length === 0 && listed.folders.length === 0;
    }
    return !Array.isArray(item.children) || item.children.length === 0;
  }
  return false;
}

/**
 * Removes a vault item:
 * - Verified 0-byte placeholders and empty folders are deleted permanently so
 *   sync/cleanup never floods the user's Trash.
 * - Non-empty files are only removed when `fileManager` is provided, via
 *   `fileManager.trashFile()` to respect the user's Obsidian deletion setting;
 *   without `fileManager`, non-empty items are left untouched (`false`).
 */
export async function removeVaultItem(
  vault: Vault,
  item: TAbstractFile,
  fileManager?: Pick<FileManager, "trashFile">,
): Promise<boolean> {
  if (await isVerifiedEmptyItem(vault, item)) {
    await vault.delete(item);
    return true;
  } else if (fileManager && item instanceof TFile) {
    const trashed = await fileManager.trashFile(item);
    if (trashed === false) {
      throw new Error("File was not removed by Obsidian");
    }
    return true;
  }
  return false;
}
