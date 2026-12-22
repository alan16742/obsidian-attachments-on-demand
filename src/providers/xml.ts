import { SaxesParser } from "saxes";

export type XmlRecord = Record<string, unknown>;

export function isXmlRecord(value: unknown): value is XmlRecord {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export function asXmlArray<T>(value: T | T[] | undefined | null): T[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

export function asXmlText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return undefined;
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

interface ElementFrame {
  name: string;
  uri: string;
  children: XmlRecord;
  hasChildren: boolean;
  text: string;
}

/**
 * Strictly parses XML in a single pass via `saxes` (namespace-aware) and returns
 * the root element's local name, namespace URI, and normalized child object or text.
 */
export function parseXmlRoot(
  xmlText: string,
  options: ParseXmlOptions = {},
): ParsedXmlRoot {
  if (!xmlText || !xmlText.trim()) {
    throw new Error("Empty XML response");
  }

  const root: ElementFrame = {
    name: "",
    uri: "",
    children: {},
    hasChildren: false,
    text: "",
  };
  const stack: ElementFrame[] = [root];
  let rootName = "";
  let rootUri = "";
  let rootValue: XmlRecord | string | undefined;
  let rootCount = 0;
  let skipDepth = 0;
  let parseError: Error | null = null;

  const parser = new SaxesParser({ xmlns: true });

  parser.on("error", (err) => {
    if (!parseError) {
      parseError = err;
    }
  });

  parser.on("opentag", (tag) => {
    if (skipDepth > 0) {
      skipDepth++;
      return;
    }

    const isRoot = stack.length === 1;
    const localName = tag.local.toLowerCase();
    const uri = tag.uri ?? "";

    if (!isRoot && options.namespaceFilter && !options.namespaceFilter(uri)) {
      skipDepth = 1;
      return;
    }

    stack.push({
      name: localName,
      uri,
      children: {},
      hasChildren: false,
      text: "",
    });
  });

  parser.on("text", (text) => {
    if (skipDepth === 0 && stack.length > 1) {
      stack[stack.length - 1].text += text;
    }
  });

  parser.on("cdata", (cdata) => {
    if (skipDepth === 0 && stack.length > 1) {
      stack[stack.length - 1].text += cdata;
    }
  });

  parser.on("closetag", () => {
    if (skipDepth > 0) {
      skipDepth--;
      return;
    }

    const frame = stack.pop();
    if (!frame || stack.length === 0) return;

    const parent = stack[stack.length - 1];
    parent.hasChildren = true;
    const value: XmlRecord | string = frame.hasChildren
      ? frame.children
      : frame.text;

    if (stack.length === 1) {
      rootCount++;
      rootName = frame.name;
      rootUri = frame.uri;
      rootValue = value;
      return;
    }

    const existing = parent.children[frame.name];
    if (existing === undefined) {
      parent.children[frame.name] = value;
    } else if (Array.isArray(existing)) {
      existing.push(value);
    } else {
      parent.children[frame.name] = [existing, value];
    }
  });

  parser.write(xmlText).close();

  if (parseError) {
    throw parseError;
  }
  if (
    skipDepth !== 0 ||
    stack.length !== 1 ||
    rootCount !== 1 ||
    !rootName ||
    rootValue === undefined
  ) {
    throw new Error("Invalid XML response");
  }

  return {
    rootName,
    rootUri,
    value: rootValue,
  };
}

/**
 * Strictly parses XML in a single pass via `saxes` into a namespace-aware,
 * lowercase-keyed plain object, preserving text whitespace and handling entities,
 * CDATA, comments, and unclosed/malformed tag validation.
 */
export function parseXmlDocument(
  xmlText: string,
  options: ParseXmlOptions = {},
): XmlRecord {
  const parsed = parseXmlRoot(xmlText, options);
  return { [parsed.rootName]: parsed.value };
}
