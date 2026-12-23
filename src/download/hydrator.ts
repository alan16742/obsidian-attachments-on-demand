import { Notice, TFile, type App, type TAbstractFile } from "obsidian";
import {
  cleanupTempDir,
  downloadAndHydrateFile,
  getRuleTempDir,
  HydrationCancelledError,
  type DownloadProgress,
} from "./downloader";
import { isExtensionAllowed, resolveRemoteTarget } from "../rules";
import type { RequestUrlFn } from "../providers";
import {
  createObsidianSecretResolver,
  type SecretResolver,
} from "../secrets";
import { isPdfFile, SentinelRegistry } from "./sentinel";
import {
  createMemoryTable,
  isLruManagedMatch,
  LruAccessStore,
  type LruManagedEntry,
  type ManagedFileFingerprint,
} from "../storage";
import type {
  AttachmentsOnDemandSettings,
  DehydrateSummary,
  HydrateOutcome,
} from "../types";
import type { InternalWriteSuppressor } from "../write-suppressor";
import { enforceLocalCacheLimit } from "./cache";

const RECENT_HYDRATION_GRACE_MS = 10_000;

export interface PlaceholderHydratorOptions {
  lruStore?: LruAccessStore;
  suppressor?: InternalWriteSuppressor;
  isExternalProtected?: (path: string) => boolean;
  isExcludedFromCacheUsage?: (path: string) => boolean;
}

interface FailureRecord {
  at: number;
  reason: string;
}

export class PlaceholderHydrator {
  private readonly app: App;
  private settings: AttachmentsOnDemandSettings;
  private readonly requestFn?: RequestUrlFn;
  private readonly secrets: SecretResolver;

  private readonly sentinels = new SentinelRegistry();
  private readonly pending = new Map<string, Promise<HydrateOutcome>>();
  private readonly failed = new Map<string, FailureRecord>();
  private readonly lruStore: LruAccessStore;
  private readonly suppressor?: InternalWriteSuppressor;
  private readonly isExternalProtected?: (path: string) => boolean;
  private readonly isExcludedFromCacheUsage?: (path: string) => boolean;
  private readonly recentlyHydratedAt = new Map<string, number>();
  private readonly activeTempPaths = new Set<string>();
  private evictionQueue: Promise<void> = Promise.resolve();

  private hydratedCount = 0;
  private activeDownloads = 0;
  private readonly waitQueue: Array<() => void> = [];
  private destroyed = false;
  private observer: MutationObserver | null = null;
  private observerStopTimer: ReturnType<typeof setTimeout> | null = null;
  private lastNoticeAt = 0;

  constructor(
    app: App,
    settings: AttachmentsOnDemandSettings,
    requestFn?: RequestUrlFn,
    secrets?: SecretResolver,
    options: PlaceholderHydratorOptions = {},
  ) {
    this.app = app;
    this.settings = settings;
    this.requestFn = requestFn;
    this.secrets = secrets ?? createObsidianSecretResolver(app);
    this.lruStore =
      options.lruStore ??
      new LruAccessStore(createMemoryTable<LruManagedEntry>());
    this.suppressor = options.suppressor;
    this.isExternalProtected = options.isExternalProtected;
    this.isExcludedFromCacheUsage = options.isExcludedFromCacheUsage;
  }

  updateSettings(settings: AttachmentsOnDemandSettings): void {
    this.settings = settings;
    this.failed.clear();
  }

  log(msg: string, ...args: unknown[]): void {
    if (this.settings.debugLogging) {
      console.debug("[AttachmentsOnDemand]", msg, ...args);
    }
  }

  /**
   * Synchronous check: a placeholder is strictly a 0-byte file inside an
   * enabled FolderRule with an allowed extension.
   */
  isCandidate(file: TFile): boolean {
    if (this.destroyed) return false;
    if (file.stat.size !== 0) return false;
    if (!isExtensionAllowed(file.path, this.settings.extensions)) {
      return false;
    }
    if (!resolveRemoteTarget(file.path, this.settings.rules, this.secrets)) {
      return false;
    }
    const fail = this.failed.get(file.path);
    if (fail) {
      const cooldownMs =
        Math.max(0, this.settings.failureCooldownSeconds) * 1000;
      if (Date.now() - fail.at < cooldownMs) {
        return false;
      }
      this.failed.delete(file.path);
    }
    return true;
  }

  private touchIfManaged(file: TFile): void {
    const entry = this.lruStore.get(file.path);
    if (!entry) return;
    if (!isExtensionAllowed(file.path, this.settings.extensions)) {
      this.lruStore.delete(file.path);
      return;
    }
    const target = resolveRemoteTarget(
      file.path,
      this.settings.rules,
      this.secrets,
    );
    if (target && isLruManagedMatch(entry, file.stat, target.remoteUrl)) {
      this.lruStore.touch(file.path, Date.now());
    } else {
      this.lruStore.delete(file.path);
    }
  }

  /**
   * Intercepts app.vault.getResourcePath(file). Must remain synchronous.
   */
  interceptGetResourcePath(
    file: TFile,
    original: (file: TFile) => string,
  ): string {
    if (file.stat.size > 0) {
      // Refresh LRU time only for already-managed cache files whose fingerprint still matches.
      this.touchIfManaged(file);
      return original(file);
    }

    if (!this.isCandidate(file)) {
      return original(file);
    }

    const sentinel = this.sentinels.getOrCreateLoadingSentinel(file.path);
    if (!this.pending.has(file.path)) {
      const task = this.hydrate(file, sentinel, original).finally(() => {
        this.pending.delete(file.path);
      });
      this.pending.set(file.path, task);
    }
    return sentinel;
  }

  retryFailed(): number {
    const count = this.failed.size;
    this.failed.clear();
    return count;
  }

  getPendingPaths(): ReadonlySet<string> {
    return new Set(this.pending.keys());
  }

  isPathPending(path: string): boolean {
    return this.pending.has(path);
  }

  private getAllTempDirs(): string[] {
    const dirs = new Set<string>();
    for (const rule of this.settings.rules) {
      const ruleTmpDir = getRuleTempDir(rule.localFolder);
      if (ruleTmpDir) {
        dirs.add(ruleTmpDir);
      }
    }
    return Array.from(dirs);
  }

  async cleanupStaleTempFiles(): Promise<void> {
    if (this.destroyed) return;
    for (const dir of this.getAllTempDirs()) {
      await cleanupTempDir(this.app.vault, dir, this.activeTempPaths);
    }
  }

  getStats(): {
    pending: number;
    hydratedSession: number;
    failed: number;
  } {
    return {
      pending: this.pending.size,
      hydratedSession: this.hydratedCount,
      failed: this.failed.size,
    };
  }

  getManagedEntries(): ReadonlyMap<string, LruManagedEntry> {
    return this.lruStore.asReadonlyMap();
  }

  markFileManaged(
    path: string,
    meta: ManagedFileFingerprint,
    now = Date.now(),
  ): void {
    if (this.destroyed) return;
    this.lruStore.markManaged(path, meta, now);
  }

  /**
   * Validates persisted managed-cache records against the live vault and drops
   * entries whose files were deleted, dehydrated, modified offline, or remapped.
   * Must only be called after Obsidian finishes indexing the vault (`onLayoutReady`).
   */
  reconcileManagedCache(): number {
    if (this.destroyed) return 0;
    const removed = this.lruStore.prune((path, entry) => {
      const abstract = this.app.vault.getAbstractFileByPath(path);
      if (!(abstract instanceof TFile)) return false;
      if (abstract.stat.size <= 0) return false;
      if (!isExtensionAllowed(path, this.settings.extensions)) return false;
      const target = resolveRemoteTarget(
        path,
        this.settings.rules,
        this.secrets,
      );
      if (!target) return false;
      return isLruManagedMatch(entry, abstract.stat, target.remoteUrl);
    });
    if (removed > 0) {
      this.log(`Pruned ${removed} stale managed cache record(s)`);
    }
    return removed;
  }

  onFileOpened(file: TFile | null): void {
    if (this.destroyed || !file || file.stat.size <= 0) return;
    this.touchIfManaged(file);
  }

  onFileModified(file: TAbstractFile): void {
    if (this.destroyed || !(file instanceof TFile)) return;
    if (this.suppressor?.isSuppressed(file.path)) return;
    const entry = this.lruStore.get(file.path);
    if (!entry) return;
    const target = isExtensionAllowed(file.path, this.settings.extensions)
      ? resolveRemoteTarget(file.path, this.settings.rules, this.secrets)
      : null;
    if (!target || !isLruManagedMatch(entry, file.stat, target.remoteUrl)) {
      this.lruStore.delete(file.path);
      this.recentlyHydratedAt.delete(file.path);
    }
  }

  onFileDehydrated(path: string): void {
    this.lruStore.delete(path);
    this.recentlyHydratedAt.delete(path);
  }

  onFileDeleted(path: string): void {
    this.failed.delete(path);
    this.lruStore.delete(path);
    this.recentlyHydratedAt.delete(path);
  }

  onFileRenamed(oldPath: string, newPath: string): void {
    this.failed.delete(oldPath);
    this.failed.delete(newPath);
    // Remote storage does not track local renames; invalidate both paths so an
    // un-uploaded rename target is never mistaken for a remote-backed cache file.
    this.lruStore.delete(oldPath);
    this.lruStore.delete(newPath);
    this.recentlyHydratedAt.delete(oldPath);
    this.recentlyHydratedAt.delete(newPath);
  }

  private isRecentlyHydrated(path: string, now: number): boolean {
    const hydratedAt = this.recentlyHydratedAt.get(path);
    if (hydratedAt === undefined) return false;
    if (now - hydratedAt < RECENT_HYDRATION_GRACE_MS) {
      return true;
    }
    this.recentlyHydratedAt.delete(path);
    return false;
  }

  async enforceCacheLimit(
    extraProtectedPath?: string,
    options: { respectGracePeriod?: boolean } = {},
  ): Promise<DehydrateSummary> {
    const initialLimitMB = this.settings.maxLocalCacheMB;
    if (!Number.isFinite(initialLimitMB) || initialLimitMB <= 0) {
      return { dehydratedFiles: 0, reclaimedBytes: 0 };
    }
    const respectGracePeriod = Boolean(options.respectGracePeriod);
    let result: DehydrateSummary = { dehydratedFiles: 0, reclaimedBytes: 0 };
    const task = this.evictionQueue
      .catch(() => {})
      .then(async () => {
        if (this.destroyed) return;
        const limitMB = this.settings.maxLocalCacheMB;
        if (!Number.isFinite(limitMB) || limitMB <= 0) {
          return;
        }
        const maxBytes = Math.floor(limitMB * 1024 * 1024);

        if (respectGracePeriod) {
          const now = Date.now();
          for (const [p, ts] of this.recentlyHydratedAt) {
            if (now - ts >= RECENT_HYDRATION_GRACE_MS) {
              this.recentlyHydratedAt.delete(p);
            }
          }
        }

        const isProtected = (path: string): boolean => {
          if (this.pending.has(path)) return true;
          if (this.isExternalProtected?.(path)) return true;
          if (extraProtectedPath && path === extraProtectedPath) return true;
          if (respectGracePeriod && this.isRecentlyHydrated(path, Date.now())) {
            return true;
          }
          return false;
        };

        // Prune stale managed entries for files deleted, dehydrated, or modified externally.
        this.reconcileManagedCache();

        result = await enforceLocalCacheLimit(
          this.app.vault,
          this.settings.rules,
          this.settings.extensions,
          maxBytes,
          this.lruStore.asReadonlyMap(),
          isProtected,
          (m, ...a) => this.log(m, ...a),
          this.secrets,
          {
            isExcludedFromUsage: this.isExcludedFromCacheUsage,
            suppressor: this.suppressor,
            onDehydrated: (p) => this.onFileDehydrated(p),
          },
        );
        if (result.dehydratedFiles > 0) {
          this.log(
            `Cache limit (${limitMB} MiB) evicted ${result.dehydratedFiles} file(s), freed ${result.reclaimedBytes} bytes`,
          );
        }
      });
    this.evictionQueue = task;
    await task;
    return result;
  }

  private async acquireSlot(): Promise<void> {
    const limit = Math.max(1, Math.floor(this.settings.maxConcurrentFiles));
    if (this.activeDownloads < limit) {
      this.activeDownloads++;
      return;
    }
    await new Promise<void>((resolve) => {
      this.waitQueue.push(resolve);
    });
    this.activeDownloads++;
  }

  private releaseSlot(): void {
    this.activeDownloads = Math.max(0, this.activeDownloads - 1);
    const next = this.waitQueue.shift();
    if (next) {
      next();
    }
  }

  private async hydrate(
    file: TFile,
    sentinel: string,
    original: (file: TFile) => string,
  ): Promise<HydrateOutcome> {
    if (this.destroyed) {
      return { status: "cancelled" };
    }

    const target = resolveRemoteTarget(
      file.path,
      this.settings.rules,
      this.secrets,
    );
    if (!target) {
      const realUrl = original(file);
      this.sentinels.markResolved(file.path, sentinel, realUrl);
      this.applyDomReplacement(sentinel, realUrl);
      return { status: "skipped", reason: "No matching rule" };
    }

    let progressNotice: Notice | null = null;
    const hideProgressNotice = (): void => {
      if (progressNotice) {
        try {
          progressNotice.hide();
        } catch {
          // Ignore in unit tests.
        }
        progressNotice = null;
      }
    };

    const formatMiB = (bytes: number): string =>
      `${(bytes / 1024 / 1024).toFixed(1)} MiB`;

    const onProgress = (p: DownloadProgress): void => {
      if (this.destroyed || p.totalChunks <= 1) return;
      const pct = Math.min(
        100,
        Math.round((p.downloadedBytes / Math.max(1, p.totalBytes)) * 100),
      );
      const msg = `Downloading ${file.name}: ${pct}% (${formatMiB(p.downloadedBytes)} / ${formatMiB(p.totalBytes)})`;
      if (!progressNotice) {
        progressNotice = new Notice(msg, 0);
      } else if (typeof progressNotice.setMessage === "function") {
        progressNotice.setMessage(msg);
      }
    };

    try {
      await this.acquireSlot();
      try {
        if (this.destroyed) return { status: "cancelled" };

        // Re-check file size after waiting in queue in case it was already hydrated externally.
        const currentAbstract = this.app.vault.getAbstractFileByPath(file.path);
        const currentFile =
          currentAbstract instanceof TFile ? currentAbstract : file;
        if (currentFile.stat.size > 0) {
          const realUrl = original(currentFile);
          this.sentinels.markResolved(currentFile.path, sentinel, realUrl);
          this.applyDomReplacement(sentinel, realUrl);
          return { status: "skipped", reason: "Already hydrated" };
        }

        const result = await downloadAndHydrateFile(
          currentFile,
          target.remoteUrl,
          target.rule,
          {
            vault: this.app.vault,
            settings: this.settings,
            isCancelled: () => this.destroyed,
            log: (m, ...a) => this.log(m, ...a),
            onProgress,
            requestFn: this.requestFn,
            secrets: this.secrets,
            activeTempPaths: this.activeTempPaths,
            suppressor: this.suppressor,
          },
        );

        hideProgressNotice();

        const latestAbstract = this.app.vault.getAbstractFileByPath(
          currentFile.path,
        );
        const latestFile =
          latestAbstract instanceof TFile ? latestAbstract : currentFile;

        let managedSize = latestFile.stat.size;
        let managedMtime = latestFile.stat.mtime;
        if (managedSize !== result.bytesWritten) {
          try {
            const diskStat = await this.app.vault.adapter.stat(latestFile.path);
            if (diskStat && diskStat.size === result.bytesWritten) {
              managedSize = diskStat.size;
              managedMtime = diskStat.mtime;
            }
          } catch {
            // Fall back to leaving unmanaged if stat cannot confirm written size.
          }
        }

        const now = Date.now();
        this.hydratedCount++;
        this.failed.delete(latestFile.path);
        if (managedSize > 0 && managedSize === result.bytesWritten) {
          this.lruStore.markManaged(
            latestFile.path,
            {
              size: managedSize,
              mtime: managedMtime,
              remoteUrl: target.remoteUrl,
            },
            now,
          );
        }
        this.recentlyHydratedAt.set(latestFile.path, now);

        const newUrl = original(latestFile);
        this.sentinels.markResolved(latestFile.path, sentinel, newUrl);
        this.applyDomReplacement(sentinel, newUrl);

        if (isPdfFile(latestFile.path)) {
          this.refreshPdfViewsIfNeeded(latestFile);
        }

        this.log(
          `Hydrated ${latestFile.path} (${result.bytesWritten} bytes, streamed=${result.streamed})`,
        );

        // Enforce global local cache cap asynchronously (never evicting this just-hydrated file
        // or other concurrently hydrated files still within the short grace window).
        if (this.settings.maxLocalCacheMB > 0) {
          void this.enforceCacheLimit(latestFile.path, {
            respectGracePeriod: true,
          }).catch((err) => {
            this.log(
              "Async cache eviction failed:",
              err instanceof Error ? err.message : String(err),
            );
          });
        }

        return {
          status: "hydrated",
          bytesWritten: result.bytesWritten,
          streamed: result.streamed,
        };
      } finally {
        this.releaseSlot();
      }
    } catch (err) {
      hideProgressNotice();
      if (err instanceof HydrationCancelledError || this.destroyed) {
        return { status: "cancelled" };
      }
      const reason = err instanceof Error ? err.message : String(err);
      this.failed.set(file.path, { at: Date.now(), reason });
      const errUrl = this.sentinels.markFailed(file.path, sentinel);
      this.applyDomReplacement(sentinel, errUrl);
      console.warn("[AttachmentsOnDemand] Failed to hydrate", file.path, reason);

      if (
        this.settings.showErrorNotices &&
        Date.now() - this.lastNoticeAt > 3000
      ) {
        this.lastNoticeAt = Date.now();
        new Notice(`Attachments On-Demand: failed to load ${file.name} (${reason})`);
      }
      return { status: "failed", reason };
    }
  }

  private getAllDocuments(): Document[] {
    const docs = new Set<Document>();
    if (typeof document !== "undefined") {
      docs.add(document);
    }
    try {
      this.app.workspace.iterateAllLeaves((leaf) => {
        const doc = leaf.view?.containerEl?.ownerDocument;
        if (doc) docs.add(doc);
      });
    } catch {
      // Ignore if workspace is unavailable (e.g. unit tests).
    }
    return Array.from(docs);
  }

  private replaceInDocuments(pairs: Array<[string, string]>): number {
    if (pairs.length === 0) return 0;
    const map = new Map(pairs);
    let replaced = 0;

    for (const doc of this.getAllDocuments()) {
      const els = doc.querySelectorAll("img, video, audio, source");
      for (const el of Array.from(els)) {
        const attrSrc = el.getAttribute("src");
        if (!attrSrc) continue;
        const hashIdx = attrSrc.indexOf("#");
        const baseSrc = hashIdx >= 0 ? attrSrc.slice(0, hashIdx) : attrSrc;
        const fragment = hashIdx >= 0 ? attrSrc.slice(hashIdx) : "";
        const nextBase = map.get(baseSrc);
        if (!nextBase) continue;

        el.setAttribute("src", nextBase + fragment);
        replaced++;

        const tag = el.tagName.toLowerCase();
        if (tag === "audio" || tag === "video") {
          const mediaEl = el as HTMLMediaElement;
          try {
            mediaEl.load();
          } catch {
            // Ignore in non-browser environments.
          }
        } else if (tag === "source") {
          const parent = el.parentElement;
          if (
            parent &&
            (parent.tagName.toLowerCase() === "audio" ||
              parent.tagName.toLowerCase() === "video")
          ) {
            try {
              (parent as HTMLMediaElement).load();
            } catch {
              // Ignore.
            }
          }
        }
      }
    }
    return replaced;
  }

  private applyDomReplacement(oldSrc: string, newSrc: string): void {
    this.replaceInDocuments([[oldSrc, newSrc]]);

    // Guard against the race where hydration finishes before Obsidian mounts the element into DOM.
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        if (!this.destroyed) {
          this.replaceInDocuments(this.sentinels.getActiveResolvedPairs());
        }
      });
    }
    setTimeout(() => {
      if (!this.destroyed) {
        this.replaceInDocuments(this.sentinels.getActiveResolvedPairs());
      }
    }, 150);

    this.ensureShortLivedObserver();
  }

  private ensureShortLivedObserver(): void {
    if (
      this.destroyed ||
      typeof MutationObserver === "undefined" ||
      typeof document === "undefined" ||
      !document.body
    ) {
      return;
    }

    if (!this.observer) {
      this.observer = new MutationObserver(() => {
        const pairs = this.sentinels.getActiveResolvedPairs();
        if (pairs.length === 0) {
          this.stopObserver();
          return;
        }
        this.replaceInDocuments(pairs);
      });
      this.observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["src"],
      });
    }

    if (this.observerStopTimer) {
      clearTimeout(this.observerStopTimer);
    }
    this.observerStopTimer = setTimeout(() => {
      this.stopObserver();
    }, 5_000);
  }

  private stopObserver(): void {
    if (this.observerStopTimer) {
      clearTimeout(this.observerStopTimer);
      this.observerStopTimer = null;
    }
    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
  }

  private refreshPdfViewsIfNeeded(file: TFile): void {
    try {
      this.app.workspace.iterateAllLeaves((leaf) => {
        const view = leaf.view as unknown as {
          getViewType?: () => string;
          file?: TFile;
          onLoadFile?: (f: TFile) => Promise<void>;
        };
        if (
          view?.getViewType?.() === "pdf" &&
          view.file?.path === file.path &&
          typeof view.onLoadFile === "function"
        ) {
          void view.onLoadFile(file);
        }
      });
    } catch {
      // Ignore workspace refresh errors.
    }
  }

  async destroy(): Promise<void> {
    this.destroyed = true;
    this.stopObserver();
    await this.lruStore.destroy();
    while (this.waitQueue.length > 0) {
      const next = this.waitQueue.shift();
      next?.();
    }
    this.sentinels.destroy();
    for (const dir of this.getAllTempDirs()) {
      await cleanupTempDir(this.app.vault, dir);
    }
  }
}
