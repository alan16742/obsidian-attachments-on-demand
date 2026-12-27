import { App, Modal } from "obsidian";
import { t } from "../i18n";

export interface ConfirmDialogConfig {
  title: string;
  message: string;
  notice?: { text: string; danger?: boolean };
  confirmText: string;
  confirmClass?: string;
}

class ConfirmDialogModal extends Modal {
  private readonly cfg: ConfirmDialogConfig;
  private readonly onResolve: (confirmed: boolean) => void;
  private settled = false;

  constructor(
    app: App,
    cfg: ConfirmDialogConfig,
    onResolve: (confirmed: boolean) => void,
  ) {
    super(app);
    this.cfg = cfg;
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

    this.titleEl.setText(this.cfg.title);
    contentEl.createEl("p", { text: this.cfg.message });

    if (this.cfg.notice) {
      contentEl
        .createDiv({
          cls: this.cfg.notice.danger
            ? "aod-warning-box aod-danger-box"
            : "aod-warning-box",
        })
        .setText(this.cfg.notice.text);
    }

    const actions = contentEl.createDiv({ cls: "aod-confirm-actions" });
    actions
      .createEl("button", { text: t("common.cancel") })
      .addEventListener("click", () => {
        this.settle(false);
        this.close();
      });

    actions
      .createEl("button", {
        text: this.cfg.confirmText,
        cls: this.cfg.confirmClass,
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

export function confirmDialog(
  app: App,
  cfg: ConfirmDialogConfig,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    new ConfirmDialogModal(app, cfg, resolve).open();
  });
}
