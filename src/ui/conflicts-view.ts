import { ItemView, TFile, type WorkspaceLeaf } from "obsidian";
import { formatBytes } from "../core/rules";
import type { ActiveDownloadInfo } from "../download";
import type { ConflictKind, ConflictRecord, UploadStats } from "../upload";

export const CONFLICTS_VIEW_TYPE = "aod-conflicts-view";

export interface ConflictsViewCallbacks {
  getConflicts: () => ConflictRecord[];
  getUploadStats: () => UploadStats;
  getActiveDownloads: () => ActiveDownloadInfo[];
  getActiveUploadPaths: () => string[];
  getAllowUpload: () => boolean;
  onDownloadAll: () => Promise<void>;
  onUploadAll: () => Promise<void>;
  onResolveDownload: (path: string) => Promise<void>;
  onResolveUpload: (path: string) => Promise<void>;
}

const CONFLICT_LABELS: Record<ConflictKind, string> = {
  both_modified: "Both modified",
  unknown_remote: "Remote exists (no baseline)",
  weak_remote_version: "Weak remote version",
};

function formatDownloadProgress(info: ActiveDownloadInfo): {
  label: string;
  pct: number;
} {
  if (info.totalBytes <= 0) {
    return { label: "Downloading...", pct: 0 };
  }
  const pct = Math.min(
    100,
    Math.round((info.downloadedBytes / info.totalBytes) * 100),
  );
  return {
    label: `${pct}% (${formatBytes(info.downloadedBytes)} / ${formatBytes(info.totalBytes)})`,
    pct,
  };
}

export class ConflictsView extends ItemView {
  private readonly callbacks: ConflictsViewCallbacks;
  private busyPaths = new Set<string>();
  private batchBusy = false;
  private downloadRows = new Map<
    string,
    { fillEl: HTMLElement; textEl: HTMLElement }
  >();

  constructor(leaf: WorkspaceLeaf, callbacks: ConflictsViewCallbacks) {
    super(leaf);
    this.callbacks = callbacks;
  }

  getViewType(): string {
    return CONFLICTS_VIEW_TYPE;
  }

  getDisplayText(): string {
    return "AOD Sync";
  }

  getIcon(): string {
    return "cloud";
  }

  async onOpen(): Promise<void> {
    this.render();
  }

  async onClose(): Promise<void> {
    this.downloadRows.clear();
    this.contentEl.empty();
  }

  /**
   * Updates active download progress bars in place (no full DOM teardown).
   * Falls back to a full render if the set of rows changed.
   */
  updateDownloadProgress(): void {
    const downloads = this.callbacks.getActiveDownloads();
    if (downloads.length !== this.downloadRows.size) {
      this.render();
      return;
    }
    for (const info of downloads) {
      const refs = this.downloadRows.get(info.path);
      if (!refs) {
        this.render();
        return;
      }
      const { label, pct } = formatDownloadProgress(info);
      refs.fillEl.style.width = `${pct}%`;
      refs.textEl.setText(label);
    }
  }

  render(): void {
    const { contentEl } = this;
    contentEl.empty();
    this.downloadRows.clear();
    contentEl.addClass("aod-panel");

    const conflicts = this.callbacks.getConflicts();
    const allowUpload = this.callbacks.getAllowUpload();
    const stats = this.callbacks.getUploadStats();

    const actions = contentEl.createDiv({ cls: "aod-panel-actions" });
    const downloadAllBtn = actions.createEl("button", {
      text: this.batchBusy ? "Working..." : "Download all",
      cls: "mod-warning",
    });
    downloadAllBtn.disabled = this.batchBusy || conflicts.length === 0;
    downloadAllBtn.addEventListener("click", () => {
      void this.runBatchAction(() => this.callbacks.onDownloadAll());
    });

    const uploadAllBtn = actions.createEl("button", {
      text: this.batchBusy ? "Working..." : "Upload all",
      cls: "mod-warning",
    });
    uploadAllBtn.disabled =
      this.batchBusy || conflicts.length === 0 || !allowUpload;
    uploadAllBtn.addEventListener("click", () => {
      void this.runBatchAction(() => this.callbacks.onUploadAll());
    });

    if (stats.persistError) {
      contentEl
        .createDiv({ cls: "aod-warning-box aod-danger-box" })
        .setText(`Upload queue save failed: ${stats.persistError}`);
    }

    const transfersSection = contentEl.createDiv({ cls: "aod-panel-section" });
    transfersSection.createEl("h4", { text: "Transfers" });

    const downloads = this.callbacks.getActiveDownloads();
    const activeUploads = this.callbacks.getActiveUploadPaths();

    if (downloads.length > 0 || activeUploads.length > 0) {
      const list = transfersSection.createDiv({ cls: "aod-panel-list" });
      for (const info of downloads) {
        this.renderDownloadRow(list, info);
      }
      for (const path of activeUploads) {
        this.renderUploadRow(list, path);
      }
    }

    const summaryParts: string[] = [];
    if (downloads.length > 0) {
      summaryParts.push(`${downloads.length} downloading`);
    }
    summaryParts.push(`${stats.pending} queued`, `${stats.active} uploading`);
    if (stats.failed > 0) summaryParts.push(`${stats.failed} failed`);
    if (stats.blocked > 0) summaryParts.push(`${stats.blocked} blocked`);
    if (!allowUpload && stats.pending > 0) summaryParts.push("paused");

    transfersSection.createDiv({
      cls: "aod-panel-meta",
      text: summaryParts.join(" · "),
    });

    const conflictSection = contentEl.createDiv({ cls: "aod-panel-section" });
    conflictSection.createEl("h4", {
      text: `Conflicts (${conflicts.length})`,
    });

    if (conflicts.length === 0) {
      conflictSection.createDiv({
        cls: "aod-panel-empty",
        text: "No conflicts detected.",
      });
    } else {
      const list = conflictSection.createDiv({ cls: "aod-panel-list" });
      for (const item of conflicts) {
        this.renderConflictRow(list, item);
      }
    }
  }

  private renderDownloadRow(
    parent: HTMLElement,
    info: ActiveDownloadInfo,
  ): void {
    const row = parent.createDiv({ cls: "aod-transfer-item" });
    const header = row.createDiv({ cls: "aod-transfer-header" });
    header.createSpan({ cls: "aod-transfer-name", text: `↓ ${info.name}` });
    const { label, pct } = formatDownloadProgress(info);
    const textEl = header.createSpan({ cls: "aod-transfer-meta", text: label });

    const bar = row.createDiv({ cls: "aod-progress-bar" });
    const fillEl = bar.createDiv({ cls: "aod-progress-fill" });
    fillEl.style.width = `${pct}%`;

    this.downloadRows.set(info.path, { fillEl, textEl });
  }

  private renderUploadRow(parent: HTMLElement, path: string): void {
    const name = path.split("/").pop() ?? path;
    const row = parent.createDiv({ cls: "aod-transfer-item" });
    const header = row.createDiv({ cls: "aod-transfer-header" });
    header.createSpan({ cls: "aod-transfer-name", text: `↑ ${name}` });
    header.createSpan({ cls: "aod-transfer-meta", text: "Uploading..." });
  }

  private renderConflictRow(
    parent: HTMLElement,
    conflict: ConflictRecord,
  ): void {
    const row = parent.createDiv({ cls: "aod-conflict-item" });
    const name = conflict.path.split("/").pop() ?? conflict.path;
    const isBusy = this.batchBusy || this.busyPaths.has(conflict.path);

    const header = row.createDiv({ cls: "aod-conflict-header" });
    const link = header.createEl("a", {
      text: name,
      cls: "aod-conflict-name",
    });
    link.addEventListener("click", (ev) => {
      ev.preventDefault();
      const abs = this.app.vault.getAbstractFileByPath(conflict.path);
      if (abs instanceof TFile) {
        void this.app.workspace.getLeaf(false).openFile(abs);
      }
    });

    header.createSpan({
      cls: "aod-conflict-badge",
      text: CONFLICT_LABELS[conflict.kind] ?? conflict.kind,
    });

    row.createDiv({
      cls: "aod-conflict-path",
      text: conflict.path,
    });

    if (conflict.reason) {
      row.createDiv({
        cls: "aod-conflict-reason",
        text: conflict.reason,
      });
    }

    const btns = row.createDiv({ cls: "aod-conflict-actions" });
    const downloadBtn = btns.createEl("button", {
      text: isBusy ? "Working..." : "Download",
      cls: "mod-warning",
    });
    downloadBtn.disabled = isBusy;
    downloadBtn.addEventListener("click", () => {
      void this.runRowAction(conflict.path, () =>
        this.callbacks.onResolveDownload(conflict.path),
      );
    });

    const uploadBtn = btns.createEl("button", {
      text: isBusy ? "Working..." : "Upload",
      cls: "mod-warning",
    });
    uploadBtn.disabled = isBusy || !this.callbacks.getAllowUpload();
    uploadBtn.addEventListener("click", () => {
      void this.runRowAction(conflict.path, () =>
        this.callbacks.onResolveUpload(conflict.path),
      );
    });
  }

  private async runRowAction(
    path: string,
    action: () => Promise<void>,
  ): Promise<void> {
    if (this.batchBusy || this.busyPaths.has(path)) return;
    this.busyPaths.add(path);
    this.render();
    try {
      await action();
    } finally {
      this.busyPaths.delete(path);
      this.render();
    }
  }

  private async runBatchAction(action: () => Promise<void>): Promise<void> {
    if (this.batchBusy) return;
    this.batchBusy = true;
    this.render();
    try {
      await action();
    } finally {
      this.batchBusy = false;
      this.render();
    }
  }
}
