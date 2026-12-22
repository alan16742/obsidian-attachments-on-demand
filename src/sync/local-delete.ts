import type { App, TFile } from "obsidian";

export type LocalDeleteMode = "system-trash" | "obsidian-trash" | "permanent";

export interface LocalDeletePolicy {
  /** Deletes a 0-byte stale placeholder (no user data). */
  deletePlaceholder(file: TFile): Promise<void>;
  /**
   * Removes a non-empty local-only file per user preference.
   * Must be undefined when non-empty local files must not be deleted (e.g. quiet startup sync).
   */
  removeLocalFile?: (file: TFile) => Promise<void>;
}

export function getLocalDeleteMode(app: App): LocalDeleteMode {
  const trashOption = (
    app.vault as unknown as { getConfig?: (key: string) => unknown }
  ).getConfig?.("trashOption");
  if (trashOption === "none") return "permanent";
  if (trashOption === "local") return "obsidian-trash";
  return "system-trash";
}

export function createObsidianLocalDeletePolicy(
  app: App,
  options: { pruneLocalFiles: boolean },
): LocalDeletePolicy {
  return {
    deletePlaceholder: (file) => app.vault.delete(file),
    removeLocalFile: options.pruneLocalFiles
      ? async (file) => {
          await app.fileManager.trashFile(file);
        }
      : undefined,
  };
}
