import { TFile, type App } from "obsidian";
import {
  buildRemoteVersion,
  isStrongRemoteVersion,
  normalizeFolder,
} from "../core/rules";
import { buildRemoteUrlForRule } from "../providers";
import type { LruManagedEntry, UploadQueueStore } from "../storage";
import type { FolderRule } from "../core/types";
import type { InternalWriteSuppressor } from "../core/write-suppressor";
import type { ConflictRecord, PendingUploadRecord } from "./types";

export type RemoteSyncClassification =
  | { kind: "synced" }
  | { kind: "adopt_baseline"; remoteVersion?: string }
  | { kind: "remote_updated"; remoteVersion: string }
  | { kind: "fast_forward_upload"; remoteVersion: string }
  | { kind: "conflict"; conflict: ConflictRecord };

export function classifyBaselineUpload(
  path: string,
  ruleId: string,
  baselineRemoteVersion: string,
  remoteVersion: string | undefined,
  detectedAt: number,
):
  | { kind: "fast_forward_upload"; remoteVersion: string }
  | { kind: "conflict"; conflict: ConflictRecord } {
  const strongBoth =
    isStrongRemoteVersion(baselineRemoteVersion) &&
    isStrongRemoteVersion(remoteVersion);
  if (
    strongBoth &&
    remoteVersion !== undefined &&
    baselineRemoteVersion === remoteVersion
  ) {
    return { kind: "fast_forward_upload", remoteVersion };
  }
  return {
    kind: "conflict",
    conflict: {
      path,
      ruleId,
      kind: strongBoth ? "both_modified" : "weak_remote_version",
      detectedAt,
      remoteVersion,
      baselineRemoteVersion,
      reason: strongBoth
        ? "Both local and remote versions changed since the last sync."
        : "Remote server did not provide an ETag or Last-Modified version token.",
    },
  };
}

/**
 * Classifies a non-empty local file that also exists on remote against its local baseline.
 * - No baseline + matching byte size => adopt baseline (avoids unnecessary re-download on initial sync).
 * - No baseline + different (or unknown) size => `unknown_remote` conflict.
 * - Matching baseline + local unchanged + remote changed => `remote_updated`.
 * - Matching baseline + local modified + strong unchanged remote version => `fast_forward_upload`.
 * - Matching baseline + local modified + changed or weak remote version => conflict.
 */
export function classifyExistingRemoteFile(params: {
  path: string;
  ruleId: string;
  localStat: { size: number; mtime: number };
  remoteUrl: string;
  remoteEntry: { size?: number; etag?: string; lastModified?: string };
  baseline?: LruManagedEntry;
  now?: number;
}): RemoteSyncClassification {
  const { path, ruleId, localStat, remoteUrl, remoteEntry, baseline } = params;
  const detectedAt = params.now ?? Date.now();
  const remoteVersion = buildRemoteVersion({
    etag: remoteEntry.etag,
    size: remoteEntry.size,
    lastModified: remoteEntry.lastModified,
  });
  const hasMatchingBaseline = Boolean(
    baseline && baseline.remoteUrl === remoteUrl,
  );

  if (!hasMatchingBaseline) {
    if (remoteEntry.size !== undefined && remoteEntry.size === localStat.size) {
      return { kind: "adopt_baseline", remoteVersion };
    }
    return {
      kind: "conflict",
      conflict: {
        path,
        ruleId,
        kind: "unknown_remote",
        detectedAt,
        remoteVersion,
        reason: "Remote file already exists with no local sync baseline.",
      },
    };
  }

  const localUnchanged =
    baseline!.size === localStat.size &&
    Math.round(baseline!.mtime) === Math.round(localStat.mtime);
  const remoteMatches =
    Boolean(remoteVersion) && baseline!.remoteVersion === remoteVersion;

  if (localUnchanged) {
    if (remoteVersion && !remoteMatches) {
      return { kind: "remote_updated", remoteVersion };
    }
    return { kind: "synced" };
  }

  return classifyBaselineUpload(
    path,
    ruleId,
    baseline!.remoteVersion,
    remoteVersion,
    detectedAt,
  );
}

let lastCollisionTimestampMs = 0;

/**
 * Formats an epoch timestamp (ms) into a compact, sortable local timestamp string:
 * `YYYYMMDDHHmmssSSS` (e.g. `20261222180416123`).
 */
export function formatCollisionTimestamp(timestampMs: number): string {
  const d = new Date(timestampMs);
  const yyyy = String(d.getFullYear()).padStart(4, "0");
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  const ms = String(d.getMilliseconds()).padStart(3, "0");
  return `${yyyy}${mm}${dd}${hh}${mi}${ss}${ms}`;
}

/**
 * Generates a timestamp-suffixed filename in the same directory:
 * `_ignore/assets/sub/photo.png` + ts -> `_ignore/assets/sub/photo_20261222180416123.png`
 */
export function buildTimestampCandidatePath(
  filePath: string,
  timestampMs: number,
): string {
  const stamp = formatCollisionTimestamp(timestampMs);
  const lastSlash = filePath.lastIndexOf("/");
  const dir = lastSlash >= 0 ? filePath.slice(0, lastSlash + 1) : "";
  const name = lastSlash >= 0 ? filePath.slice(lastSlash + 1) : filePath;
  const lastDot = name.lastIndexOf(".");
  if (lastDot > 0 && lastDot < name.length - 1) {
    const stem = name.slice(0, lastDot);
    const ext = name.slice(lastDot);
    return `${dir}${stem}_${stamp}${ext}`;
  }
  return `${dir}${name}_${stamp}`;
}

/**
 * Returns true if a previous PUT was already in flight before a crash, the local
 * file's size and mtime still match the in-flight upload snapshot, and the remote
 * object now exists with the exact same byte length.
 */
export function isCrashRecoveryMatch(
  record: PendingUploadRecord,
  localStat: { size: number; mtime: number },
  remoteStat: { exists: true; contentLength?: number },
): boolean {
  return (
    record.inFlight &&
    localStat.size > 0 &&
    record.size === localStat.size &&
    Math.round(record.mtime) === Math.round(localStat.mtime) &&
    remoteStat.contentLength !== undefined &&
    remoteStat.contentLength === localStat.size
  );
}

export interface CollisionRenameTarget {
  vaultPath: string;
  relativePath: string;
  remoteUrl: string;
}

/**
 * Builds a single millisecond-timestamp rename target (`stem_YYYYMMDDHHmmssSSS.ext`)
 * without remote existence probes (caller checks local occupancy separately).
 * Uses a monotonic timestamp when called without an explicit clock override so
 * concurrent collisions on the same device within the same millisecond never clash.
 */
export function buildCollisionRenameTarget(
  originalPath: string,
  rule: FolderRule,
  nowMs?: number,
): CollisionRenameTarget {
  const ruleFolder = normalizeFolder(rule.localFolder);
  const prefix = `${ruleFolder}/`;

  let ts: number;
  if (nowMs !== undefined) {
    ts = nowMs;
  } else {
    const rawNow = Date.now();
    ts = rawNow > lastCollisionTimestampMs ? rawNow : lastCollisionTimestampMs + 1;
    lastCollisionTimestampMs = ts;
  }

  const vaultPath = buildTimestampCandidatePath(originalPath, ts);
  if (!vaultPath.startsWith(prefix)) {
    throw new Error(`Candidate path escaped rule folder: ${vaultPath}`);
  }

  const relativePath = vaultPath.slice(prefix.length);
  const remoteUrl = buildRemoteUrlForRule(rule, relativePath);
  if (!remoteUrl) {
    throw new Error("Rule has invalid remote URL configuration");
  }

  return { vaultPath, relativePath, remoteUrl };
}

export interface LocalCollisionRenameContext {
  app: App;
  queueStore: UploadQueueStore;
  suppressor: InternalWriteSuppressor;
  activeUploads: ReadonlyMap<string, unknown>;
  now?: () => number;
  log: (msg: string, ...args: unknown[]) => void;
  onActivePathAdded: (newPath: string) => void;
  onFileRenamed?: (oldPath: string, newPath: string) => void;
}

export interface LocalCollisionRenameResult {
  oldPath: string;
  newPath: string;
  relativePath: string;
  remoteUrl: string;
  file: TFile;
}

async function pickFreeCollisionTarget(
  currentPath: string,
  rule: FolderRule,
  ctx: LocalCollisionRenameContext,
): Promise<CollisionRenameTarget> {
  const isOccupied = async (candidatePath: string): Promise<boolean> =>
    ctx.queueStore.has(candidatePath) ||
    ctx.activeUploads.has(candidatePath) ||
    (await ctx.app.vault.adapter.exists(candidatePath));

  const initial = buildCollisionRenameTarget(currentPath, rule, ctx.now?.());
  if (!(await isOccupied(initial.vaultPath))) {
    return initial;
  }

  const baseNow = ctx.now?.();
  for (let attempt = 1; attempt <= 10; attempt++) {
    const candidate = buildCollisionRenameTarget(
      currentPath,
      rule,
      baseNow !== undefined ? baseNow + attempt : undefined,
    );
    if (!(await isOccupied(candidate.vaultPath))) {
      return candidate;
    }
  }

  throw new Error(
    `Collision rename target already occupied locally: ${initial.vaultPath}`,
  );
}

/**
 * Resolves a remote name collision locally by renaming the file with a millisecond
 * timestamp (`fileManager.renameFile`, preserving note links), migrating its upload
 * queue record atomically (with rollback on error), and restoring a 0-byte placeholder
 * at the original path for the existing remote object.
 */
export async function resolveLocalCollisionRename(
  currentFile: TFile,
  rule: FolderRule,
  ctx: LocalCollisionRenameContext,
): Promise<LocalCollisionRenameResult> {
  const oldPath = currentFile.path;
  const target = await pickFreeCollisionTarget(oldPath, rule, ctx);
  const newPath = target.vaultPath;

  ctx.suppressor.begin(oldPath);
  ctx.suppressor.begin(newPath);
  let renamedLocally = false;
  try {
    // Migrate queue record BEFORE rename so newPath is immediately protected.
    ctx.queueStore.rename(oldPath, newPath, rule.id);
    ctx.queueStore.patch(newPath, { inFlight: false });
    ctx.onActivePathAdded(newPath);

    await ctx.app.fileManager.renameFile(currentFile, newPath);
    renamedLocally = true;
    ctx.onFileRenamed?.(oldPath, newPath);

    // Restore 0-byte placeholder at the old path representing the existing remote object.
    if (!(await ctx.app.vault.adapter.exists(oldPath))) {
      await ctx.app.vault.createBinary(oldPath, new ArrayBuffer(0));
    }
  } catch (renameErr) {
    // Roll back queue path if local rename did not complete.
    if (!renamedLocally && ctx.queueStore.has(newPath)) {
      ctx.queueStore.rename(newPath, oldPath, rule.id);
    }
    throw renameErr;
  } finally {
    ctx.suppressor.end(oldPath);
    ctx.suppressor.end(newPath);
  }

  const movedAbstract = ctx.app.vault.getAbstractFileByPath(newPath);
  const movedFile = movedAbstract instanceof TFile ? movedAbstract : currentFile;

  ctx.log(
    `Resolved remote name collision: renamed "${oldPath}" -> "${newPath}" and restored 0-byte placeholder`,
  );

  return {
    oldPath,
    newPath,
    relativePath: target.relativePath,
    remoteUrl: target.remoteUrl,
    file: movedFile,
  };
}
