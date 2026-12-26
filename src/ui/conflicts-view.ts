import { ItemView, TFile, type WorkspaceLeaf } from "obsidian";
import type { PluginActions } from "../commands";
import { formatBytes } from "../core/rules";
import type { ActiveDownloadInfo, PlaceholderHydrator } from "../download";
import type { AttachmentUploader, ConflictKind } from "../upload";

export const CONFLICTS_VIEW_TYPE = "aod-conflicts-view";

export type PanelFocusSection =
  | "transfers"
  | "conflicts"
  | "local-only"
  | "stale-copies";

const DEFAULT_OPTIONAL_SECTION_LIMIT = 50;

export interface ConflictsViewDeps {
  hydrator: Pick<PlaceholderHydrator, "getActiveDownloads">;
  uploader: Pick<
    AttachmentUploader,
    | "getConflicts"
    | "getLocalOnlyFiles"
    | "getStaleRemoteCopies"
    | "getPendingRecords"
    | "getStats"
    | "getActiveUploadPaths"
  >;
  actions: PluginActions;
  getAllowUpload: () => boolean;
}

interface CardButtonSpec {
  text: string;
  cls?: string;
  disabled?: boolean;
  onClick: () => Promise<void> | void;
  asyncRowKey?: string;
}

const CONFLICT_LABELS: Record<ConflictKind, string> = {
  both_modified: "Both modified",
  unknown_remote: "Remote exists (no baseline)",
  weak_remote_version: "Weak remote version",
};

function baseName(path: string): string {
  return path.split("/").pop() ?? path;
}

function formatDownloadProgress(info: ActiveDownloadInfo): {
  label: string;
  pct: number;
} {
  if (info.totalBytes <= 0) return { label: "Downloading...", pct: 0 };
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
  private readonly deps: ConflictsViewDeps;
  private readonly busyPaths = new Set<string>();
  private batchBusy = false;
  private readonly downloadRows = new Map<
    string,
    { fillEl: HTMLElement; textEl: HTMLElement }
  >();
  private readonly collapsedSections = new Set<PanelFocusSection>();
  private readonly expandedLimits = new Set<PanelFocusSection>();
  private readonly sectionEls = new Map<PanelFocusSection, HTMLElement>();

  constructor(leaf: WorkspaceLeaf, deps: ConflictsViewDeps) {
    super(leaf);
    this.deps = deps;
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
    this.sectionEls.clear();
    this.contentEl.empty();
  }

  focusSection(section: PanelFocusSection): void {
    this.collapsedSections.delete(section);
    this.render();
    const el = this.sectionEls.get(section);
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest" });
    }
  }

  updateDownloadProgress(): void {
    const downloads = this.deps.hydrator.getActiveDownloads();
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
    this.sectionEls.clear();
    contentEl.addClass("aod-panel");

    const { hydrator, uploader, actions } = this.deps;
    const conflicts = uploader.getConflicts();
    const localOnlyFiles = uploader.getLocalOnlyFiles();
    const staleCopies = uploader.getStaleRemoteCopies();
    const allowUpload = this.deps.getAllowUpload();
    const stats = uploader.getStats();

    if (localOnlyFiles.length === 0) {
      this.collapsedSections.delete("local-only");
      this.expandedLimits.delete("local-only");
    }
    if (staleCopies.length === 0) {
      this.collapsedSections.delete("stale-copies");
      this.expandedLimits.delete("stale-copies");
    }

    const topBar = contentEl.createDiv({ cls: "aod-panel-actions" });
    this.addButton(topBar, {
      text: this.batchBusy ? "Working..." : "Refresh",
      disabled: this.batchBusy,
      onClick: () => this.runBatchAction(() => actions.refreshAllPlaceholders()),
    });
    this.addButton(topBar, {
      text: this.batchBusy ? "Working..." : "Upload",
      cls: "mod-cta",
      disabled: this.batchBusy || !allowUpload,
      onClick: () =>
        this.runBatchAction(() => actions.uploadNonConflictingFiles()),
    });
    this.addButton(topBar, {
      text: "Clear queue",
      disabled: this.batchBusy || stats.pending === 0,
      onClick: () => this.runBatchAction(() => actions.clearPendingUploads()),
    });

    if (stats.persistError) {
      contentEl
        .createDiv({ cls: "aod-warning-box aod-danger-box" })
        .setText(`Upload queue save failed: ${stats.persistError}`);
    }

    const transfersSection = contentEl.createDiv({ cls: "aod-panel-section" });
    this.sectionEls.set("transfers", transfersSection);
    transfersSection.createEl("h4", { text: "Transfers" });

    const downloads = hydrator.getActiveDownloads();
    const activeUploads = uploader.getActiveUploadPaths();
    const activeUploadSet = new Set(activeUploads);
    const queuedRecords = uploader
      .getPendingRecords()
      .filter((r) => !activeUploadSet.has(r.path));

    if (
      downloads.length > 0 ||
      activeUploads.length > 0 ||
      queuedRecords.length > 0
    ) {
      const list = transfersSection.createDiv({ cls: "aod-panel-list" });
      for (const info of downloads) this.renderDownloadRow(list, info);
      for (const path of activeUploads) {
        const row = list.createDiv({ cls: "aod-transfer-item" });
        const header = row.createDiv({ cls: "aod-transfer-header" });
        header.createSpan({
          cls: "aod-transfer-name",
          text: `↑ ${baseName(path)}`,
        });
        header.createSpan({ cls: "aod-transfer-meta", text: "Uploading..." });
      }
      for (const rec of queuedRecords) {
        const isBusy = this.batchBusy || this.busyPaths.has(rec.path);
        const isFailed =
          !rec.blocked && rec.attempts > 0 && Boolean(rec.lastError);
        this.renderItemCard(list, {
          name: baseName(rec.path),
          badge: rec.blocked
            ? "Blocked"
            : isFailed
              ? "Failed"
              : allowUpload
                ? "Queued"
                : "Paused",
          badgeTone: rec.blocked || isFailed ? "error" : "warning",
          path: rec.path,
          detail: rec.lastError ?? undefined,
          buttons: [
            {
              text: isBusy ? "Working..." : "Retry",
              disabled: isBusy || !allowUpload,
              asyncRowKey: rec.path,
              onClick: () => actions.retryPendingUpload(rec.path),
            },
            {
              text: "Remove",
              disabled: isBusy,
              onClick: () => actions.removePendingUpload(rec.path),
            },
          ],
        });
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

    const conflictSection = this.createSection(
      contentEl,
      `Conflicts (${conflicts.length})`,
      conflicts.length > 0
        ? [
            {
              text: this.batchBusy ? "Working..." : "Download all",
              cls: "mod-warning",
              disabled: this.batchBusy,
              onClick: () =>
                this.runBatchAction(() => actions.resolveAllConflictsByDownload()),
            },
            {
              text: this.batchBusy ? "Working..." : "Upload all",
              cls: "mod-warning",
              disabled: this.batchBusy || !allowUpload,
              onClick: () =>
                this.runBatchAction(() => actions.resolveAllConflictsByUpload()),
            },
          ]
        : [],
      { sectionKey: "conflicts" },
    );

    if (conflicts.length === 0) {
      conflictSection.createDiv({
        cls: "aod-panel-empty",
        text: "No conflicts detected.",
      });
    } else {
      const list = conflictSection.createDiv({ cls: "aod-panel-list" });
      for (const item of conflicts) {
        const isBusy = this.batchBusy || this.busyPaths.has(item.path);
        this.renderItemCard(list, {
          name: baseName(item.path),
          openPath: item.path,
          badge: CONFLICT_LABELS[item.kind] ?? item.kind,
          path: item.path,
          detail: item.reason,
          buttons: [
            {
              text: isBusy ? "Working..." : "Download",
              cls: "mod-warning",
              disabled: isBusy,
              asyncRowKey: item.path,
              onClick: () => actions.resolveConflictByDownload(item.path),
            },
            {
              text: isBusy ? "Working..." : "Upload",
              cls: "mod-warning",
              disabled: isBusy || !allowUpload,
              asyncRowKey: item.path,
              onClick: () => actions.resolveConflictByUpload(item.path),
            },
          ],
        });
      }
    }

    if (localOnlyFiles.length > 0) {
      const allLocalOnlyPaths = localOnlyFiles.map((e) => e.path);
      this.renderOptionalSection(contentEl, {
        sectionKey: "local-only",
        title: `Local-only files (${localOnlyFiles.length})`,
        items: localOnlyFiles,
        hintText: !allowUpload
          ? 'Uploads are disabled. Enable "Allow uploads" in settings to upload.'
          : undefined,
        headerButtons: [
          {
            text: this.batchBusy ? "Working..." : "Upload all",
            cls: "mod-cta",
            disabled: this.batchBusy || !allowUpload,
            onClick: () =>
              this.runBatchAction(() =>
                actions.uploadLocalOnlyFiles(allLocalOnlyPaths),
              ),
          },
          {
            text: "Dismiss all",
            disabled: this.batchBusy,
            onClick: () => actions.dismissLocalOnlyFiles(allLocalOnlyPaths),
          },
        ],
        renderItem: (list, entry) => {
          const isBusy = this.batchBusy || this.busyPaths.has(entry.path);
          this.renderItemCard(list, {
            name: baseName(entry.path),
            openPath: entry.path,
            badge: "Local only",
            badgeTone: "neutral",
            path: entry.path,
            detail: formatBytes(entry.size),
            buttons: [
              {
                text: isBusy ? "Working..." : "Upload",
                disabled: isBusy || !allowUpload,
                asyncRowKey: entry.path,
                onClick: () => actions.uploadLocalOnlyFile(entry.path),
              },
              {
                text: "Dismiss",
                disabled: isBusy,
                onClick: () => actions.dismissLocalOnlyFiles([entry.path]),
              },
            ],
          });
        },
      });
    }

    if (staleCopies.length > 0) {
      const allOldPaths = staleCopies.map((e) => e.oldPath);
      this.renderOptionalSection(contentEl, {
        sectionKey: "stale-copies",
        title: `Old remote copies (${staleCopies.length})`,
        items: staleCopies,
        headerButtons: [
          {
            text: this.batchBusy ? "Working..." : "Delete all",
            cls: "mod-warning",
            disabled: this.batchBusy || !allowUpload,
            onClick: () =>
              this.runBatchAction(() =>
                actions.deleteStaleRemoteCopies(allOldPaths),
              ),
          },
          {
            text: "Keep all",
            disabled: this.batchBusy,
            onClick: () => actions.dismissStaleRemoteCopies(allOldPaths),
          },
        ],
        renderItem: (list, entry) => {
          const isBusy = this.batchBusy || this.busyPaths.has(entry.oldPath);
          this.renderItemCard(list, {
            name: baseName(entry.oldPath),
            badge: "Moved",
            path: entry.oldPath,
            detail: `→ ${entry.newPath}`,
            buttons: [
              {
                text: isBusy ? "Working..." : "Delete remote",
                cls: "mod-warning",
                disabled: isBusy || !allowUpload,
                asyncRowKey: entry.oldPath,
                onClick: () => actions.deleteStaleRemoteCopies([entry.oldPath]),
              },
              {
                text: "Keep",
                disabled: isBusy,
                onClick: () => actions.dismissStaleRemoteCopies([entry.oldPath]),
              },
            ],
          });
        },
      });
    }
  }

  private addButton(parent: HTMLElement, spec: CardButtonSpec): void {
    const btn = parent.createEl("button", { text: spec.text, cls: spec.cls });
    btn.disabled = Boolean(spec.disabled);
    btn.addEventListener("click", () => {
      if (spec.asyncRowKey) {
        void this.runRowAction(spec.asyncRowKey, () =>
          Promise.resolve(spec.onClick()),
        );
      } else {
        void spec.onClick();
      }
    });
  }

  private createSection(
    parent: HTMLElement,
    title: string,
    headerButtons: CardButtonSpec[],
    options: { sectionKey?: PanelFocusSection; collapsible?: boolean } = {},
  ): HTMLElement {
    const section = parent.createDiv({ cls: "aod-panel-section" });
    if (options.sectionKey) {
      this.sectionEls.set(options.sectionKey, section);
    }
    const header = section.createDiv({ cls: "aod-panel-section-header" });
    if (options.collapsible && options.sectionKey) {
      const key = options.sectionKey;
      const collapsed = this.collapsedSections.has(key);
      const toggle = header.createEl("button", {
        cls: "aod-section-toggle",
        text: `${collapsed ? "▸" : "▾"} ${title}`,
      });
      toggle.setAttr("type", "button");
      toggle.setAttr("aria-expanded", String(!collapsed));
      toggle.addEventListener("click", () => {
        if (this.collapsedSections.has(key)) {
          this.collapsedSections.delete(key);
        } else {
          this.collapsedSections.add(key);
        }
        this.render();
      });
    } else {
      header.createEl("h4", { text: title });
    }
    if (headerButtons.length > 0) {
      const actions = header.createDiv({ cls: "aod-panel-inline-actions" });
      for (const btn of headerButtons) this.addButton(actions, btn);
    }
    return section;
  }

  private renderOptionalSection<T>(
    parent: HTMLElement,
    spec: {
      sectionKey: PanelFocusSection;
      title: string;
      items: T[];
      hintText?: string;
      headerButtons: CardButtonSpec[];
      renderItem: (list: HTMLElement, item: T) => void;
    },
  ): void {
    const section = this.createSection(
      parent,
      spec.title,
      spec.headerButtons,
      { sectionKey: spec.sectionKey, collapsible: true },
    );
    if (this.collapsedSections.has(spec.sectionKey)) return;

    if (spec.hintText) {
      section.createDiv({
        cls: "aod-panel-meta aod-panel-section-hint",
        text: spec.hintText,
      });
    }

    const showAll = this.expandedLimits.has(spec.sectionKey);
    const visibleItems = showAll
      ? spec.items
      : spec.items.slice(0, DEFAULT_OPTIONAL_SECTION_LIMIT);
    const list = section.createDiv({ cls: "aod-panel-list" });
    for (const item of visibleItems) {
      spec.renderItem(list, item);
    }

    if (spec.items.length > visibleItems.length) {
      const moreRow = section.createDiv({ cls: "aod-panel-show-more" });
      this.addButton(moreRow, {
        text: `Show all (${spec.items.length})`,
        onClick: () => {
          this.expandedLimits.add(spec.sectionKey);
          this.render();
        },
      });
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

    const fillEl = row
      .createDiv({ cls: "aod-progress-bar" })
      .createDiv({ cls: "aod-progress-fill" });
    fillEl.style.width = `${pct}%`;

    this.downloadRows.set(info.path, { fillEl, textEl });
  }

  private renderItemCard(
    parent: HTMLElement,
    spec: {
      name: string;
      openPath?: string;
      badge: string;
      badgeTone?: "warning" | "error" | "neutral";
      path: string;
      detail?: string;
      buttons: CardButtonSpec[];
    },
  ): void {
    const row = parent.createDiv({ cls: "aod-conflict-item" });
    const header = row.createDiv({ cls: "aod-conflict-header" });

    if (spec.openPath) {
      const openPath = spec.openPath;
      const link = header.createEl("a", {
        text: spec.name,
        cls: "aod-conflict-name",
      });
      link.addEventListener("click", (ev) => {
        ev.preventDefault();
        const abs = this.app.vault.getAbstractFileByPath(openPath);
        if (abs instanceof TFile) {
          void this.app.workspace.getLeaf(false).openFile(abs);
        }
      });
    } else {
      header.createSpan({ cls: "aod-transfer-name", text: spec.name });
    }

    const badgeCls =
      spec.badgeTone === "error"
        ? "aod-conflict-badge aod-badge-error"
        : spec.badgeTone === "neutral"
          ? "aod-conflict-badge aod-badge-neutral"
          : "aod-conflict-badge";
    header.createSpan({
      cls: badgeCls,
      text: spec.badge,
    });

    row.createDiv({ cls: "aod-conflict-path", text: spec.path });
    if (spec.detail) {
      row.createDiv({ cls: "aod-conflict-reason", text: spec.detail });
    }

    const btns = row.createDiv({ cls: "aod-conflict-actions" });
    for (const btn of spec.buttons) this.addButton(btns, btn);
  }

  private async runRowAction(
    path: string,
    action: () => Promise<unknown>,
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

  private async runBatchAction(action: () => Promise<unknown>): Promise<void> {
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
