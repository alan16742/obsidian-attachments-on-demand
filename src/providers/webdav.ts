import {
  buildRuleAuthHeaders,
  encodePathSegments,
  isExtensionAllowed,
  isRuleConfigured,
  normalizeBaseUrl,
  redactRuleSecrets,
  setHeaderIgnoreCase,
} from "../placeholder";
import { EMPTY_SECRET_RESOLVER, type SecretResolver } from "../secrets";
import type { WebDavRule } from "../types";
import type {
  ListContext,
  PreparedRequest,
  RemoteEntry,
  RemoteListResult,
  RemoteProvider,
} from "./types";

export interface PropfindEntry {
  href: string;
  isCollection: boolean;
  contentLength?: number;
}

export function decodeXmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) =>
      String.fromCodePoint(parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_, dec: string) =>
      String.fromCodePoint(parseInt(dec, 10)),
    )
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/**
 * Namespace-agnostic WebDAV PROPFIND multistatus XML parser.
 * Works identically in browser WebViews and Node test environments.
 */
export function parsePropfindXml(xmlText: string): PropfindEntry[] {
  const entries: PropfindEntry[] = [];
  const responseRe =
    /<(?:[a-zA-Z0-9_-]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?response>/gi;
  const hrefRe =
    /<(?:[a-zA-Z0-9_-]+:)?href\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?href>/i;
  const resTypeRe =
    /<(?:[a-zA-Z0-9_-]+:)?resourcetype\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?resourcetype>/i;
  const collectionRe = /<(?:[a-zA-Z0-9_-]+:)?collection\b/i;
  const lenRe =
    /<(?:[a-zA-Z0-9_-]+:)?getcontentlength\b[^>]*>(\d+)<\/(?:[a-zA-Z0-9_-]+:)?getcontentlength>/i;

  let match: RegExpExecArray | null;
  while ((match = responseRe.exec(xmlText)) !== null) {
    const block = match[1];
    const hrefMatch = hrefRe.exec(block);
    if (!hrefMatch) continue;

    const href = decodeXmlEntities(hrefMatch[1].trim());
    if (!href) continue;

    const resTypeMatch = resTypeRe.exec(block);
    const isCollection = resTypeMatch
      ? collectionRe.test(resTypeMatch[1])
      : href.endsWith("/");

    const lenMatch = lenRe.exec(block);
    const contentLength = lenMatch ? Number(lenMatch[1]) : undefined;

    entries.push({ href, isCollection, contentLength });
  }
  return entries;
}

function decodePathnameSegments(pathname: string): string[] {
  return pathname
    .split("/")
    .filter((s) => s.length > 0)
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    });
}

/**
 * Extracts a safe relative path under ruleBaseUrl from a WebDAV href.
 * Returns "" for the base directory itself, or null if outside baseUrl or unsafe.
 */
export function extractRelativePathFromHref(
  href: string,
  ruleBaseUrl: string,
): string | null {
  let base: URL;
  let resolved: URL;
  try {
    base = new URL(ruleBaseUrl.endsWith("/") ? ruleBaseUrl : `${ruleBaseUrl}/`);
    resolved = new URL(href, base);
  } catch {
    return null;
  }

  const baseSegs = decodePathnameSegments(base.pathname);
  const itemSegs = decodePathnameSegments(resolved.pathname);

  if (itemSegs.length < baseSegs.length) {
    return null;
  }
  for (let i = 0; i < baseSegs.length; i++) {
    if (itemSegs[i] !== baseSegs[i]) {
      return null;
    }
  }

  const relSegs = itemSegs.slice(baseSegs.length);
  for (const seg of relSegs) {
    if (
      !seg ||
      seg === "." ||
      seg === ".." ||
      seg.includes("\\") ||
      seg.includes("\0")
    ) {
      return null;
    }
  }
  return relSegs.join("/");
}

export class WebDavProvider implements RemoteProvider<WebDavRule> {
  readonly id = "webdav" as const;

  isRuleConfigured(rule: WebDavRule, secrets?: SecretResolver): boolean {
    return isRuleConfigured(rule, secrets);
  }

  buildObjectUrl(rule: WebDavRule, relativePath: string): string {
    const baseUrl = normalizeBaseUrl(rule.remoteBaseUrl);
    if (!baseUrl) return "";
    return `${baseUrl}/${encodePathSegments(relativePath)}`;
  }

  async prepareRequest(
    rule: WebDavRule,
    request: { url: string; method: string; headers: Record<string, string> },
    secrets: SecretResolver = EMPTY_SECRET_RESOLVER,
  ): Promise<PreparedRequest> {
    const headers: Record<string, string> = {};
    const authHeaders = buildRuleAuthHeaders(rule, secrets);
    for (const [k, v] of Object.entries(authHeaders)) {
      setHeaderIgnoreCase(headers, k, v);
    }
    for (const [k, v] of Object.entries(request.headers)) {
      setHeaderIgnoreCase(headers, k, v);
    }
    return { url: request.url, headers };
  }

  async list(rule: WebDavRule, ctx: ListContext): Promise<RemoteListResult> {
    const remoteBaseUrl = normalizeBaseUrl(rule.remoteBaseUrl);
    if (!remoteBaseUrl) {
      return {
        entries: [],
        scannedDirs: 0,
        complete: false,
        errors: ["Rule has empty localFolder or invalid remoteBaseUrl"],
      };
    }

    const errors: string[] = [];
    const visitedDirs = new Set<string>([""]);
    const dirQueue: string[] = [""];
    const entriesByPath = new Map<string, RemoteEntry>();
    let scannedDirs = 0;

    const scanDir = async (relDir: string): Promise<void> => {
      if (ctx.isCancelled()) return;
      const url = relDir
        ? `${remoteBaseUrl}/${encodePathSegments(relDir)}/`
        : `${remoteBaseUrl}/`;

      ctx.log("PROPFIND Depth: 1", url);
      const prepared = await this.prepareRequest(
        rule,
        {
          url,
          method: "PROPFIND",
          headers: { Depth: "1" },
        },
        ctx.secrets,
      );

      const res = await ctx.requestFn({
        url: prepared.url,
        method: "PROPFIND",
        headers: prepared.headers,
        throw: false,
      });

      if (res.status !== 207 && (res.status < 200 || res.status >= 300)) {
        errors.push(`PROPFIND ${relDir || "/"} failed with HTTP ${res.status}`);
        return;
      }

      scannedDirs++;
      const parsed = parsePropfindXml(res.text);
      for (const entry of parsed) {
        const rel = extractRelativePathFromHref(entry.href, remoteBaseUrl);
        if (rel === null || rel === "" || rel === relDir) {
          continue;
        }
        if (entry.isCollection) {
          if (!visitedDirs.has(rel)) {
            visitedDirs.add(rel);
            dirQueue.push(rel);
          }
        } else if (isExtensionAllowed(rel, ctx.extensions)) {
          entriesByPath.set(rel, {
            relativePath: rel,
            size: entry.contentLength,
          });
        }
      }
    };

    const concurrency = Math.max(1, Math.min(6, ctx.dirConcurrency ?? 3));
    let inFlight = 0;

    await new Promise<void>((resolve) => {
      const pump = (): void => {
        if (ctx.isCancelled()) {
          if (inFlight === 0) resolve();
          return;
        }
        while (inFlight < concurrency && dirQueue.length > 0) {
          const nextDir = dirQueue.shift()!;
          inFlight++;
          void scanDir(nextDir)
            .catch((err) => {
              const rawMsg = err instanceof Error ? err.message : String(err);
              errors.push(
                `PROPFIND ${nextDir || "/"} error: ${redactRuleSecrets(rawMsg, rule, ctx.secrets)}`,
              );
            })
            .finally(() => {
              inFlight--;
              if (dirQueue.length === 0 && inFlight === 0) {
                resolve();
              } else {
                pump();
              }
            });
        }
        if (dirQueue.length === 0 && inFlight === 0) {
          resolve();
        }
      };
      pump();
    });

    const entries = Array.from(entriesByPath.values()).sort((a, b) =>
      a.relativePath.localeCompare(b.relativePath),
    );
    const complete =
      !ctx.isCancelled() && errors.length === 0 && scannedDirs > 0;

    return {
      entries,
      scannedDirs,
      complete,
      errors,
    };
  }
}

export const webDavProvider = new WebDavProvider();
