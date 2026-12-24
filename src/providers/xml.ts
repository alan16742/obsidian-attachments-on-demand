export type XmlRecord = Record<string, unknown>;

export function isXmlRecord(value: unknown): value is XmlRecord {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export function asXmlArray<T>(value: T | T[] | undefined | null): T[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

export function asXmlText(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export interface ParseXmlOptions {
  /**
   * Optional predicate for non-root element namespace URIs.
   * Elements whose namespace URI returns false (and their descendants) are skipped,
   * preventing foreign-namespace extension tags from colliding with protocol elements.
   */
  namespaceFilter?: (uri: string) => boolean;
}

export interface ParsedXmlRoot {
  rootName: string;
  rootUri: string;
  value: XmlRecord | string;
}

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const CDATA_SECTION_NODE = 4;

function elementToValue(
  el: Element,
  namespaceFilter?: (uri: string) => boolean,
): XmlRecord | string {
  const children: XmlRecord = {};
  let hasChildren = false;
  let text = "";

  for (let node = el.firstChild; node !== null; node = node.nextSibling) {
    if (node.nodeType === ELEMENT_NODE) {
      const childEl = node as Element;
      const uri = childEl.namespaceURI ?? "";
      if (namespaceFilter && !namespaceFilter(uri)) {
        continue;
      }
      hasChildren = true;
      const name = childEl.localName.toLowerCase();
      const value = elementToValue(childEl, namespaceFilter);
      const existing = children[name];
      if (existing === undefined) {
        children[name] = value;
      } else if (Array.isArray(existing)) {
        existing.push(value);
      } else {
        children[name] = [existing, value];
      }
    } else if (
      node.nodeType === TEXT_NODE ||
      node.nodeType === CDATA_SECTION_NODE
    ) {
      text += node.nodeValue ?? "";
    }
  }

  return hasChildren ? children : text;
}

/**
 * Strictly parses XML using the runtime's native `DOMParser` (namespace-aware)
 * and returns the root element's local name, namespace URI, and normalized
 * child object or text.
 */
export function parseXmlRoot(
  xmlText: string,
  options: ParseXmlOptions = {},
): ParsedXmlRoot {
  if (!xmlText || !xmlText.trim()) {
    throw new Error("Empty XML response");
  }

  const doc = new DOMParser().parseFromString(xmlText, "application/xml");
  if (doc.getElementsByTagName("parsererror").length > 0) {
    throw new Error("Invalid XML response");
  }

  const root = doc.documentElement;
  if (!root || !root.localName) {
    throw new Error("Invalid XML response");
  }

  return {
    rootName: root.localName.toLowerCase(),
    rootUri: root.namespaceURI ?? "",
    value: elementToValue(root, options.namespaceFilter),
  };
}
