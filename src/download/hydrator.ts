import { Notice, TFile, TFolder, type App, type TAbstractFile } from "obsidian";
import { ConcurrencyLimiter } from "../core/concurrency-limiter";
import { t } from "../i18n";
import {
  cleanupTempDir,
  downloadAndHydrateFile,
  HydrationCancelledError,
  type DownloadProgress,
} from "./downloader";
import {
  errorMessage,
  getLowerExtension,
  isExtensionAllowed,
  isMatchedSubfolderRoot,
  normalizeFolder,
  parseRuleFolder,
  resolveRuleFile,
  RULE_TMP_DIR_NAME,
} from "../core/rules";
import {
  buildRemoteUrlForRule,
  resolveRemoteTarget,
  type RequestUrlFn,
} from "../providers";
import {
  createObsidianSecretResolver,
  type SecretResolver,
} from "../core/secrets";
import { SentinelRegistry } from "./sentinel";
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
  ResolvedRemoteTarget,
} from "../core/types";
import type { InternalWriteSuppressor } from "../core/write-suppressor";
import { enforceLocalCacheLimit } from "./cache";

const RECENT_HYDRATION_GRACE_MS = 10_000;

export interface ActiveDownloadInfo {
  path: string;
  name: string;
  downloadedBytes: number;
  totalBytes: number;
}

export interface PlaceholderHydratorOptions {
  lruStore?: LruAccessStore;
  suppressor?: InternalWriteSuppressor;
  isPendingUpload?: (path: string) => boolean;
  onDownloadsChange?: (
    downloads: ActiveDownloadInfo[],
    listChanged: boolean,
  ) => void;
}

export class PlaceholderHydrator {
  private readonly app: App;
  private settings: AttachmentsOnDemandSettings;
  private readonly requestFn?: RequestUrlFn;
  private readonly secrets: SecretResolver;

  private readonly sentinels = new SentinelRegistry();
  private readonly pending = new Map<string, Promise<void>>();
  private readonly failed = new Map<string, number>();
  private readonly lruStore: LruAccessStore;
  private readonly suppressor?: InternalWriteSuppressor;
  private readonly isPendingUpload?: (path: string) => boolean;
  private readonly onDownloadsChange?: (
    downloads: ActiveDownloadInfo[],
    listChanged: boolean,
  ) => void;
  private readonly activeDownloads = new Map<string, ActiveDownloadInfo>();
  private readonly lastProgressEmitAt = new Map<string, number>();
  private readonly recentlyHydratedAt = new Map<string, number>();
  private readonly activeTempPaths = new Set<string>();
  private evictionQueue: Promise<void> = Promise.resolve();

  private readonly limiter: ConcurrencyLimiter;
  private destroyed = false;
  private observer: MutationObserver | null = null;
  private observerStopTimer: number | null = null;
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
    this.isPendingUpload = options.isPendingUpload;
    this.onDownloadsChange = options.onDownloadsChange;
    this.limiter = new ConcurrencyLimiter(
      () => this.settings.maxConcurrentFiles,
    );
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

  private resolveCandidateTarget(file: TFile): ResolvedRemoteTarget | null {
    if (this.destroyed || file.stat.size !== 0) return null;
    if (!isExtensionAllowed(file.path, this.settings.extensions)) return null;
    const target = resolveRemoteTarget(file.path, this.settings.rules);
    if (!target) return null;

    const failedAt = this.failed.get(file.path);
    if (failedAt !== undefined) {
      if (Date.now() - failedAt < this.settings.failureCooldownSeconds * 1000) {
        return null;
      }
      this.failed.delete(file.path);
    }
    return target;
  }

  /**
   * Synchronous check: true when file is a 0-byte placeholder in an enabled
   * FolderRule with an allowed extension (and not destroyed or in cooldown).
   */
  isCandidate(file: TFile): boolean {
    return this.resolveCandidateTarget(file) !== null;
  }

  /**
   * Returns true if a persisted baseline record should be kept in `lru_access`.
   * Clean entries match local `{ size, mtime, remoteUrl }`; locally edited entries
   * keep their remote baseline for conflict/fast-forward checks (eviction and
   * dehydration still require `isLruManagedMatch` and therefore skip them).
   */
  private isBaselineEntryStillValid(
    filePath: string,
    stat: { size: number; mtime: number },
    entry: LruManagedEntry,
  ): boolean {
    if (stat.size <= 0 || !isExtensionAllowed(filePath, this.settings.extensions)) {
      return false;
    }
    const target = resolveRemoteTarget(filePath, this.settings.rules);
    if (target) {
      return entry.remoteUrl === target.remoteUrl;
    }
    const isFingerprintClean =
      entry.size === stat.size &&
      Math.round(entry.mtime) === Math.round(stat.mtime);
    for (const rule of this.settings.rules) {
      const relativePath = resolveRuleFile(filePath, rule)?.relativePath;
      if (!relativePath) continue;
      const expectedUrl = buildRemoteUrlForRule(rule, relativePath);
      if (expectedUrl) {
        if (entry.remoteUrl === expectedUrl) return true;
      } else if (isFingerprintClean) {
        return true;
      }
    }
    return false;
  }

  private touchIfManaged(file: TFile): void {
    const entry = this.lruStore.get(file.path);
    if (!entry) return;
    if (!this.isBaselineEntryStillValid(file.path, file.stat, entry)) {
      this.lruStore.delete(file.path);
      return;
    }
    if (entry.size === file.stat.size && Math.round(entry.mtime) === Math.round(file.stat.mtime)) {
      this.lruStore.touch(file.path, Date.now());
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

    const target = this.resolveCandidateTarget(file);
    if (!target) {
      return original(file);
    }

    const sentinel = this.sentinels.getOrCreateLoadingSentinel(file.path);
    if (!this.pending.has(file.path)) {
      const task = this.hydrate(file, target, sentinel, original).finally(() => {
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

  isPathFailed(path: string): boolean {
    return this.failed.has(path);
  }

  retryFailedPath(path: string): boolean {
    return this.failed.delete(path);
  }

  isPathPending(path: string): boolean {
    return this.pending.has(path);
  }

  private getAllTempDirs(): string[] {
    const dirs = new Set<string>();
    const subfolderRules = [];

    for (const rule of this.settings.rules) {
      const parsed = parseRuleFolder(rule.localFolder);
      if (!parsed) continue;
      if (parsed.kind === "fixed") {
        dirs.add(`${parsed.prefix}/${RULE_TMP_DIR_NAME}`);
      } else {
        subfolderRules.push(rule);
      }
    }

    if (subfolderRules.length > 0) {
      const vaultEntries =
        typeof this.app.vault.getAllLoadedFiles === "function"
          ? this.app.vault.getAllLoadedFiles()
          : this.app.vault.getFiles();

      for (const abs of vaultEntries) {
        if (abs instanceof TFolder) {
          const norm = normalizeFolder(abs.path);
          if (!norm) continue;
          for (const rule of subfolderRules) {
            if (isMatchedSubfolderRoot(norm, rule)) {
              dirs.add(`${norm}/${RULE_TMP_DIR_NAME}`);
            }
          }
        } else if (abs instanceof TFile) {
          for (const rule of subfolderRules) {
            const root = resolveRuleFile(abs.path, rule)?.folderRoot;
            if (root) dirs.add(`${root}/${RULE_TMP_DIR_NAME}`);
          }
        }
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

  getActiveDownloads(): ActiveDownloadInfo[] {
    return Array.from(this.activeDownloads.values()).sort((a, b) =>
      a.path.localeCompare(b.path),
    );
  }

  private emitDownloads(listChanged: boolean): void {
    this.onDownloadsChange?.(this.getActiveDownloads(), listChanged);
  }

  private startActiveDownload(file: TFile): void {
    const isNew = !this.activeDownloads.has(file.path);
    this.activeDownloads.set(file.path, {
      path: file.path,
      name: file.name,
      downloadedBytes: 0,
      totalBytes: 0,
    });
    this.lastProgressEmitAt.set(file.path, Date.now());
    this.emitDownloads(isNew);
  }

  private updateActiveDownload(path: string, p: DownloadProgress): void {
    const existing = this.activeDownloads.get(path);
    if (!existing || this.destroyed) return;
    existing.downloadedBytes = p.downloadedBytes;
    existing.totalBytes = p.totalBytes;
    const now = Date.now();
    const last = this.lastProgressEmitAt.get(path) ?? 0;
    if (p.downloadedBytes >= p.totalBytes || now - last >= 150) {
      this.lastProgressEmitAt.set(path, now);
      this.emitDownloads(false);
    }
  }

  private finishActiveDownload(path: string): void {
    this.lastProgressEmitAt.delete(path);
    if (this.activeDownloads.delete(path)) {
      this.emitDownloads(true);
    }
  }

  getStats(): { pending: number; failed: number } {
    return {
      pending: this.pending.size,
      failed: this.failed.size,
    };
  }

  getManagedEntries(): ReadonlyMap<string, LruManagedEntry> {
    return this.lruStore.asReadonlyMap();
  }

  getBaseline(path: string): LruManagedEntry | undefined {
    return this.lruStore.get(path);
  }

  markFileManaged(
    path: string,
    meta: ManagedFileFingerprint,
    now = Date.now(),
  ): void {
    if (this.destroyed) return;
    this.lruStore.markManaged(path, meta, now);
  }

  private scheduleCacheEviction(protectedPath: string): void {
    if (this.settings.maxLocalCacheMB <= 0) return;
    void this.enforceCacheLimit(protectedPath, {
      respectGracePeriod: true,
    }).catch((err) => {
      this.log("Async cache eviction failed:", errorMessage(err));
    });
  }

  onFileUploaded(path: string, meta: ManagedFileFingerprint): void {
    if (this.destroyed) return;
    const now = Date.now();
    this.markFileManaged(path, meta, now);
    this.recentlyHydratedAt.set(path, now);
    this.scheduleCacheEviction(path);
  }

  /**
   * Validates persisted baseline records against the live vault and drops
   * entries whose files were deleted, dehydrated, or removed from rules.
   * Must only be called after Obsidian finishes indexing the vault (`onLayoutReady`).
   */
  reconcileManagedCache(): number {
    if (this.destroyed) return 0;
    const removed = this.lruStore.prune((path, entry) => {
      const abstract = this.app.vault.getAbstractFileByPath(path);
      if (!(abstract instanceof TFile)) return false;
      return this.isBaselineEntryStillValid(path, abstract.stat, entry);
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
      ? resolveRemoteTarget(file.path, this.settings.rules)
      : null;
    if (!target || entry.remoteUrl !== target.remoteUrl || file.stat.size <= 0) {
      this.onFileDehydrated(file.path);
      return;
    }
    if (!isLruManagedMatch(entry, file.stat, target.remoteUrl)) {
      this.recentlyHydratedAt.delete(file.path);
    }
  }

  /**
   * Drops a path's managed-cache record (e.g. after dehydration, local edit, or
   * when a complete remote listing confirms the remote object no longer exists)
   * so automatic LRU eviction and dehydration will never truncate it.
   */
  unmarkManaged(path: string): boolean {
    this.recentlyHydratedAt.delete(path);
    return this.lruStore.delete(path);
  }

  onFileDehydrated(path: string): void {
    this.unmarkManaged(path);
  }

  onFileDeleted(path: string): void {
    this.failed.delete(path);
    this.onFileDehydrated(path);
  }

  onFileRenamed(oldPath: string, newPath: string): void {
    // Remote storage does not track local renames; invalidate both paths so an
    // un-uploaded rename target is never mistaken for a remote-backed cache file.
    this.onFileDeleted(oldPath);
    this.onFileDeleted(newPath);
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
    if (this.settings.maxLocalCacheMB <= 0) {
      return { dehydratedFiles: 0, reclaimedBytes: 0 };
    }
    const respectGracePeriod = Boolean(options.respectGracePeriod);
    let result: DehydrateSummary = { dehydratedFiles: 0, reclaimedBytes: 0 };
    const task = this.evictionQueue
      .catch(() => {})
      .then(async () => {
        if (this.destroyed) return;
        const limitMB = this.settings.maxLocalCacheMB;
        if (limitMB <= 0) return;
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
          if (this.isPendingUpload?.(path)) return true;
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
          {
            isExcludedFromUsage: this.isPendingUpload,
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

  /**
   * Reconciles disk stat after a download finishes, updates the baseline record
   * in `lru_access`, and records the recent-hydration grace timestamp.
   */
  private async commitDownload(
    file: TFile,
    target: ResolvedRemoteTarget,
    bytesWritten: number,
    remoteVersion?: string,
  ): Promise<TFile> {
    const latestAbs = this.app.vault.getAbstractFileByPath(file.path);
    const latestFile = latestAbs instanceof TFile ? latestAbs : file;

    let managedSize = latestFile.stat.size;
    let managedMtime = latestFile.stat.mtime;
    try {
      const diskStat = await this.app.vault.adapter.stat(latestFile.path);
      if (diskStat && diskStat.size === bytesWritten) {
        managedSize = diskStat.size;
        managedMtime = diskStat.mtime;
      }
    } catch {
      // Fall back to latestFile.stat if adapter.stat is unavailable.
    }

    const now = Date.now();
    this.failed.delete(latestFile.path);
    if (managedSize > 0 && managedSize === bytesWritten) {
      this.lruStore.markManaged(
        latestFile.path,
        {
          size: managedSize,
          mtime: managedMtime,
          remoteUrl: target.remoteUrl,
          remoteVersion,
        },
        now,
      );
    }
    this.recentlyHydratedAt.set(latestFile.path, now);
    this.scheduleCacheEviction(latestFile.path);
    return latestFile;
  }

  private async downloadTracked(
    file: TFile,
    target: ResolvedRemoteTarget,
  ): Promise<{
    latestFile: TFile;
    bytesWritten: number;
    streamed: boolean;
    remoteVersion?: string;
  }> {
    this.startActiveDownload(file);
    try {
      const result = await downloadAndHydrateFile(
        file,
        target.remoteUrl,
        target.rule,
        {
          vault: this.app.vault,
          settings: this.settings,
          isCancelled: () => this.destroyed,
          log: (m, ...a) => this.log(m, ...a),
          onProgress: (p) => this.updateActiveDownload(file.path, p),
          requestFn: this.requestFn,
          secrets: this.secrets,
          activeTempPaths: this.activeTempPaths,
          suppressor: this.suppressor,
        },
      );
      this.finishActiveDownload(file.path);
      const latestFile = await this.commitDownload(
        file,
        target,
        result.bytesWritten,
        result.remoteVersion,
      );
      return { latestFile, ...result };
    } finally {
      this.finishActiveDownload(file.path);
    }
  }

  /**
   * Re-downloads a file from remote, overwriting the local copy and refreshing its
   * baseline record (used for silent remote updates and conflict resolution).
   */
  async overwriteLocalFromRemote(
    file: TFile,
  ): Promise<{ ok: boolean; error?: string; remoteVersion?: string }> {
    if (this.destroyed) {
      return { ok: false, error: "Plugin is unloading" };
    }
    if (this.pending.has(file.path) || this.isPendingUpload?.(file.path)) {
      return { ok: false, error: "File has an active or pending transfer" };
    }
    const target = resolveRemoteTarget(file.path, this.settings.rules);
    if (!target) {
      return { ok: false, error: "No enabled rule matches this file" };
    }

    const run = async (): Promise<{
      ok: boolean;
      error?: string;
      remoteVersion?: string;
    }> => {
      await this.limiter.acquire();
      try {
        if (this.destroyed) return { ok: false, error: "Plugin is unloading" };
        const latestAbs = this.app.vault.getAbstractFileByPath(file.path);
        const currentFile = latestAbs instanceof TFile ? latestAbs : file;
        const { remoteVersion } = await this.downloadTracked(
          currentFile,
          target,
        );
        return { ok: true, remoteVersion };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      } finally {
        this.limiter.release();
      }
    };

    const outcomePromise = run();
    this.pending.set(
      file.path,
      outcomePromise.then(
        () => undefined,
        () => undefined,
      ).finally(() => {
        this.pending.delete(file.path);
      }),
    );
    return outcomePromise;
  }

  private async hydrate(
    file: TFile,
    target: ResolvedRemoteTarget,
    sentinel: string,
    original: (file: TFile) => string,
  ): Promise<void> {
    try {
      await this.limiter.acquire();
      try {
        if (this.destroyed) return;

        // Re-check file size after waiting in queue in case it was already hydrated externally.
        const currentAbstract = this.app.vault.getAbstractFileByPath(file.path);
        const currentFile =
          currentAbstract instanceof TFile ? currentAbstract : file;
        if (currentFile.stat.size > 0) {
          const realUrl = original(currentFile);
          this.sentinels.markResolved(currentFile.path, sentinel, realUrl);
          this.applyDomReplacement(sentinel, realUrl);
          return;
        }

        const { latestFile, bytesWritten, streamed } =
          await this.downloadTracked(currentFile, target);

        const newUrl = original(latestFile);
        this.sentinels.markResolved(latestFile.path, sentinel, newUrl);
        this.applyDomReplacement(sentinel, newUrl);

        if (getLowerExtension(latestFile.path) === "pdf") {
          this.refreshPdfViewsIfNeeded(latestFile);
        }

        this.log(
          `Hydrated ${latestFile.path} (${bytesWritten} bytes, streamed=${streamed})`,
        );
      } finally {
        this.limiter.release();
      }
    } catch (err) {
      if (err instanceof HydrationCancelledError || this.destroyed) {
        return;
      }
      const reason = errorMessage(err);
      this.failed.set(file.path, Date.now());
      const errUrl = this.sentinels.markFailed(file.path, sentinel);
      this.applyDomReplacement(sentinel, errUrl);
      console.warn("[AttachmentsOnDemand] Failed to hydrate", file.path, reason);

      if (
        this.settings.showErrorNotices &&
        Date.now() - this.lastNoticeAt > 3000
      ) {
        this.lastNoticeAt = Date.now();
        new Notice(t("notice.loadFailed", { fileName: file.name, reason }));
      }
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
    if (typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(() => {
        if (!this.destroyed) {
          this.replaceInDocuments(this.sentinels.getActiveResolvedPairs());
        }
      });
    }
    window.setTimeout(() => {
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
      window.clearTimeout(this.observerStopTimer);
    }
    this.observerStopTimer = window.setTimeout(() => {
      this.stopObserver();
    }, 5_000);
  }

  private stopObserver(): void {
    if (this.observerStopTimer) {
      window.clearTimeout(this.observerStopTimer);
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
    this.limiter.drain();
    this.sentinels.destroy();
    for (const dir of this.getAllTempDirs()) {
      await cleanupTempDir(this.app.vault, dir);
    }
  }
}
