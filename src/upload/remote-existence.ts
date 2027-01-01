import { TFile, TFolder, type Vault } from "obsidian";
import {
  redactRuleSecrets,
  TransferCancelledError,
  type ObjectTransferContext,
  type RemoteObjectStat,
  type RemoteProvider,
} from "../providers";
import {
  errorMessage,
  getParentRelativeDir,
  parseRuleFolder,
  trimSlashes,
  type ParsedRuleFolder,
} from "../core/rules";
import type { SecretResolver } from "../core/secrets";
import type { FolderRule } from "../core/types";
import type { PendingUploadRecord } from "./types";

const DIR_SNAPSHOT_TTL_MS = 30_000;
const BATCH_LIST_MIN_FILES = 3;
const BATCH_LIST_PAGE_ESTIMATE = 200;
const BATCH_LIST_PAGE_MULTIPLIER = 2;

/**
 * Minimum batch size in a directory before switching from per-file `statObject`
 * to a single shallow `listDirectory`. Uses a conservative 200-item/page estimate
 * (accounting for OneDrive-backed WebDAV internal pagination and larger XML payloads).
 */
export function computeBatchListThreshold(
  existingLocalFilesInDir: number,
): number {
  const safeExisting = Math.max(0, existingLocalFilesInDir);
  if (safeExisting === 0) return BATCH_LIST_MIN_FILES;
  return Math.max(
    BATCH_LIST_MIN_FILES,
    Math.ceil(safeExisting / BATCH_LIST_PAGE_ESTIMATE) *
      BATCH_LIST_PAGE_MULTIPLIER,
  );
}

function buildDirVaultPrefix(
  parsed: ParsedRuleFolder,
  parentDir: string,
): string {
  const base = parsed.kind === "fixed" ? parsed.prefix : "";
  if (base && parentDir) return `${base}/${parentDir}/`;
  if (base) return `${base}/`;
  if (parentDir) return `${parentDir}/`;
  return "";
}

interface RemoteExistenceResolverDeps {
  vault: Vault;
  listPendingRecords: () => Iterable<Readonly<PendingUploadRecord>>;
  secrets: SecretResolver;
  isDestroyed: () => boolean;
  log: (msg: string, ...args: unknown[]) => void;
}

/**
 * Resolves whether a target remote object already exists before uploading.
 * Uses per-file `statObject` for small batches, and coalesces larger same-directory
 * batches into a single shallow `provider.listDirectory` call backed by a short-lived
 * in-memory snapshot (cleared immediately once the active batch finishes).
 */
export class RemoteExistenceResolver {
  private readonly deps: RemoteExistenceResolverDeps;
  private readonly dirSnapshots = new Map<
    string,
    { entries: Map<string, RemoteObjectStat> | null; expiresAt: number }
  >();
  private readonly inFlightDirLists = new Map<
    string,
    Promise<Map<string, RemoteObjectStat> | null>
  >();

  constructor(deps: RemoteExistenceResolverDeps) {
    this.deps = deps;
  }

  private getDirSnapshotKey(ruleId: string, parentDir: string): string {
    return `${ruleId}:${parentDir}`;
  }

  recordUploaded(
    ruleId: string,
    relativePath: string,
    byteLength: number,
    meta?: { etag?: string; lastModified?: string },
  ): void {
    const parentDir = getParentRelativeDir(relativePath);
    const snap = this.dirSnapshots.get(
      this.getDirSnapshotKey(ruleId, parentDir),
    );
    if (snap && snap.entries && Date.now() <= snap.expiresAt) {
      snap.entries.set(relativePath, {
        exists: true,
        contentLength: byteLength,
        etag: meta?.etag,
        lastModified: meta?.lastModified,
      });
    }
  }

  clear(): void {
    this.dirSnapshots.clear();
  }

  async resolve(
    rule: FolderRule,
    provider: RemoteProvider<FolderRule>,
    targetRelativePath: string,
    transferCtx: ObjectTransferContext,
  ): Promise<RemoteObjectStat> {
    const parentDir = getParentRelativeDir(targetRelativePath);
    const dirKey = this.getDirSnapshotKey(rule.id, parentDir);
    const now = Date.now();

    const cached = this.dirSnapshots.get(dirKey);
    if (cached) {
      if (now <= cached.expiresAt) {
        if (cached.entries !== null) {
          return cached.entries.get(targetRelativePath) ?? { exists: false };
        }
        // Negative batch marker (e.g. page budget exceeded or list error): go straight to per-file statObject.
        return provider.statObject(rule, targetRelativePath, transferCtx);
      }
      this.dirSnapshots.delete(dirKey);
    }

    const existingInFlight = this.inFlightDirLists.get(dirKey);
    if (existingInFlight) {
      const map = await existingInFlight;
      if (map !== null) {
        return map.get(targetRelativePath) ?? { exists: false };
      }
      return provider.statObject(rule, targetRelativePath, transferCtx);
    }

    const parsed = parseRuleFolder(rule.localFolder);
    if (!parsed) {
      return provider.statObject(rule, targetRelativePath, transferCtx);
    }
    const dirVaultPrefix = buildDirVaultPrefix(parsed, parentDir);

    let batchCount = 0;
    for (const rec of this.deps.listPendingRecords()) {
      if (rec.blocked || rec.ruleId !== rule.id) continue;
      if (!rec.path.startsWith(dirVaultPrefix)) continue;
      if (rec.path.slice(dirVaultPrefix.length).includes("/")) continue;
      batchCount++;
    }

    // Short-circuit before touching the vault file list when pending siblings cannot reach the minimum batch threshold.
    if (batchCount < BATCH_LIST_MIN_FILES) {
      return provider.statObject(rule, targetRelativePath, transferCtx);
    }

    let localTotalInDir = 0;
    const dirVaultPath = trimSlashes(dirVaultPrefix);
    const folderAbs = dirVaultPath
      ? this.deps.vault.getAbstractFileByPath?.(dirVaultPath)
      : this.deps.vault.getRoot?.();
    if (folderAbs instanceof TFolder && Array.isArray(folderAbs.children)) {
      for (const child of folderAbs.children) {
        if (child instanceof TFile) localTotalInDir++;
      }
    } else {
      for (const f of this.deps.vault.getFiles()) {
        if (!f.path.startsWith(dirVaultPrefix)) continue;
        if (f.path.slice(dirVaultPrefix.length).includes("/")) continue;
        localTotalInDir++;
      }
    }
    const existingLocalInDir = Math.max(0, localTotalInDir - batchCount);
    const threshold = computeBatchListThreshold(existingLocalInDir);

    if (batchCount >= threshold) {
      const maxPages = Math.max(1, Math.floor(batchCount / 3));
      this.deps.log(
        `Using batch directory list for "${parentDir || "/"}" (batch=${batchCount}, existingLocal=${existingLocalInDir}, threshold=${threshold}, maxPages=${maxPages})`,
      );

      const listPromise = provider
        .listDirectory(rule, parentDir, {
          ...transferCtx,
          maxPages,
        })
        .catch((err) => {
          if (
            err instanceof TransferCancelledError ||
            this.deps.isDestroyed()
          ) {
            throw err;
          }
          this.deps.log(
            `Batch directory list for "${parentDir || "/"}" failed (${redactRuleSecrets(errorMessage(err), rule, this.deps.secrets)}); falling back to per-file stat`,
          );
          return null;
        });

      this.inFlightDirLists.set(dirKey, listPromise);
      let map: Map<string, RemoteObjectStat> | null = null;
      try {
        map = await listPromise;
      } finally {
        if (this.inFlightDirLists.get(dirKey) === listPromise) {
          this.inFlightDirLists.delete(dirKey);
        }
      }

      if (!this.deps.isDestroyed()) {
        this.dirSnapshots.set(dirKey, {
          entries: map,
          expiresAt: Date.now() + DIR_SNAPSHOT_TTL_MS,
        });
      }
      if (map !== null) {
        return map.get(targetRelativePath) ?? { exists: false };
      }
    }

    return provider.statObject(rule, targetRelativePath, transferCtx);
  }
}
