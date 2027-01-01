import { Notice, TFile, TFolder, type App, type TAbstractFile } from "obsidian";
import {
  ConcurrencyLimiter,
  TransferProgressTracker,
} from "../core/concurrency-limiter";
import { t } from "../i18n";
import {
  cleanupTempDir,
  downloadAndHydrateFile,
  HydrationCancelledError,
} from "./downloader";
import {
  errorMessage,
  isExtensionAllowed,
  isMatchedSubfolderRoot,
  isSameFileStat,
  normalizeFolder,
  parseRuleFolder,
  resolveRuleFile,
  RULE_TMP_DIR_NAME,
} from "../core/rules";
import { getDirectLinkCategory } from "../core/settings";
import {
  buildRemoteUrlForRule,
  getProviderForRule,
  resolveRemoteTarget,
  TransferCancelledError,
  type RequestUrlFn,
} from "../providers";
import {
  createObsidianSecretResolver,
  type SecretResolver,
} from "../core/secrets";
import { SentinelRegistry } from "./sentinel";
import { DomMediaReplacer } from "./dom-replacer";
import {
  createMemoryTable,
  isLruManagedMatch,
  LruAccessStore,
  type LruManagedEntry,
  type ManagedFileFingerprint,
} from "../storage";
import type {
  ActiveTransferInfo,
  AttachmentsOnDemandSettings,
  DehydrateSummary,
  ResolvedRemoteTarget,
} from "../core/types";
import type { InternalWriteSuppressor } from "../core/write-suppressor";
import { enforceLocalCacheLimit } from "./cache";

const RECENT_HYDRATION_GRACE_MS = 10_000;

export type ActiveDownloadInfo = ActiveTransferInfo;

export interface PlaceholderHydratorOptions {
  lruStore?: LruAccessStore;
  suppressor?: InternalWriteSuppressor;
  isPendingUpload?: (path: string) => boolean;
  onDownloadsChange?: (
    downloads: ActiveTransferInfo[],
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
  private readonly directUrlCache = new Map<
    string,
    { remoteUrl: string; directUrl: string; expiresAt?: number }
  >();
  private readonly lruStore: LruAccessStore;
  private readonly suppressor?: InternalWriteSuppressor;
  private readonly isPendingUpload?: (path: string) => boolean;
  private readonly downloads: TransferProgressTracker;
  private readonly recentlyHydratedAt = new Map<string, number>();
  private readonly activeTempPaths = new Set<string>();
  private evictionQueue: Promise<void> = Promise.resolve();

  private readonly limiter: ConcurrencyLimiter;
  private readonly domReplacer: DomMediaReplacer;
  private destroyed = false;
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
    this.downloads = new TransferProgressTracker(options.onDownloadsChange);
    this.limiter = new ConcurrencyLimiter(
      () => this.settings.maxConcurrentFiles,
    );
    this.domReplacer = new DomMediaReplacer(this.app, () =>
      this.sentinels.getActiveResolvedPairs(),
    );
  }

  updateSettings(settings: AttachmentsOnDemandSettings): void {
    this.settings = settings;
    this.failed.clear();
    this.directUrlCache.clear();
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
    const isFingerprintClean = isSameFileStat(entry, stat);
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
    if (isSameFileStat(entry, file.stat)) {
      this.lruStore.touch(file.path, Date.now());
    }
  }

  private isDirectLinkEnabled(filePath: string): boolean {
    if (this.settings.directLinkCategories.length === 0) return false;
    const category = getDirectLinkCategory(filePath);
    return (
      category !== null && this.settings.directLinkCategories.includes(category)
    );
  }

  private getCachedDirectUrl(filePath: string, remoteUrl: string): string | null {
    const cached = this.directUrlCache.get(filePath);
    if (!cached) return null;
    if (
      cached.remoteUrl !== remoteUrl ||
      (cached.expiresAt !== undefined && cached.expiresAt <= Date.now())
    ) {
      this.directUrlCache.delete(filePath);
      return null;
    }
    return cached.directUrl;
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

    if (this.isDirectLinkEnabled(file.path)) {
      const cached = this.getCachedDirectUrl(file.path, target.remoteUrl);
      if (cached) {
        return cached;
      }

      const sentinel = this.sentinels.getOrCreateLoadingSentinel(file.path);
      if (!this.pending.has(file.path)) {
        const task = this.resolveDirectLink(
          file,
          target,
          sentinel,
          original,
        ).finally(() => {
          this.pending.delete(file.path);
        });
        this.pending.set(file.path, task);
      }
      return sentinel;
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

  getActiveDownloads(): ActiveTransferInfo[] {
    return this.downloads.list();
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
    if (this.suppressor?.isSuppressed(file.path, file.stat)) return;
    const entry = this.lruStore.get(file.path);
    if (!entry) return;
    const target = isExtensionAllowed(file.path, this.settings.extensions)
      ? resolveRemoteTarget(file.path, this.settings.rules)
      : null;
    if (!target || entry.remoteUrl !== target.remoteUrl || file.stat.size <= 0) {
      this.unmarkManaged(file.path);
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

  onFileDeleted(path: string): void {
    this.failed.delete(path);
    this.directUrlCache.delete(path);
    this.unmarkManaged(path);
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
            onDehydrated: (p) => this.unmarkManaged(p),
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
    diskMtime?: number,
    remoteVersion?: string,
  ): Promise<TFile> {
    const latestFile = this.getCurrentFile(file);

    let managedSize = latestFile.stat.size;
    let managedMtime = diskMtime ?? latestFile.stat.mtime;
    if (diskMtime !== undefined) {
      managedSize = bytesWritten;
    } else {
      try {
        const diskStat = await this.app.vault.adapter.stat(latestFile.path);
        if (diskStat && diskStat.size === bytesWritten) {
          managedSize = diskStat.size;
          managedMtime = diskStat.mtime;
        }
      } catch {
        // Fall back to latestFile.stat if adapter.stat is unavailable.
      }
    }

    const now = Date.now();
    this.failed.delete(latestFile.path);
    this.directUrlCache.delete(latestFile.path);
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
    this.downloads.start(file.path);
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
          onProgress: (p) => {
            if (!this.destroyed) {
              this.downloads.update(file.path, p.downloadedBytes, p.totalBytes);
            }
          },
          requestFn: this.requestFn,
          secrets: this.secrets,
          activeTempPaths: this.activeTempPaths,
          suppressor: this.suppressor,
        },
      );
      this.downloads.finish(file.path);
      const latestFile = await this.commitDownload(
        file,
        target,
        result.bytesWritten,
        result.mtime,
        result.remoteVersion,
      );
      return { latestFile, ...result };
    } finally {
      this.downloads.finish(file.path);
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
        const currentFile = this.getCurrentFile(file);
        const previousDirectUrl = this.directUrlCache.get(currentFile.path)?.directUrl;
        const { latestFile, remoteVersion } = await this.downloadTracked(
          currentFile,
          target,
        );
        if (
          previousDirectUrl &&
          typeof this.app.vault.getResourcePath === "function"
        ) {
          this.domReplacer.replaceInDocuments([
            [previousDirectUrl, this.app.vault.getResourcePath(latestFile)],
          ]);
        }
        this.domReplacer.refreshPdfViewsIfNeeded(latestFile);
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

  private handleHydrationFailure(
    file: TFile,
    sentinel: string,
    err: unknown,
  ): void {
    if (
      err instanceof HydrationCancelledError ||
      err instanceof TransferCancelledError ||
      this.destroyed
    ) {
      return;
    }
    const reason = errorMessage(err);
    this.failed.set(file.path, Date.now());
    const errUrl = this.sentinels.markFailed(file.path, sentinel);
    this.domReplacer.applyReplacement(sentinel, errUrl);
    console.warn("[AttachmentsOnDemand] Failed to hydrate", file.path, reason);

    if (
      this.settings.showErrorNotices &&
      Date.now() - this.lastNoticeAt > 3000
    ) {
      this.lastNoticeAt = Date.now();
      new Notice(t("notice.loadFailed", { fileName: file.name, reason }));
    }
  }

  private getCurrentFile(file: TFile): TFile {
    const abs = this.app.vault.getAbstractFileByPath(file.path);
    return abs instanceof TFile ? abs : file;
  }

  private markResolvedIfHydrated(
    file: TFile,
    sentinel: string,
    original: (file: TFile) => string,
  ): boolean {
    if (file.stat.size <= 0) return false;
    const realUrl = original(file);
    this.sentinels.markResolved(file.path, sentinel, realUrl);
    this.domReplacer.applyReplacement(sentinel, realUrl);
    return true;
  }

  private async resolveDirectLink(
    file: TFile,
    target: ResolvedRemoteTarget,
    sentinel: string,
    original: (file: TFile) => string,
  ): Promise<void> {
    try {
      if (this.destroyed) return;
      const currentFile = this.getCurrentFile(file);
      if (this.markResolvedIfHydrated(currentFile, sentinel, original)) return;

      const resolved = await getProviderForRule(target.rule).resolveDirectUrl(
        target.rule,
        target.relativePath,
        {
          requestFn: this.requestFn,
          secrets: this.secrets,
          isCancelled: () => this.destroyed,
          log: (m, ...a) => this.log(m, ...a),
        },
      );
      if (this.destroyed) return;

      if (!resolved) {
        await this.hydrate(currentFile, target, sentinel, original);
        return;
      }

      const latestFile = this.getCurrentFile(currentFile);
      if (this.markResolvedIfHydrated(latestFile, sentinel, original)) return;

      this.failed.delete(latestFile.path);
      this.directUrlCache.set(latestFile.path, {
        remoteUrl: target.remoteUrl,
        directUrl: resolved.url,
        expiresAt: resolved.expiresAt,
      });
      this.sentinels.markResolved(latestFile.path, sentinel, resolved.url);
      this.domReplacer.applyReplacement(sentinel, resolved.url);

      this.domReplacer.refreshPdfViewsIfNeeded(latestFile);

      this.log(`Direct-linked ${latestFile.path}`);
    } catch (err) {
      this.handleHydrationFailure(file, sentinel, err);
    }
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
        const currentFile = this.getCurrentFile(file);
        if (this.markResolvedIfHydrated(currentFile, sentinel, original)) return;

        const { latestFile, bytesWritten, streamed } =
          await this.downloadTracked(currentFile, target);

        const newUrl = original(latestFile);
        this.sentinels.markResolved(latestFile.path, sentinel, newUrl);
        this.domReplacer.applyReplacement(sentinel, newUrl);

        this.domReplacer.refreshPdfViewsIfNeeded(latestFile);

        this.log(
          `Hydrated ${latestFile.path} (${bytesWritten} bytes, streamed=${streamed})`,
        );
      } finally {
        this.limiter.release();
      }
    } catch (err) {
      this.handleHydrationFailure(file, sentinel, err);
    }
  }

  async destroy(): Promise<void> {
    this.destroyed = true;
    this.domReplacer.destroy();
    this.directUrlCache.clear();
    await this.lruStore.destroy();
    this.limiter.drain();
    this.sentinels.destroy();
    for (const dir of this.getAllTempDirs()) {
      await cleanupTempDir(this.app.vault, dir);
    }
  }
}
