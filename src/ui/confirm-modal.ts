import { App, Modal } from "obsidian";
import type { LocalDeleteMode } from "../sync/local-delete";

class ConfirmManualUpdateModal extends Modal {
  private readonly deleteMode: LocalDeleteMode;
  private readonly onResolve: (confirmed: boolean) => void;
  private settled = false;

  constructor(
    app: App,
    deleteMode: LocalDeleteMode,
    onResolve: (confirmed: boolean) => void,
  ) {
    super(app);
    this.deleteMode = deleteMode;
    this.onResolve = onResolve;
  }

  private settle(confirmed: boolean): void {
    if (this.settled) return;
    this.settled = true;
    this.onResolve(confirmed);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();

    this.titleEl.setText("Update placeholders");
    contentEl.createEl("p", {
      text:
        "This will sync 0-byte placeholders from remote and remove local files " +
        "in the rule folder(s) that no longer exist on the remote server.",
    });

    const modeBox = contentEl.createDiv({
      cls:
        this.deleteMode === "permanent"
          ? "aod-warning-box aod-danger-box"
          : "aod-warning-box",
    });
    modeBox.setText(
      this.deleteMode === "permanent"
        ? 'Warning: Your Obsidian deletion setting is "Permanently delete". Local-only non-empty files will be permanently deleted and cannot be recovered.'
        : this.deleteMode === "system-trash"
          ? 'Local-only non-empty files will be moved to your system trash (per Obsidian\'s deletion setting).'
          : 'Local-only non-empty files will be moved to the vault .trash folder (per Obsidian\'s deletion setting).',
    );

    const actions = contentEl.createDiv({ cls: "aod-confirm-actions" });
    actions
      .createEl("button", { text: "Cancel" })
      .addEventListener("click", () => {
        this.settle(false);
        this.close();
      });
    actions
      .createEl("button", {
        text: "Continue",
        cls: this.deleteMode === "permanent" ? "mod-warning" : "mod-cta",
      })
      .addEventListener("click", () => {
        this.settle(true);
        this.close();
      });
  }

  onClose(): void {
    this.contentEl.empty();
    this.settle(false);
  }
}

export function promptConfirmManualUpdate(
  app: App,
  deleteMode: LocalDeleteMode,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    new ConfirmManualUpdateModal(app, deleteMode, resolve).open();
  });
}

class ConfirmClearUploadsModal extends Modal {
  private readonly pendingCount: number;
  private readonly onResolve: (confirmed: boolean) => void;
  private settled = false;

  constructor(
    app: App,
    pendingCount: number,
    onResolve: (confirmed: boolean) => void,
  ) {
    super(app);
    this.pendingCount = pendingCount;
    this.onResolve = onResolve;
  }

  private settle(confirmed: boolean): void {
    if (this.settled) return;
    this.settled = true;
    this.onResolve(confirmed);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();

    this.titleEl.setText("Clear pending upload queue");
    contentEl.createEl("p", {
      text: `Clear ${this.pendingCount} pending upload ${this.pendingCount === 1 ? "record" : "records"}? Local files will NOT be deleted, but they will no longer be protected from placeholder cleanup or dehydration.`,
    });

    const actions = contentEl.createDiv({ cls: "aod-confirm-actions" });
    actions
      .createEl("button", { text: "Cancel" })
      .addEventListener("click", () => {
        this.settle(false);
        this.close();
      });
    actions
      .createEl("button", {
        text: "Clear queue",
        cls: "mod-warning",
      })
      .addEventListener("click", () => {
        this.settle(true);
        this.close();
      });
  }

  onClose(): void {
    this.contentEl.empty();
    this.settle(false);
  }
}

export function promptConfirmClearUploads(
  app: App,
  pendingCount: number,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    new ConfirmClearUploadsModal(app, pendingCount, resolve).open();
  });
}
