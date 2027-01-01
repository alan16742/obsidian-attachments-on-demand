import { areSafeRelativeSegments, errorMessage } from "../../core/rules";
import {
  asXmlArray,
  asXmlText,
  isXmlRecord,
  parseXmlRoot,
} from "../shared/xml";

export interface PropfindEntry {
  href: string;
  isCollection: boolean;
  contentLength?: number;
  etag?: string;
  lastModified?: string;
}

export function getWebDavParentDirs(relativePath: string): string[] {
  const segments = relativePath.split("/").filter(Boolean);
  if (segments.length <= 1) return [];
  const dirs: string[] = [];
  let current = "";
  for (let i = 0; i < segments.length - 1; i++) {
    current = current ? `${current}/${segments[i]}` : segments[i];
    dirs.push(current);
  }
  return dirs;
}

function isDavNamespace(uri: string): boolean {
  return uri === "" || uri.toLowerCase() === "dav:";
}

/**
 * Namespace-aware WebDAV PROPFIND multistatus XML parser powered by native `DOMParser`.
 * Fail-closed: throws on empty, malformed, HTML, or non-DAV multistatus payloads
 * so protocol/parse errors can never be mistaken for an empty remote directory.
 * Properly handles multiple <propstat> blocks (ignoring non-200 propstats), CDATA, and XML entities.
 */
export function parsePropfindXml(xmlText: string): PropfindEntry[] {
  if (!xmlText || !xmlText.trim()) {
    throw new Error("Empty WebDAV PROPFIND XML response");
  }

  let parsedRoot;
  try {
    parsedRoot = parseXmlRoot(xmlText, { namespaceFilter: isDavNamespace });
  } catch (err) {
    throw new Error(
      `Invalid WebDAV PROPFIND XML response: ${errorMessage(err)}`,
    );
  }

  if (
    parsedRoot.rootName !== "multistatus" ||
    !isDavNamespace(parsedRoot.rootUri)
  ) {
    throw new Error(
      `Invalid WebDAV PROPFIND XML response: unexpected root <${parsedRoot.rootName}>`,
    );
  }

  if (typeof parsedRoot.value === "string") {
    if (parsedRoot.value.trim() === "") {
      // Valid empty <D:multistatus xmlns:D="DAV:"/> with zero responses.
      return [];
    }
    throw new Error(
      "Invalid WebDAV PROPFIND XML response: unexpected text content in <multistatus>",
    );
  }

  const entries: PropfindEntry[] = [];
  for (const response of asXmlArray(parsedRoot.value.response)) {
    if (!isXmlRecord(response)) continue;

    const href = asXmlText(response.href)?.trim();
    if (!href) continue;

    const allPropstats = asXmlArray(response.propstat).filter(isXmlRecord);
    const okPropstats = allPropstats.filter((ps) => {
      const status = asXmlText(ps.status)?.trim();
      return !status || /\b200\b/.test(status);
    });
    const activePropstats = okPropstats.length > 0 ? okPropstats : allPropstats;

    let hasResourceType = false;
    let isCollection = false;
    let contentLength: number | undefined;
    let etag: string | undefined;
    let lastModified: string | undefined;

    for (const ps of activePropstats) {
      const prop = ps.prop;
      if (!isXmlRecord(prop)) continue;

      if ("resourcetype" in prop) {
        hasResourceType = true;
        if (
          isXmlRecord(prop.resourcetype) &&
          "collection" in prop.resourcetype
        ) {
          isCollection = true;
        }
      }

      if (contentLength === undefined && "getcontentlength" in prop) {
        const rawLen = asXmlText(prop.getcontentlength)?.trim();
        if (rawLen && /^\d+$/.test(rawLen)) {
          contentLength = Number(rawLen);
        }
      }

      if (etag === undefined && "getetag" in prop) {
        const rawEtag = asXmlText(prop.getetag)?.trim();
        if (rawEtag) etag = rawEtag;
      }

      if (lastModified === undefined && "getlastmodified" in prop) {
        const rawLastMod = asXmlText(prop.getlastmodified)?.trim();
        if (rawLastMod) lastModified = rawLastMod;
      }
    }

    if (!hasResourceType) {
      isCollection = href.endsWith("/");
    }

    const entry: PropfindEntry = { href, isCollection, contentLength };
    if (etag !== undefined) entry.etag = etag;
    if (lastModified !== undefined) entry.lastModified = lastModified;
    entries.push(entry);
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

  if (resolved.origin !== base.origin) return null;

  const baseSegs = decodePathnameSegments(base.pathname);
  const itemSegs = decodePathnameSegments(resolved.pathname);
  if (itemSegs.length < baseSegs.length) return null;
  for (let i = 0; i < baseSegs.length; i++) {
    if (itemSegs[i] !== baseSegs[i]) return null;
  }

  const relSegs = itemSegs.slice(baseSegs.length);
  return areSafeRelativeSegments(relSegs) ? relSegs.join("/") : null;
}
