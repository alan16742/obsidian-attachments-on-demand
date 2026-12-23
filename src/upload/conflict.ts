import { buildRemoteUrlForRule, normalizeFolder } from "../rules";
import type { FolderRule } from "../types";
import type { PendingUploadRecord } from "./types";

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
 * with zero extra candidate existence probes and no retry loop.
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
