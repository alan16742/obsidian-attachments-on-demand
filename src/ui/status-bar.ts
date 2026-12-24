import type { UploadStats } from "../upload";

export class UploadStatusBar {
  private readonly el: HTMLElement;

  constructor(el: HTMLElement, onClick: () => void) {
    this.el = el;
    this.el.addClass("aod-status-bar");
    this.el.addEventListener("click", onClick);
  }

  render(stats: UploadStats, allowUpload: boolean): void {
    if (stats.pending === 0 && stats.active === 0 && !stats.persistError) {
      this.el.setText("");
      this.el.style.display = "none";
      return;
    }

    this.el.style.display = "";
    const failedTotal = stats.failed + stats.blocked;
    if (stats.persistError) {
      this.el.setText(`AOD ↑ ${stats.pending} (save failed)`);
      this.el.setAttribute(
        "title",
        `Attachments On-Demand: failed to save upload queue (${stats.persistError}). Click to retry.`,
      );
    } else if (!allowUpload && stats.active === 0) {
      this.el.setText(`AOD ↑ ${stats.pending} (paused)`);
      this.el.setAttribute(
        "title",
        "Attachments On-Demand: uploads paused (enable Allow uploads or clear pending queue)",
      );
    } else if (failedTotal > 0) {
      this.el.setText(`AOD ↑ ${stats.pending} (${failedTotal} failed)`);
      this.el.setAttribute(
        "title",
        "Attachments On-Demand: click to retry pending uploads",
      );
    } else if (stats.active > 0) {
      this.el.setText(`AOD ↑ ${stats.pending}`);
      this.el.setAttribute(
        "title",
        "Attachments On-Demand: uploading attachments",
      );
    } else {
      this.el.setText(`AOD ↑ ${stats.pending}`);
      this.el.setAttribute(
        "title",
        "Attachments On-Demand: uploads queued (click to start now)",
      );
    }
  }
}
