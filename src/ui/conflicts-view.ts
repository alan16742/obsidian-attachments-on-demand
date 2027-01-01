import { ItemView, TFile, type WorkspaceLeaf } from "obsidian";
import type { PluginActions } from "../commands";
import { baseName, formatBytes } from "../core/rules";
import type { PlaceholderHydrator } from "../download";
import { t, type TranslationKey } from "../i18n";
import type { AttachmentUploader, ConflictKind } from "../upload";

export const CONFLICTS_VIEW_TYPE = "aod-conflicts-view";

export type PanelFocusSection =
  "transfers" | "conflicts" | "local-only" | "stale-copies";

const DEFAULT_OPTIONAL_SECTION_LIMIT = 50;

interface ConflictsViewDeps {
  hydrator: Pick<PlaceholderHydrator, "getActiveDownloads">;
  uploader: Pick<
    AttachmentUploader,
    | "getConflicts"
    | "getLocalOnlyFiles"
    | "getStaleRemoteCopies"
    | "getPendingRecords"
    | "getStats"
    | "getActiveUploads"
    | "removePendingUpload"
    | "dismissLocalOnlyFiles"
    | "dismissStaleRemoteCopies"
  >;
  actions: PluginActions;
  getAllowUpload: () => boolean;
}

interface CardButtonSpec {
  text: string;
  cls?: string;
  busy?: boolean;
  disabled?: boolean;
  onClick: () => Promise<void> | void;
  asyncRowKey?: string;
}

interface CardSpec {
  name: string;
  openPath?: string;
  badge: string;
  badgeTone?: "warning" | "error" | "neutral";
  path: string;
  detail?: string;
  buttons: CardButtonSpec[];
}

interface PanelSectionSpec<T> {
  sectionKey: PanelFocusSection;
  title: string;
  items: T[];
  optional?: boolean;
  emptyText?: string;
  hintText?: string;
  headerButtons: CardButtonSpec[];
  toCard: (item: T, isBusy: boolean) => CardSpec;
  getPath: (item: T) => string;
}

const CONFLICT_LABEL_KEYS = {
  both_modified: "panel.conflict.bothModified",
  unknown_remote: "panel.conflict.unknownRemote",
  weak_remote_version: "panel.conflict.weakRemoteVersion",
} as const satisfies Record<ConflictKind, TranslationKey>;

function formatTransferProgress(
  doneBytes: number,
  totalBytes: number,
  idleLabel: string,
): { label: string; pct: number; showBar: boolean } {
  if (totalBytes <= 0 || doneBytes <= 0) {
    return { label: idleLabel, pct: 0, showBar: doneBytes > 0 };
  }
  const pct = Math.min(100, Math.round((doneBytes / totalBytes) * 100));
  return {
    label: `${pct}% (${formatBytes(doneBytes)} / ${formatBytes(totalBytes)})`,
    pct,
    showBar: true,
  };
}

export class ConflictsView extends ItemView {
  private readonly deps: ConflictsViewDeps;
  private readonly busyPaths = new Set<string>();
  private batchBusy = false;
  private readonly transferRows = new Map<
    string,
    { barEl: HTMLElement; fillEl: HTMLElement; textEl: HTMLElement }
  >();
  private readonly collapsedSections = new Set<PanelFocusSection>();
  private readonly expandedLimits = new Set<PanelFocusSection>();
  private readonly sectionEls = new Map<PanelFocusSection, HTMLElement>();
  private isOpen = false;

  constructor(leaf: WorkspaceLeaf, deps: ConflictsViewDeps) {
    super(leaf);
    this.deps = deps;
  }

  getViewType(): string {
    return CONFLICTS_VIEW_TYPE;
  }

  getDisplayText(): string {
    return t("panel.title");
  }

  getIcon(): string {
    return "cloud";
  }

  async onOpen(): Promise<void> {
    this.isOpen = true;
    this.render();
  }

  async onClose(): Promise<void> {
    this.isOpen = false;
    this.transferRows.clear();
    this.sectionEls.clear();
    this.contentEl.empty();
  }

  focusSection(section: PanelFocusSection): void {
    if (!this.isOpen) return;
    this.collapsedSections.delete(section);
    this.render();
    const el = this.sectionEls.get(section);
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest" });
    }
  }

  updateTransferProgress(): void {
    if (!this.isOpen) return;
    const downloads = this.deps.hydrator.getActiveDownloads();
    const uploads = this.deps.uploader.getActiveUploads();
    if (downloads.length + uploads.length !== this.transferRows.size) {
      this.render();
      return;
    }
    const syncRow = (
      key: string,
      done: number,
      total: number,
      idle: string,
      alwaysShowBar: boolean,
    ): boolean => {
      const refs = this.transferRows.get(key);
      if (!refs) return false;
      const { label, pct, showBar } = formatTransferProgress(done, total, idle);
      refs.barEl.toggleClass("aod-hidden", !(alwaysShowBar || showBar));
      refs.fillEl.style.width = `${pct}%`;
      refs.textEl.setText(label);
      return true;
    };
    const groups = [
      ["dl", t("panel.downloading"), true, downloads],
      ["ul", t("panel.uploading"), false, uploads],
    ] as const;
    for (const [prefix, idle, alwaysBar, items] of groups) {
      for (const item of items) {
        if (
          !syncRow(
            `${prefix}:${item.path}`,
            item.transferredBytes,
            item.totalBytes,
            idle,
            alwaysBar,
          )
        ) {
          this.render();
          return;
        }
      }
    }
  }

  render(): void {
    const { contentEl } = this;
    contentEl.empty();
    this.transferRows.clear();
    this.sectionEls.clear();
    contentEl.addClass("aod-panel");

    const { hydrator, uploader, actions } = this.deps;
    const conflicts = uploader.getConflicts();
    const localOnlyFiles = uploader.getLocalOnlyFiles();
    const staleCopies = uploader.getStaleRemoteCopies();
    const allowUpload = this.deps.getAllowUpload();
    const stats = uploader.getStats();

    const topBar = contentEl.createDiv({ cls: "aod-panel-actions" });
    this.addButton(topBar, {
      text: t("common.refresh"),
      busy: this.batchBusy,
      disabled: this.batchBusy,
      onClick: () =>
        this.runBatchAction(() => actions.refreshAllPlaceholders()),
    });
    this.addButton(topBar, {
      text: t("common.upload"),
      cls: "mod-cta",
      busy: this.batchBusy,
      disabled: this.batchBusy || !allowUpload,
      onClick: () =>
        this.runBatchAction(() => actions.uploadNonConflictingFiles()),
    });
    this.addButton(topBar, {
      text: t("common.clearQueue"),
      disabled: this.batchBusy || stats.pending === 0,
      onClick: () => this.runBatchAction(() => actions.clearPendingUploads()),
    });

    if (stats.persistError) {
      contentEl
        .createDiv({ cls: "aod-warning-box aod-danger-box" })
        .setText(t("panel.persistError", { error: stats.persistError }));
    }

    const transfersSection = this.createSection(
      contentEl,
      t("panel.transfers"),
      [],
      { sectionKey: "transfers" },
    );

    const downloads = hydrator.getActiveDownloads();
    const activeUploads = uploader.getActiveUploads();
    const activeUploadSet = new Set(activeUploads.map((u) => u.path));
    const queuedRecords = uploader
      .getPendingRecords()
      .filter((r) => !activeUploadSet.has(r.path));

    if (
      downloads.length > 0 ||
      activeUploads.length > 0 ||
      queuedRecords.length > 0
    ) {
      const list = transfersSection.createDiv({ cls: "aod-panel-list" });
      for (const [prefix, arrow, idle, alwaysBar, items] of [
        ["dl", "↓", t("panel.downloading"), true, downloads],
        ["ul", "↑", t("panel.uploading"), false, activeUploads],
      ] as const) {
        for (const item of items) {
          this.renderTransferRow(
            list,
            `${prefix}:${item.path}`,
            `${arrow} ${item.name}`,
            item.transferredBytes,
            item.totalBytes,
            idle,
            alwaysBar,
          );
        }
      }
      for (const rec of queuedRecords) {
        const isBusy = this.batchBusy || this.busyPaths.has(rec.path);
        const isFailed =
          !rec.blocked && rec.attempts > 0 && Boolean(rec.lastError);
        this.renderItemCard(list, {
          name: baseName(rec.path),
          badge: rec.blocked
            ? t("panel.badge.blocked")
            : isFailed
              ? t("panel.badge.failed")
              : allowUpload
                ? t("panel.badge.queued")
                : t("panel.badge.paused"),
          badgeTone: rec.blocked || isFailed ? "error" : "warning",
          path: rec.path,
          detail: rec.lastError ?? undefined,
          buttons: [
            {
              text: t("common.retry"),
              busy: isBusy,
              disabled: isBusy || !allowUpload,
              asyncRowKey: rec.path,
              onClick: () => actions.retryPendingUpload(rec.path),
            },
            {
              text: t("common.remove"),
              disabled: isBusy,
              onClick: () => {
                uploader.removePendingUpload(rec.path);
              },
            },
          ],
        });
      }
    }

    const summaryParts: string[] = [];
    if (downloads.length > 0) {
      summaryParts.push(
        t("panel.summary.downloading", { count: downloads.length }),
      );
    }
    summaryParts.push(
      t("panel.summary.queued", { count: stats.pending }),
      t("panel.summary.uploading", { count: stats.active }),
    );
    if (stats.failed > 0) {
      summaryParts.push(t("panel.summary.failed", { count: stats.failed }));
    }
    if (stats.blocked > 0) {
      summaryParts.push(t("panel.summary.blocked", { count: stats.blocked }));
    }
    if (!allowUpload && stats.pending > 0) {
      summaryParts.push(t("panel.summary.paused"));
    }
    transfersSection.createDiv({
      cls: "aod-panel-meta",
      text: summaryParts.join(" · "),
    });

    const allLocalOnlyPaths = localOnlyFiles.map((e) => e.path);
    const allOldPaths = staleCopies.map((e) => e.oldPath);
    this.renderSection(contentEl, {
      sectionKey: "conflicts",
      title: t("panel.conflictsTitle", { count: conflicts.length }),
      items: conflicts,
      emptyText: t("panel.conflictsEmpty"),
      headerButtons: [
        {
          text: t("common.downloadAll"),
          cls: "mod-warning",
          busy: this.batchBusy,
          disabled: this.batchBusy,
          onClick: () =>
            this.runBatchAction(() => actions.resolveAllConflictsByDownload()),
        },
        {
          text: t("common.uploadAll"),
          cls: "mod-warning",
          busy: this.batchBusy,
          disabled: this.batchBusy || !allowUpload,
          onClick: () =>
            this.runBatchAction(() => actions.resolveAllConflictsByUpload()),
        },
      ],
      getPath: (item) => item.path,
      toCard: (item, isBusy) => {
        const labelKey = CONFLICT_LABEL_KEYS[item.kind];
        return {
          name: baseName(item.path),
          openPath: item.path,
          badge: labelKey ? t(labelKey) : item.kind,
          path: item.path,
          detail: item.reason,
          buttons: [
            {
              text: t("common.download"),
              cls: "mod-warning",
              busy: isBusy,
              disabled: isBusy,
              asyncRowKey: item.path,
              onClick: () => actions.resolveConflictByDownload(item.path),
            },
            {
              text: t("common.upload"),
              cls: "mod-warning",
              busy: isBusy,
              disabled: isBusy || !allowUpload,
              asyncRowKey: item.path,
              onClick: () => actions.resolveConflictByUpload(item.path),
            },
          ],
        };
      },
    });

    this.renderSection(contentEl, {
      sectionKey: "local-only",
      title: t("panel.localOnlyTitle", { count: localOnlyFiles.length }),
      items: localOnlyFiles,
      optional: true,
      hintText: !allowUpload ? t("panel.localOnlyHint") : undefined,
      headerButtons: [
        {
          text: t("common.uploadAll"),
          cls: "mod-cta",
          busy: this.batchBusy,
          disabled: this.batchBusy || !allowUpload,
          onClick: () =>
            this.runBatchAction(() =>
              actions.uploadLocalOnlyFiles(allLocalOnlyPaths),
            ),
        },
        {
          text: t("common.dismissAll"),
          disabled: this.batchBusy,
          onClick: () => {
            uploader.dismissLocalOnlyFiles(allLocalOnlyPaths);
          },
        },
      ],
      getPath: (entry) => entry.path,
      toCard: (entry, isBusy) => ({
        name: baseName(entry.path),
        openPath: entry.path,
        badge: t("panel.badge.localOnly"),
        badgeTone: "neutral",
        path: entry.path,
        detail: formatBytes(entry.size),
        buttons: [
          {
            text: t("common.upload"),
            busy: isBusy,
            disabled: isBusy || !allowUpload,
            asyncRowKey: entry.path,
            onClick: () => actions.uploadLocalOnlyFile(entry.path),
          },
          {
            text: t("common.dismiss"),
            disabled: isBusy,
            onClick: () => {
              uploader.dismissLocalOnlyFiles([entry.path]);
            },
          },
        ],
      }),
    });

    this.renderSection(contentEl, {
      sectionKey: "stale-copies",
      title: t("panel.staleCopiesTitle", { count: staleCopies.length }),
      items: staleCopies,
      optional: true,
      headerButtons: [
        {
          text: t("common.deleteAll"),
          cls: "mod-warning",
          busy: this.batchBusy,
          disabled: this.batchBusy || !allowUpload,
          onClick: () =>
            this.runBatchAction(() =>
              actions.deleteStaleRemoteCopies(allOldPaths),
            ),
        },
        {
          text: t("common.keepAll"),
          disabled: this.batchBusy,
          onClick: () => {
            uploader.dismissStaleRemoteCopies(allOldPaths);
          },
        },
      ],
      getPath: (entry) => entry.oldPath,
      toCard: (entry, isBusy) => ({
        name: baseName(entry.oldPath),
        badge: t("panel.badge.moved"),
        path: entry.oldPath,
        detail: `→ ${entry.newPath}`,
        buttons: [
          {
            text: t("common.deleteRemote"),
            cls: "mod-warning",
            busy: isBusy,
            disabled: isBusy || !allowUpload,
            asyncRowKey: entry.oldPath,
            onClick: () => actions.deleteStaleRemoteCopies([entry.oldPath]),
          },
          {
            text: t("common.keep"),
            disabled: isBusy,
            onClick: () => {
              uploader.dismissStaleRemoteCopies([entry.oldPath]);
            },
          },
        ],
      }),
    });
  }

  private addButton(parent: HTMLElement, spec: CardButtonSpec): void {
    const btn = parent.createEl("button", {
      text: spec.busy ? t("common.working") : spec.text,
      cls: spec.cls,
    });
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
    options: { sectionKey: PanelFocusSection; collapsible?: boolean },
  ): HTMLElement {
    const section = parent.createDiv({ cls: "aod-panel-section" });
    this.sectionEls.set(options.sectionKey, section);
    const header = section.createDiv({ cls: "aod-panel-section-header" });
    if (options.collapsible) {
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

  private renderSection<T>(
    parent: HTMLElement,
    spec: PanelSectionSpec<T>,
  ): void {
    if (spec.optional && spec.items.length === 0) {
      this.collapsedSections.delete(spec.sectionKey);
      this.expandedLimits.delete(spec.sectionKey);
      return;
    }

    const section = this.createSection(
      parent,
      spec.title,
      spec.items.length > 0 ? spec.headerButtons : [],
      { sectionKey: spec.sectionKey, collapsible: Boolean(spec.optional) },
    );
    if (spec.optional && this.collapsedSections.has(spec.sectionKey)) return;

    if (spec.items.length === 0) {
      if (spec.emptyText) {
        section.createDiv({ cls: "aod-panel-empty", text: spec.emptyText });
      }
      return;
    }

    if (spec.hintText) {
      section.createDiv({
        cls: "aod-panel-meta aod-panel-section-hint",
        text: spec.hintText,
      });
    }

    const showAll = !spec.optional || this.expandedLimits.has(spec.sectionKey);
    const visibleItems = showAll
      ? spec.items
      : spec.items.slice(0, DEFAULT_OPTIONAL_SECTION_LIMIT);
    const list = section.createDiv({ cls: "aod-panel-list" });
    for (const item of visibleItems) {
      const path = spec.getPath(item);
      const isBusy = this.batchBusy || this.busyPaths.has(path);
      this.renderItemCard(list, spec.toCard(item, isBusy));
    }

    if (spec.items.length > visibleItems.length) {
      const moreRow = section.createDiv({ cls: "aod-panel-show-more" });
      this.addButton(moreRow, {
        text: t("panel.showAll", { count: spec.items.length }),
        onClick: () => {
          this.expandedLimits.add(spec.sectionKey);
          this.render();
        },
      });
    }
  }

  private renderTransferRow(
    parent: HTMLElement,
    key: string,
    title: string,
    doneBytes: number,
    totalBytes: number,
    idleLabel: string,
    alwaysShowBar: boolean,
  ): void {
    const row = parent.createDiv({ cls: "aod-transfer-item" });
    const header = row.createDiv({ cls: "aod-transfer-header" });
    header.createSpan({ cls: "aod-transfer-name", text: title });
    const { label, pct, showBar } = formatTransferProgress(
      doneBytes,
      totalBytes,
      idleLabel,
    );
    const textEl = header.createSpan({ cls: "aod-transfer-meta", text: label });

    const barEl = row.createDiv({ cls: "aod-progress-bar" });
    barEl.toggleClass("aod-hidden", !(alwaysShowBar || showBar));
    const fillEl = barEl.createDiv({ cls: "aod-progress-fill" });
    fillEl.style.width = `${pct}%`;

    this.transferRows.set(key, { barEl, fillEl, textEl });
  }

  private renderItemCard(parent: HTMLElement, spec: CardSpec): void {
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
      if (this.isOpen) this.render();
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
      if (this.isOpen) this.render();
    }
  }
}
