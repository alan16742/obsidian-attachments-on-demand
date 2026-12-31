import { TFile, type App } from "obsidian";
import {
  getProviderForRule,
  redactRuleSecrets,
  resolveRemoteTarget,
  TransferCancelledError,
  type ObjectTransferContext,
  type RequestUrlFn,
} from "../providers";
import {
  baseName,
  buildRemoteVersion,
  errorMessage,
} from "../core/rules";
import type { SecretResolver } from "../core/secrets";
import type { LruManagedEntry, UploadQueueStore } from "../storage";
import type { AttachmentsOnDemandSettings } from "../core/types";
import type { InternalWriteSuppressor } from "../core/write-suppressor";
import {
  classifyBaselineUpload,
  isCrashRecoveryMatch,
  resolveLocalCollisionRename,
} from "./conflict";
import type { RemoteExistenceResolver } from "./remote-existence";
import type { ConflictRecord, PendingUploadRecord, UploadStatus } from "./types";

export interface UploadedFileMetadata {
  path: string;
  size: number;
  mtime: number;
  remoteUrl: string;
  remoteVersion?: string;
}

export interface UploadTaskContext {
  app: App;
  getSettings: () => AttachmentsOnDemandSettings;
  queueStore: UploadQueueStore;
  suppressor: InternalWriteSuppressor;
  secrets: SecretResolver;
  existenceResolver: RemoteExistenceResolver;
  activeUploads: ReadonlyMap<string, unknown>;
  requestFn?: RequestUrlFn;
  getProviderCacheScope: () => object;
  retryDelayBaseMs?: number;
  now?: () => number;
  isDestroyed: () => boolean;
  log: (msg: string, ...args: unknown[]) => void;
  getBaseline?: (path: string) => LruManagedEntry | undefined;
  onFileRenamed?: (oldPath: string, newPath: string) => void;
  onCollisionRenamed?: (oldPath: string, newPath: string) => void;
  onFileUploaded?: (info: UploadedFileMetadata) => void;
  onConflict?: (conflict: ConflictRecord) => void;
  onConflictResolved?: (path: string) => void;
  onErrorNotice: (fileName: string, reason: string) => void;
}

export interface UploadTaskHooks {
  onActivePathAdded: (extraPath: string) => void;
  requestRequeue: (nextPath: string) => void;
  onUploadProgress?: (
    path: string,
    uploadedBytes: number,
    totalBytes: number,
  ) => void;
}

function blockForSizeLimit(
  ctx: UploadTaskContext,
  path: string,
  fileName: string,
  byteSize: number,
  record: PendingUploadRecord,
  mtime?: number,
): UploadStatus {
  const maxUploadSizeMB = ctx.getSettings().maxUploadSizeMB;
  const msg = `File (${(byteSize / 1024 / 1024).toFixed(1)} MiB) exceeds Max upload file size (${maxUploadSizeMB} MiB)`;
  ctx.queueStore.patch(path, {
    size: byteSize,
    ...(mtime !== undefined ? { mtime } : {}),
    attempts: record.attempts + 1,
    lastError: msg,
    blocked: true,
  });
  ctx.onErrorNotice(fileName, msg);
  return "failed";
}

function reconcilePostUpload(
  ctx: UploadTaskContext,
  params: {
    currentPath: string;
    renamedFrom?: string;
    snapshotSize: number;
    snapshotMtime: number;
    uploadedBytes: number;
    uploadedRemoteUrl: string;
    uploadedRemoteVersion?: string;
  },
  hooks: UploadTaskHooks,
): void {
  const {
    currentPath,
    renamedFrom,
    snapshotSize,
    snapshotMtime,
    uploadedBytes,
    uploadedRemoteUrl,
    uploadedRemoteVersion,
  } = params;

  // Verify both the local file stat and the queue record still match the uploaded snapshot.
  // An older upload task must never delete a queue record for a newer local version.
  const latestAbstract = ctx.app.vault.getAbstractFileByPath(currentPath);
  const latestFile = latestAbstract instanceof TFile ? latestAbstract : null;
  const latestRecord = ctx.queueStore.get(currentPath);

  const fileChangedDuringUpload =
    latestFile !== null &&
    latestFile.stat.size > 0 &&
    (latestFile.stat.size !== snapshotSize ||
      latestFile.stat.size !== uploadedBytes ||
      latestFile.stat.mtime !== snapshotMtime);

  const recordMovedForward =
    latestRecord !== undefined &&
    (latestRecord.size !== uploadedBytes ||
      latestRecord.mtime !== snapshotMtime ||
      !latestRecord.inFlight);

  const suffix = renamedFrom ? `, renamed from ${renamedFrom}` : "";

  if (fileChangedDuringUpload || recordMovedForward) {
    if (latestRecord) {
      ctx.queueStore.patch(currentPath, {
        size:
          latestFile && latestFile.stat.size > 0
            ? latestFile.stat.size
            : latestRecord.size,
        mtime:
          latestFile && latestFile.stat.size > 0
            ? latestFile.stat.mtime
            : latestRecord.mtime,
        inFlight: false,
        lastError: null,
        blocked: undefined,
      });
      if (!ctx.isDestroyed()) {
        hooks.requestRequeue(currentPath);
      }
    }
    ctx.log(
      `Uploaded ${currentPath} (${uploadedBytes} bytes${suffix}); newer local changes detected, re-queued`,
    );
    return;
  }

  // Snapshot matches both local file and queue record; safe to clear pending mark.
  if (latestRecord) {
    ctx.queueStore.delete(currentPath);
  }
  ctx.onConflictResolved?.(currentPath);
  if (
    latestFile !== null &&
    latestFile.stat.size > 0 &&
    latestFile.stat.size === uploadedBytes &&
    latestFile.stat.mtime === snapshotMtime &&
    uploadedRemoteUrl
  ) {
    ctx.onFileUploaded?.({
      path: currentPath,
      size: latestFile.stat.size,
      mtime: latestFile.stat.mtime,
      remoteUrl: uploadedRemoteUrl,
      remoteVersion: uploadedRemoteVersion,
    });
  }
  ctx.log(`Uploaded ${currentPath} (${uploadedBytes} bytes${suffix})`);
}

/**
 * Executes a single queued upload (called while holding a concurrency slot):
 * validates file/rule/size, checks remote existence & version baseline (fast-forward
 * vs conflict vs new-file timestamp rename), persists `inFlight: true` before PUT,
 * dispatches upload, and reconciles local changes observed during transfer.
 */
export async function executeUploadTask(
  ctx: UploadTaskContext,
  initialPath: string,
  options: { skipRemoteCheck?: boolean; forceOverwrite?: boolean },
  hooks: UploadTaskHooks,
): Promise<UploadStatus> {
  let currentPath = initialPath;
  let renamedFrom: string | undefined;

  try {
    if (ctx.isDestroyed()) return "cancelled";
    const settings = ctx.getSettings();
    if (!settings.allowUpload) return "skipped";

    let record = ctx.queueStore.get(currentPath);
    if (!record) return "skipped";

    const abstract = ctx.app.vault.getAbstractFileByPath(currentPath);
    if (!(abstract instanceof TFile)) {
      ctx.queueStore.delete(currentPath);
      return "skipped";
    }
    let currentFile = abstract;

    if (currentFile.stat.size <= 0) {
      ctx.queueStore.delete(currentPath);
      return "skipped";
    }

    const resolved = resolveRemoteTarget(currentPath, settings.rules);
    if (!resolved) {
      ctx.queueStore.patch(currentPath, {
        attempts: record.attempts + 1,
        lastError: "Matching rule is disabled or incomplete",
        blocked: true,
      });
      return "failed";
    }

    const rule = resolved.rule;
    if (record.ruleId !== rule.id) {
      const prevRuleId = record.ruleId;
      const oldRuleStillExists = settings.rules.some(
        (r) => r.id === prevRuleId,
      );
      if (oldRuleStillExists) {
        ctx.queueStore.patch(currentPath, {
          attempts: record.attempts + 1,
          lastError: `Rule changed (${prevRuleId} -> ${rule.id}); please clear queue if intentional`,
          blocked: true,
        });
        return "failed";
      }
      // Previous rule was deleted and replaced for the same folder: adopt the new rule ID cleanly.
      record =
        ctx.queueStore.patch(currentPath, {
          ruleId: rule.id,
          inFlight: false,
          blocked: undefined,
        }) ?? record;
    }

    const maxUploadBytes = settings.maxUploadSizeMB * 1024 * 1024;
    if (currentFile.stat.size > maxUploadBytes) {
      return blockForSizeLimit(
        ctx,
        currentPath,
        currentFile.name,
        currentFile.stat.size,
        record,
        currentFile.stat.mtime,
      );
    }

    const provider = getProviderForRule(rule);
    const transferCtx: ObjectTransferContext = {
      requestFn: ctx.requestFn,
      secrets: ctx.secrets,
      isCancelled: ctx.isDestroyed,
      log: ctx.log,
      cacheScope: ctx.getProviderCacheScope(),
      retryDelayBaseMs: ctx.retryDelayBaseMs,
    };

    let targetRelativePath = resolved.relativePath;
    let uploadedRemoteUrl = resolved.remoteUrl;

    // Check remote existence & version baseline unless explicitly forced or verified absent by list().
    if (!options.forceOverwrite && !options.skipRemoteCheck) {
      const remoteStat = await ctx.existenceResolver.resolve(
        rule,
        provider,
        targetRelativePath,
        transferCtx,
      );
      if (remoteStat.exists) {
        const remoteVersion = buildRemoteVersion({
          etag: remoteStat.etag,
          size: remoteStat.contentLength,
          lastModified: remoteStat.lastModified,
        });

        if (
          isCrashRecoveryMatch(
            record,
            { size: currentFile.stat.size, mtime: currentFile.stat.mtime },
            remoteStat,
          )
        ) {
          ctx.queueStore.delete(currentPath);
          ctx.onConflictResolved?.(currentPath);
          ctx.onFileUploaded?.({
            path: currentPath,
            size: currentFile.stat.size,
            mtime: currentFile.stat.mtime,
            remoteUrl: uploadedRemoteUrl,
            remoteVersion,
          });
          ctx.log(
            "Crash recovery: remote object already matches uploaded size, clearing pending mark:",
            currentPath,
          );
          return "uploaded";
        }

        if (!ctx.getSettings().allowUpload) return "skipped";

        const baseline = ctx.getBaseline?.(currentPath);
        const hasMatchingBaseline = Boolean(
          baseline && baseline.remoteUrl === uploadedRemoteUrl,
        );

        if (hasMatchingBaseline) {
          const decision = classifyBaselineUpload(
            currentPath,
            rule.id,
            baseline!.remoteVersion,
            remoteVersion,
            ctx.now ? ctx.now() : Date.now(),
          );
          if (decision.kind === "fast_forward_upload") {
            ctx.log(
              "Fast-forward overwrite: remote version matches baseline:",
              currentPath,
            );
          } else {
            ctx.queueStore.delete(currentPath);
            ctx.onConflict?.(decision.conflict);
            ctx.log(
              `Upload paused due to ${decision.conflict.kind === "weak_remote_version" ? "weak remote version" : "conflict"}:`,
              currentPath,
            );
            return "conflict";
          }
        } else {
          // New file colliding with an existing remote object (no baseline):
          // Scheme A: rename local file with timestamp, update note links, restore 0-byte placeholder.
          const renamed = await resolveLocalCollisionRename(currentFile, rule, {
            app: ctx.app,
            queueStore: ctx.queueStore,
            suppressor: ctx.suppressor,
            activeUploads: ctx.activeUploads,
            now: ctx.now,
            log: ctx.log,
            onActivePathAdded: hooks.onActivePathAdded,
            onFileRenamed: ctx.onFileRenamed,
          });

          renamedFrom = renamed.oldPath;
          currentPath = renamed.newPath;
          targetRelativePath = renamed.relativePath;
          uploadedRemoteUrl = renamed.remoteUrl;
          currentFile = renamed.file;
          record = ctx.queueStore.get(currentPath) ?? record;
          ctx.onCollisionRenamed?.(renamed.oldPath, renamed.newPath);
        }
      }
    }

    // Read local bytes and mark record inFlight before dispatching PUT.
    const snapshotSize = currentFile.stat.size;
    const snapshotMtime = currentFile.stat.mtime;
    const bytes = await ctx.app.vault.readBinary(currentFile);
    if (bytes.byteLength === 0) {
      ctx.queueStore.delete(currentPath);
      return "skipped";
    }
    if (bytes.byteLength > maxUploadBytes) {
      return blockForSizeLimit(
        ctx,
        currentPath,
        currentFile.name,
        bytes.byteLength,
        record,
      );
    }

    ctx.queueStore.patch(currentPath, {
      size: bytes.byteLength,
      mtime: snapshotMtime,
      inFlight: true,
    });
    // Ensure inFlight=true hits IndexedDB before dispatching PUT for crash recovery.
    await ctx.queueStore.whenPersisted();
    if (ctx.isDestroyed()) return "cancelled";
    if (!ctx.getSettings().allowUpload) {
      ctx.queueStore.patch(currentPath, { inFlight: false });
      return "skipped";
    }

    ctx.log(
      "Uploading attachment:",
      currentPath,
      "->",
      provider.buildObjectUrl(rule, targetRelativePath),
    );
    const uploadSettings = ctx.getSettings();
    const chunkSizeBytes = uploadSettings.chunkSizeMB * 1024 * 1024;
    const useMultipart = bytes.byteLength > chunkSizeBytes;
    hooks.onUploadProgress?.(currentPath, 0, bytes.byteLength);
    const putResult = await provider.putObject(
      rule,
      targetRelativePath,
      bytes,
      useMultipart
        ? {
            ...transferCtx,
            multipart: {
              chunkSizeBytes,
              chunkConcurrency: uploadSettings.chunkConcurrency,
            },
            onProgress: (p) =>
              hooks.onUploadProgress?.(
                currentPath,
                p.uploadedBytes,
                p.totalBytes,
              ),
          }
        : transferCtx,
    );
    ctx.existenceResolver.recordUploaded(
      rule.id,
      targetRelativePath,
      bytes.byteLength,
      { etag: putResult.etag, lastModified: putResult.lastModified },
    );

    reconcilePostUpload(
      ctx,
      {
        currentPath,
        renamedFrom,
        snapshotSize,
        snapshotMtime,
        uploadedBytes: bytes.byteLength,
        uploadedRemoteUrl,
        uploadedRemoteVersion: putResult.remoteVersion,
      },
      hooks,
    );

    return "uploaded";
  } catch (err) {
    if (err instanceof TransferCancelledError || ctx.isDestroyed()) {
      return "cancelled";
    }

    const matched = resolveRemoteTarget(currentPath, ctx.getSettings().rules);
    const rawReason = errorMessage(err);
    const safeReason = matched
      ? redactRuleSecrets(rawReason, matched.rule, ctx.secrets)
      : rawReason;

    const cur = ctx.queueStore.get(currentPath);
    if (cur) {
      ctx.queueStore.patch(currentPath, {
        attempts: cur.attempts + 1,
        lastError: safeReason,
      });
    }

    console.warn(
      "[AttachmentsOnDemand] Failed to upload",
      currentPath,
      safeReason,
    );
    ctx.onErrorNotice(baseName(currentPath), safeReason);
    return "failed";
  }
}
