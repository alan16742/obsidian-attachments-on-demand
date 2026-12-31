import { TFile, TFolder, type TAbstractFile, type Vault } from "obsidian";
import type { FolderRule } from "./types";

export const RULE_TMP_DIR_NAME = ".aod-tmp";

export function isInsideTempDir(path: string): boolean {
  const norm = normalizeFolder(path);
  return (
    norm === RULE_TMP_DIR_NAME ||
    norm.startsWith(`${RULE_TMP_DIR_NAME}/`) ||
    norm.endsWith(`/${RULE_TMP_DIR_NAME}`) ||
    norm.includes(`/${RULE_TMP_DIR_NAME}/`)
  );
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Permanently deletes a verified 0-byte placeholder file or empty folder
 * without sending it to Trash.
 */
export async function deletePlaceholderOrEmptyFolder(
  vault: Vault,
  item: TAbstractFile,
): Promise<boolean> {
  if (item instanceof TFile) {
    if (item.stat.size !== 0) return false;
    if (typeof vault.adapter?.stat === "function") {
      const diskStat = await vault.adapter.stat(item.path);
      if (diskStat && diskStat.size !== 0) return false;
    }
  } else if (item instanceof TFolder) {
    if (typeof vault.adapter?.list === "function") {
      const listed = await vault.adapter.list(item.path);
      if (listed.files.length > 0 || listed.folders.length > 0) {
        return false;
      }
    } else if (Array.isArray(item.children) && item.children.length > 0) {
      return false;
    }
  } else {
    return false;
  }

  await vault.delete(item);
  return true;
}

export function isSameFileStat(
  a: { size: number; mtime: number },
  b: { size: number; mtime: number },
): boolean {
  return a.size === b.size && Math.round(a.mtime) === Math.round(b.mtime);
}

export function baseName(path: string): string {
  return path.split("/").pop() ?? path;
}

export function trimSlashes(value: string): string {
  return value.replace(/^\/+|\/+$/g, "");
}

export function normalizeFolder(folder: string): string {
  const raw = folder.trim().replace(/\\/g, "/");
  if (raw === "./" || raw.startsWith("./")) {
    let rest = raw.slice(2);
    while (rest.startsWith("./")) {
      rest = rest.slice(2);
    }
    rest = trimSlashes(rest);
    return rest ? `./${rest}` : "";
  }
  return trimSlashes(raw);
}

export type ParsedRuleFolder =
  | { kind: "fixed"; prefix: string; segments: readonly string[] }
  | { kind: "subfolder"; pattern: string; segments: readonly string[] };

const MAX_RULE_CACHE_SIZE = 256;
const segmentRegexCache = new Map<string, RegExp>();
const parsedRuleFolderCache = new Map<string, ParsedRuleFolder | null>();

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function collapseWildcards(pattern: string): string {
  return pattern.replace(/\*+/g, "*");
}

export function matchSegmentPattern(segment: string, pattern: string): boolean {
  if (!pattern.includes("*")) {
    return segment === pattern;
  }
  const collapsed = collapseWildcards(pattern);
  let regex = segmentRegexCache.get(collapsed);
  if (!regex) {
    if (segmentRegexCache.size >= MAX_RULE_CACHE_SIZE) {
      segmentRegexCache.clear();
    }
    regex = new RegExp(
      `^${collapsed.split("*").map(escapeRegExp).join(".*")}$`,
    );
    segmentRegexCache.set(collapsed, regex);
  }
  return regex.test(segment);
}

/**
 * True when every segment matched by `narrower` is also matched by `broader`.
 */
function isSegmentSubsumedBy(narrower: string, broader: string): boolean {
  if (!broader.includes("*")) {
    return broader === narrower;
  }
  if (!narrower.includes("*")) {
    return matchSegmentPattern(narrower, broader);
  }
  const bParts = collapseWildcards(broader).split("*");
  const nNorm = collapseWildcards(narrower);
  const bPrefix = bParts[0];
  const bSuffix = bParts[bParts.length - 1];
  const nParts = nNorm.split("*");
  if (!nParts[0].startsWith(bPrefix)) return false;
  if (!nParts[nParts.length - 1].endsWith(bSuffix)) return false;
  // Remaining interior literals of `broader` must appear in order within `narrower`
  // between the matched prefix and suffix.
  const nInner = nNorm.slice(bPrefix.length, nNorm.length - bSuffix.length);
  let cursor = 0;
  for (let i = 1; i < bParts.length - 1; i++) {
    const lit = bParts[i];
    if (!lit) continue;
    const idx = nInner.indexOf(lit, cursor);
    if (idx < 0) return false;
    cursor = idx + lit.length;
  }
  return true;
}

function parseRuleFolderUncached(localFolder: string): ParsedRuleFolder | null {
  const norm = normalizeFolder(localFolder);
  if (!norm) return null;

  if (norm.startsWith("./")) {
    const pattern = norm.slice(2);
    const segments = pattern.split("/");
    if (!areSafeRelativeSegments(segments) || isInsideTempDir(pattern)) {
      return null;
    }
    for (const seg of segments) {
      // Disallow wildcard-only segments (`*`, `**`) that would match every folder.
      if (/^\*+$/.test(seg)) return null;
    }
    return { kind: "subfolder", pattern, segments };
  }

  const segments = norm.split("/");
  if (!areSafeRelativeSegments(segments) || isInsideTempDir(norm)) {
    return null;
  }
  return { kind: "fixed", prefix: norm, segments };
}

/**
 * Parses a rule's `localFolder` into either a fixed vault-relative folder
 * (e.g. `_ignore/assets`) or a `./` subfolder pattern (e.g. `./assets`,
 * `./media/assets`, `./*.assets`). Returns null for empty or invalid paths.
 */
export function parseRuleFolder(localFolder: string): ParsedRuleFolder | null {
  if (parsedRuleFolderCache.has(localFolder)) {
    return parsedRuleFolderCache.get(localFolder) ?? null;
  }
  const parsed = parseRuleFolderUncached(localFolder);
  if (parsedRuleFolderCache.size >= MAX_RULE_CACHE_SIZE) {
    parsedRuleFolderCache.clear();
  }
  parsedRuleFolderCache.set(localFolder, parsed);
  return parsed;
}

/**
 * Finds the end index (inclusive) of the first contiguous match of `needle`
 * inside `haystack` according to `matches`, or -1 if none.
 */
function findContiguousSegmentMatchEnd(
  haystack: readonly string[],
  needle: readonly string[],
  matches: (haystackSeg: string, needleSeg: string) => boolean,
): number {
  const nLen = needle.length;
  if (nLen === 0 || haystack.length < nLen) return -1;
  outer: for (let i = 0; i <= haystack.length - nLen; i++) {
    for (let j = 0; j < nLen; j++) {
      if (!matches(haystack[i + j], needle[j])) {
        continue outer;
      }
    }
    return i + nLen - 1;
  }
  return -1;
}

export function areSafeRelativeSegments(segments: string[]): boolean {
  for (const seg of segments) {
    if (
      !seg ||
      seg === "." ||
      seg === ".." ||
      seg.includes("/") ||
      seg.includes("\\") ||
      seg.includes("\0")
    ) {
      return false;
    }
  }
  return true;
}

export function isSafeRelativePath(path: unknown): path is string {
  return (
    typeof path === "string" &&
    path.length > 0 &&
    areSafeRelativeSegments(path.split("/"))
  );
}

export function getParentRelativeDir(relativePath: string): string {
  const clean = trimSlashes(relativePath);
  const slash = clean.lastIndexOf("/");
  return slash > 0 ? clean.slice(0, slash) : "";
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / 1024 / 1024).toFixed(2)} MiB`;
  }
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GiB`;
}

export function normalizeBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return "";
    }
    return trimmed;
  } catch {
    return "";
  }
}

export function normalizeExtension(ext: string): string {
  return ext.trim().toLowerCase().replace(/^\.+/, "");
}

export function getLowerExtension(filePath: string): string {
  const lastSlash = filePath.lastIndexOf("/");
  const baseName = lastSlash >= 0 ? filePath.slice(lastSlash + 1) : filePath;
  const lastDot = baseName.lastIndexOf(".");
  if (lastDot <= 0 || lastDot === baseName.length - 1) {
    return "";
  }
  return baseName.slice(lastDot + 1).toLowerCase();
}

const extensionSetCache = new WeakMap<
  readonly string[],
  { len: number; set: Set<string> }
>();

export function isExtensionAllowed(
  filePath: string,
  extensions: readonly string[],
): boolean {
  const ext = getLowerExtension(filePath);
  if (!ext) return false;
  let cached = extensionSetCache.get(extensions);
  if (!cached || cached.len !== extensions.length) {
    const set = new Set<string>();
    for (const allowed of extensions) {
      const norm = normalizeExtension(allowed);
      if (norm) set.add(norm);
    }
    cached = { len: extensions.length, set };
    extensionSetCache.set(extensions, cached);
  }
  return cached.set.has(ext);
}

export function encodePathSegments(relativePath: string): string {
  return relativePath
    .split("/")
    .filter((seg) => seg.length > 0)
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

export function normalizeEtag(etag: string | undefined): string | undefined {
  if (!etag) return undefined;
  const trimmed = etag
    .trim()
    .replace(/^W\//i, "")
    .replace(/^"+|"+$/g, "")
    .trim();
  return trimmed || undefined;
}

/**
 * Builds an opaque remote version token for comparing two snapshots returned
 * by the same remote server (never compared directly against local mtime).
 * Priority: `etag:<normalized>` > `lm:<size>:<lastModified>` > `size:<size>`.
 */
export function buildRemoteVersion(meta: {
  etag?: string;
  size?: number;
  lastModified?: string;
}): string | undefined {
  const etag = normalizeEtag(meta.etag);
  if (etag) return `etag:${etag}`;
  const validSize =
    meta.size !== undefined && Number.isFinite(meta.size) && meta.size >= 0
      ? meta.size
      : undefined;
  const lastMod = meta.lastModified?.trim();
  if (lastMod && validSize !== undefined) {
    return `lm:${validSize}:${lastMod}`;
  }
  if (validSize !== undefined) {
    return `size:${validSize}`;
  }
  return undefined;
}

/**
 * True only for version tokens strong enough to allow fast-forward overwrites
 * (`etag:` or `lm:`). Weak `size:` fallbacks must downgrade to manual conflict resolution.
 */
export function isStrongRemoteVersion(version: string | undefined): boolean {
  return Boolean(
    version && (version.startsWith("etag:") || version.startsWith("lm:")),
  );
}

function resolveRuleFileWithParsed(
  normalizedPath: string,
  parsed: ParsedRuleFolder,
): { relativePath: string; folderRoot: string } | null {
  if (parsed.kind === "fixed") {
    if (!normalizedPath.startsWith(`${parsed.prefix}/`)) return null;
    const relativePath = normalizedPath.slice(parsed.prefix.length + 1);
    return relativePath ? { relativePath, folderRoot: parsed.prefix } : null;
  }

  const parts = normalizedPath.split("/");
  if (parts.length < 2) return null;
  const dirSegments = parts.slice(0, -1);
  const endIdx = findContiguousSegmentMatchEnd(
    dirSegments,
    parsed.segments,
    matchSegmentPattern,
  );
  if (endIdx < 0) return null;
  return {
    relativePath: normalizedPath,
    folderRoot: dirSegments.slice(0, endIdx + 1).join("/"),
  };
}

/**
 * Matches `filePath` against a single rule's `localFolder` and returns:
 * - `relativePath`: remote-relative path (path relative to fixed prefix for fixed
 *   rules, or full vault-relative path for `./` subfolder rules).
 * - `folderRoot`: vault-relative root folder owning `filePath` under `rule`
 *   (used for placing `.aod-tmp` inside the sync-excluded attachment folder).
 * Returns null if `filePath` does not match or is inside `.aod-tmp`.
 */
export function resolveRuleFile(
  filePath: string,
  rule: Pick<FolderRule, "localFolder">,
): { relativePath: string; folderRoot: string } | null {
  const normalizedPath = filePath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalizedPath || isInsideTempDir(normalizedPath)) return null;

  const parsed = parseRuleFolder(rule.localFolder);
  if (!parsed) return null;

  return resolveRuleFileWithParsed(normalizedPath, parsed);
}

/**
 * Maps a remote-relative path returned by `provider.list` back to its vault-relative
 * local path under `rule`, or null if the path is unsafe or does not match `rule`.
 */
export function remotePathToLocalPath(
  remoteRelativePath: string,
  rule: Pick<FolderRule, "localFolder">,
): string | null {
  const cleanRel = trimSlashes(remoteRelativePath.replace(/\\/g, "/"));
  if (!cleanRel || !isSafeRelativePath(cleanRel) || isInsideTempDir(cleanRel)) {
    return null;
  }

  const parsed = parseRuleFolder(rule.localFolder);
  if (!parsed) return null;

  if (parsed.kind === "fixed") {
    return `${parsed.prefix}/${cleanRel}`;
  }

  return resolveRuleFileWithParsed(cleanRel, parsed)?.relativePath ?? null;
}

/**
 * True when `folderPath` itself is the matched subfolder root directory for `rule`
 * (i.e. files directly inside `folderPath` would resolve `folderPath` as their
 * `resolveRuleFile(...).folderRoot`). Returns false for nested directories inside
 * an already matched root and for fixed-folder rules.
 */
export function isMatchedSubfolderRoot(
  folderPath: string,
  rule: Pick<FolderRule, "localFolder">,
): boolean {
  const parsed = parseRuleFolder(rule.localFolder);
  if (!parsed || parsed.kind !== "subfolder") return false;
  const normalized = normalizeFolder(folderPath);
  if (!normalized || normalized.startsWith("./") || isInsideTempDir(normalized)) {
    return false;
  }
  return (
    resolveRuleFileWithParsed(`${normalized}/_`, parsed)?.folderRoot ===
    normalized
  );
}

/**
 * True when every file path matched by `narrower` is guaranteed to also be matched
 * by `broader` (meaning `narrower` is completely unreachable when placed below `broader`).
 */
export function doesRuleShadow(
  broader: Pick<FolderRule, "localFolder">,
  narrower: Pick<FolderRule, "localFolder">,
): boolean {
  const a = parseRuleFolder(broader.localFolder);
  const b = parseRuleFolder(narrower.localFolder);
  if (!a || !b) return false;

  if (a.kind === "fixed" && b.kind === "fixed") {
    return b.prefix === a.prefix || b.prefix.startsWith(`${a.prefix}/`);
  }
  if (a.kind === "fixed" && b.kind === "subfolder") {
    return false;
  }
  return (
    findContiguousSegmentMatchEnd(
      b.segments,
      a.segments,
      b.kind === "fixed" ? matchSegmentPattern : isSegmentSubsumedBy,
    ) >= 0
  );
}

/**
 * Returns the first earlier enabled rule in `allRules` that completely shadows `rule`,
 * or null if `rule` is reachable (or disabled/invalid).
 */
export function findShadowingRule(
  rule: FolderRule,
  allRules: FolderRule[],
): FolderRule | null {
  if (!rule.enabled || !parseRuleFolder(rule.localFolder)) return null;
  for (const earlier of allRules) {
    if (earlier.id === rule.id) break;
    if (!earlier.enabled) continue;
    if (doesRuleShadow(earlier, rule)) {
      return earlier;
    }
  }
  return null;
}

/**
 * Checks whether a file matched by `rule` belongs to `rule` rather than
 * an earlier enabled rule in `allRules` (top-to-bottom priority).
 */
export function isFileOwnedByRule(
  filePath: string,
  rule: FolderRule,
  allRules?: FolderRule[],
): boolean {
  if (!allRules || allRules.length === 0) return true;
  const owner = findMatchingRule(filePath, allRules);
  return !owner || owner.rule.id === rule.id;
}

/**
 * Yields files belonging to `rule` (matching its `localFolder` and allowed `extensions`,
 * and not claimed by an earlier enabled rule in `allRules`).
 */
export function* iterRuleFiles<T extends { path: string }>(
  files: Iterable<T>,
  rule: FolderRule,
  extensions: string[],
  allRules?: FolderRule[],
): Generator<{ file: T; relativePath: string }> {
  if (!parseRuleFolder(rule.localFolder)) return;

  let competingEnabledRules: FolderRule[] | null = null;
  if (allRules && allRules.length > 0) {
    const ruleIdx = allRules.findIndex((r) => r.id === rule.id);
    const candidates =
      ruleIdx >= 0 && rule.enabled
        ? allRules.slice(0, ruleIdx)
        : allRules.filter((r) => r.id !== rule.id);
    competingEnabledRules = candidates.filter((r) => r.enabled);
  }

  for (const file of files) {
    if (!isExtensionAllowed(file.path, extensions)) continue;
    const relativePath = resolveRuleFile(file.path, rule)?.relativePath;
    if (!relativePath) continue;
    if (
      competingEnabledRules &&
      competingEnabledRules.length > 0 &&
      findMatchingRule(file.path, competingEnabledRules) !== null
    ) {
      continue;
    }
    yield { file, relativePath };
  }
}

/**
 * Finds the first matching rule in `rules` (top-to-bottom priority).
 * Disabled rules are skipped unless `includeDisabled` is true.
 */
export function findMatchingRule(
  filePath: string,
  rules: FolderRule[],
  options: { includeDisabled?: boolean } = {},
): { rule: FolderRule; relativePath: string } | null {
  for (const rule of rules) {
    if (!options.includeDisabled && !rule.enabled) continue;
    const relativePath = resolveRuleFile(filePath, rule)?.relativePath;
    if (relativePath) {
      return { rule, relativePath };
    }
  }
  return null;
}

/**
 * Resolves the enabled FolderRule owning `folderPath` (either a fixed rule root
 * / subfolder inside it, or a matched `./` subfolder / subfolder inside it,
 * excluding `.aod-tmp`).
 */
export function findMatchingRuleForFolder(
  folderPath: string,
  rules: FolderRule[],
): FolderRule | null {
  const normalized = normalizeFolder(folderPath);
  if (!normalized || normalized.startsWith("./") || isInsideTempDir(normalized)) {
    return null;
  }
  return findMatchingRule(`${normalized}/_`, rules)?.rule ?? null;
}

/**
 * Resolves a deletable directory owned by an enabled FolderRule:
 * - For fixed folder rules: a strict subfolder inside the rule (never the rule root itself).
 * - For `./` subfolder rules: a matched subfolder directory or any directory inside it
 *   (never a parent note directory).
 * Always rejects folders containing a nested fixed rule (enabled or disabled) or matched
 * by a higher-priority disabled subfolder rule.
 */
export function findStrictSubfolderRule(
  folderPath: string,
  rules: FolderRule[],
): { rule: FolderRule; relativePath: string } | null {
  const normalized = normalizeFolder(folderPath);
  if (!normalized || normalized.startsWith("./") || isInsideTempDir(normalized)) {
    return null;
  }
  const bestRule = findMatchingRuleForFolder(normalized, rules);
  if (!bestRule) return null;

  const bestParsed = parseRuleFolder(bestRule.localFolder);
  if (!bestParsed) return null;
  if (bestParsed.kind === "fixed" && normalized === bestParsed.prefix) {
    return null;
  }

  const bestIdx = rules.indexOf(bestRule);
  const folderPrefix = `${normalized}/`;
  const probePath = `${normalized}/_`;
  for (let i = 0; i < rules.length; i++) {
    const other = rules[i];
    if (other.id === bestRule.id) continue;
    const otherParsed = parseRuleFolder(other.localFolder);
    if (!otherParsed) continue;
    if (otherParsed.kind === "fixed") {
      if (
        otherParsed.prefix === normalized ||
        otherParsed.prefix.startsWith(folderPrefix)
      ) {
        return null;
      }
    } else if (
      i < bestIdx &&
      resolveRuleFileWithParsed(probePath, otherParsed) !== null
    ) {
      return null;
    }
  }

  const relativePath =
    bestParsed.kind === "fixed"
      ? normalized.slice(bestParsed.prefix.length + 1)
      : normalized;
  return relativePath ? { rule: bestRule, relativePath } : null;
}
