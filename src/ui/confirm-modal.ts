import { App, Modal } from "obsidian";

interface ConfirmDialogConfig<T> {
  title: string;
  message: string;
  notice?: { text: string; danger?: boolean };
  confirmText: string;
  confirmClass?: string;
  cancelValue: T;
  getConfirmValue: () => T;
  renderExtra?: (contentEl: HTMLElement, confirmBtn: HTMLButtonElement) => void;
}

class ConfirmDialogModal<T> extends Modal {
  private readonly cfg: ConfirmDialogConfig<T>;
  private readonly onResolve: (value: T) => void;
  private settled = false;

  constructor(
    app: App,
    cfg: ConfirmDialogConfig<T>,
    onResolve: (value: T) => void,
  ) {
    super(app);
    this.cfg = cfg;
    this.onResolve = onResolve;
  }

  private settle(value: T): void {
    if (this.settled) return;
    this.settled = true;
    this.onResolve(value);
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

    const extraContainer = this.cfg.renderExtra ? contentEl.createDiv() : null;
    const actions = contentEl.createDiv({ cls: "aod-confirm-actions" });
    actions
      .createEl("button", { text: "Cancel" })
      .addEventListener("click", () => {
        this.settle(this.cfg.cancelValue);
        this.close();
      });

    const confirmBtn = actions.createEl("button", {
      text: this.cfg.confirmText,
      cls: this.cfg.confirmClass,
    });
    confirmBtn.addEventListener("click", () => {
      this.settle(this.cfg.getConfirmValue());
      this.close();
    });

    if (this.cfg.renderExtra && extraContainer) {
      this.cfg.renderExtra(extraContainer, confirmBtn);
    }
  }

  onClose(): void {
    this.contentEl.empty();
    this.settle(this.cfg.cancelValue);
  }
}

function openConfirmDialog<T>(
  app: App,
  cfg: ConfirmDialogConfig<T>,
): Promise<T> {
  return new Promise<T>((resolve) => {
    new ConfirmDialogModal(app, cfg, resolve).open();
  });
}

export function promptConfirmClearUploads(
  app: App,
  pendingCount: number,
): Promise<boolean> {
  return openConfirmDialog<boolean>(app, {
    title: "Clear pending upload queue",
    message: `Clear ${pendingCount} pending upload ${pendingCount === 1 ? "record" : "records"}? Local files will NOT be deleted, but they will no longer be tracked as pending uploads or protected from dehydration.`,
    confirmText: "Clear queue",
    confirmClass: "mod-warning",
    cancelValue: false,
    getConfirmValue: () => true,
  });
}

export interface ConfirmDehydrateOptions {
  label: string;
  managedFiles: number;
  managedBytesText: string;
  unmanagedFiles: number;
  unmanagedBytesText: string;
}

export interface ConfirmDehydrateResult {
  confirmed: boolean;
  includeUnmanaged: boolean;
}

export function promptConfirmDehydrate(
  app: App,
  opts: ConfirmDehydrateOptions,
): Promise<ConfirmDehydrateResult> {
  let includeUnmanaged = false;
  return openConfirmDialog<ConfirmDehydrateResult>(app, {
    title: `Dehydrate ${opts.label}`,
    message:
      opts.managedFiles > 0
        ? `${opts.managedFiles} managed cached ${opts.managedFiles === 1 ? "file" : "files"} (${opts.managedBytesText}) will be truncated in-place to 0-byte placeholders and can be re-downloaded on demand.`
        : "No managed cached files were found in this target.",
    confirmText: "Dehydrate",
    cancelValue: { confirmed: false, includeUnmanaged: false },
    getConfirmValue: () => ({ confirmed: true, includeUnmanaged }),
    renderExtra: (container, confirmBtn) => {
      const syncConfirmButton = (): void => {
        const hasWork =
          opts.managedFiles > 0 ||
          (includeUnmanaged && opts.unmanagedFiles > 0);
        confirmBtn.disabled = !hasWork;
        confirmBtn.toggleClass("mod-warning", includeUnmanaged);
        confirmBtn.toggleClass("mod-cta", !includeUnmanaged);
      };

      if (opts.unmanagedFiles > 0) {
        const noun = opts.unmanagedFiles === 1 ? "file" : "files";
        container
          .createDiv({ cls: "aod-warning-box aod-danger-box" })
          .setText(
            `Warning: ${opts.unmanagedFiles} unmanaged ${noun} (${opts.unmanagedBytesText}) are not tracked as synced cache (e.g. added locally, added while uploads were disabled, or modified locally). Dehydrating truncates files in-place to 0 bytes without moving them to Trash — any un-uploaded files will be permanently lost.`,
          );

        const labelEl = container.createEl("label", {
          cls: "aod-confirm-checkbox",
        });
        const checkbox = labelEl.createEl("input", { type: "checkbox" });
        checkbox.checked = false;
        labelEl.createSpan({
          text: `Also dehydrate ${opts.unmanagedFiles} unmanaged ${noun} (permanent, cannot be recovered from Trash)`,
        });
        checkbox.addEventListener("change", () => {
          includeUnmanaged = checkbox.checked;
          syncConfirmButton();
        });
      }

      syncConfirmButton();
    },
  });
}
