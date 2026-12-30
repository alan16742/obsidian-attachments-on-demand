import { t } from "../i18n";
import type { UploadStats } from "../upload";

export class UploadStatusBar {
  private readonly el: HTMLElement;

  constructor(el: HTMLElement, onClick: () => void) {
    this.el = el;
    this.el.addClass("aod-status-bar");
    this.el.addEventListener("click", onClick);
  }

  render(
    stats: UploadStats,
    allowUpload: boolean,
    activeDownloadCount = 0,
  ): void {
    const hasUpload = stats.pending > 0 || stats.active > 0;
    if (!hasUpload && activeDownloadCount === 0 && !stats.persistError) {
      this.el.setText("");
      this.el.addClass("aod-hidden");
      return;
    }

    this.el.removeClass("aod-hidden");
    const parts: string[] = [];
    if (activeDownloadCount > 0) {
      parts.push(`↓ ${activeDownloadCount}`);
    }
    const failedTotal = stats.failed + stats.blocked;
    if (stats.persistError) {
      parts.push(t("statusBar.saveFailed", { pending: stats.pending }));
      this.el.setAttribute(
        "title",
        t("statusBar.saveFailedTitle", { error: stats.persistError }),
      );
    } else if (hasUpload && !allowUpload && stats.active === 0) {
      parts.push(t("statusBar.paused", { pending: stats.pending }));
      this.el.setAttribute("title", t("statusBar.pausedTitle"));
    } else if (hasUpload && failedTotal > 0) {
      parts.push(
        t("statusBar.failed", { pending: stats.pending, failed: failedTotal }),
      );
      this.el.setAttribute("title", t("statusBar.defaultTitle"));
    } else if (hasUpload) {
      parts.push(`↑ ${stats.pending}`);
      this.el.setAttribute(
        "title",
        stats.active > 0
          ? t("statusBar.uploadingTitle")
          : t("statusBar.queuedTitle"),
      );
    } else {
      this.el.setAttribute("title", t("statusBar.downloadingTitle"));
    }

    this.el.setText(`AOD ${parts.join(" ")}`);
  }
}
