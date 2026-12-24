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
      this.el.style.display = "none";
      return;
    }

    this.el.style.display = "";
    const parts: string[] = [];
    if (activeDownloadCount > 0) {
      parts.push(`↓ ${activeDownloadCount}`);
    }
    const failedTotal = stats.failed + stats.blocked;
    if (stats.persistError) {
      parts.push(`↑ ${stats.pending} (save failed)`);
      this.el.setAttribute(
        "title",
        `Attachments On-Demand: failed to save upload queue (${stats.persistError}). Click to open AOD Sync panel.`,
      );
    } else if (hasUpload && !allowUpload && stats.active === 0) {
      parts.push(`↑ ${stats.pending} (paused)`);
      this.el.setAttribute(
        "title",
        "Attachments On-Demand: uploads paused. Click to open AOD Sync panel.",
      );
    } else if (hasUpload && failedTotal > 0) {
      parts.push(`↑ ${stats.pending} (${failedTotal} failed)`);
      this.el.setAttribute(
        "title",
        "Attachments On-Demand: click to open AOD Sync panel.",
      );
    } else if (hasUpload) {
      parts.push(`↑ ${stats.pending}`);
      this.el.setAttribute(
        "title",
        stats.active > 0
          ? "Attachments On-Demand: uploading attachments. Click to open AOD Sync panel."
          : "Attachments On-Demand: uploads queued. Click to open AOD Sync panel.",
      );
    } else {
      this.el.setAttribute(
        "title",
        "Attachments On-Demand: downloading attachments. Click to open AOD Sync panel.",
      );
    }

    this.el.setText(`AOD ${parts.join(" ")}`);
  }
}
