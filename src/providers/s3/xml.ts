import {
  asXmlArray,
  asXmlText,
  isXmlRecord,
  parseXmlRoot,
} from "../shared/xml";

function escapeXmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function parseS3XmlRoot(
  xmlText: string,
  expectedRoot: string,
  label: string,
): Record<string, unknown> | null {
  if (!xmlText || !xmlText.trim()) {
    throw new Error(`Empty S3 ${label} XML response`);
  }

  let parsedRoot;
  try {
    parsedRoot = parseXmlRoot(xmlText);
  } catch {
    throw new Error(`Invalid S3 ${label} XML response`);
  }

  if (parsedRoot.rootName === "error") {
    const code = isXmlRecord(parsedRoot.value)
      ? asXmlText(parsedRoot.value.code)?.trim() || "Unknown"
      : "Unknown";
    throw new Error(`S3 error response: ${code}`);
  }

  if (parsedRoot.rootName !== expectedRoot) {
    throw new Error(`Invalid S3 ${label} XML response`);
  }

  if (typeof parsedRoot.value === "string") {
    if (parsedRoot.value.trim() === "") return null;
    throw new Error(`Invalid S3 ${label} XML response`);
  }

  return parsedRoot.value;
}

export function parseInitiateMultipartUploadId(xmlText: string): string {
  const { rootName, value } = parseXmlRoot(xmlText);
  if (
    (rootName !== "initiatemultipartuploadresult" &&
      rootName !== "initiatemultipartupload") ||
    !isXmlRecord(value)
  ) {
    throw new Error("Invalid S3 InitiateMultipartUpload response");
  }
  const uploadId = asXmlText(value.uploadid)?.trim();
  if (!uploadId) {
    throw new Error("Missing UploadId in S3 InitiateMultipartUpload response");
  }
  return uploadId;
}

export function buildCompleteMultipartUploadXml(
  parts: Array<{ partNumber: number; etag: string }>,
): string {
  const items = parts
    .map(
      (part) =>
        `<Part><PartNumber>${part.partNumber}</PartNumber><ETag>${escapeXmlText(part.etag)}</ETag></Part>`,
    )
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${items}</CompleteMultipartUpload>`;
}

export function parseCompleteMultipartUploadResult(xmlText: string): {
  etag?: string;
  error?: string;
} {
  const { rootName, value } = parseXmlRoot(xmlText);
  if (rootName === "error") {
    if (isXmlRecord(value)) {
      const code = asXmlText(value.code)?.trim() ?? "Error";
      const msg = asXmlText(value.message)?.trim() ?? "";
      return { error: msg ? `${code}: ${msg}` : code };
    }
    return { error: asXmlText(value)?.trim() || "Error" };
  }
  if (
    (rootName === "completemultipartuploadresult" ||
      rootName === "completemultipartupload") &&
    isXmlRecord(value)
  ) {
    return { etag: asXmlText(value.etag)?.trim() || undefined };
  }
  throw new Error("Invalid S3 CompleteMultipartUpload XML response");
}

export function buildS3DeleteObjectsXml(keys: string[]): string {
  const objects = keys
    .map((key) => `<Object><Key>${escapeXmlText(key)}</Key></Object>`)
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?><Delete xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Quiet>false</Quiet>${objects}</Delete>`;
}

interface ParsedS3DeleteResult {
  deletedKeys: string[];
  errors: Array<{ key: string; code: string; message: string }>;
}

/**
 * Strictly parses an S3 DeleteObjects `<DeleteResult>` XML response.
 * Throws on malformed/non-DeleteResult XML or top-level S3 `<Error>` payloads.
 */
export function parseDeleteObjectsXml(xmlText: string): ParsedS3DeleteResult {
  const root = parseS3XmlRoot(xmlText, "deleteresult", "DeleteObjects");
  if (!root) return { deletedKeys: [], errors: [] };

  const deletedKeys: string[] = [];
  for (const item of asXmlArray(root.deleted)) {
    if (!isXmlRecord(item)) continue;
    const key = asXmlText(item.key);
    if (key) deletedKeys.push(key);
  }

  const errors: Array<{ key: string; code: string; message: string }> = [];
  for (const item of asXmlArray(root.error)) {
    if (!isXmlRecord(item)) continue;
    const key = asXmlText(item.key) ?? "";
    const code = asXmlText(item.code)?.trim() || "Error";
    const message = asXmlText(item.message)?.trim() || code;
    errors.push({ key, code, message });
  }

  return { deletedKeys, errors };
}

interface S3ObjectEntry {
  key: string;
  size?: number;
  etag?: string;
  lastModified?: string;
}

export interface ListObjectsV2Page {
  objects: S3ObjectEntry[];
  isTruncated: boolean;
  nextContinuationToken?: string;
}

function decodeS3UrlEncoding(value: string): string {
  const plusAsSpace = value.replace(/\+/g, " ");
  try {
    return decodeURIComponent(plusAsSpace);
  } catch {
    return plusAsSpace;
  }
}

/**
 * Namespace-aware parser for S3 ListObjectsV2 XML responses powered by native `DOMParser`.
 * Throws on non-ListBucketResult, truncated/malformed XML, or S3 <Error> payloads.
 */
export function parseListObjectsV2Xml(xmlText: string): ListObjectsV2Page {
  const root = parseS3XmlRoot(xmlText, "listbucketresult", "ListObjectsV2");
  if (!root) return { objects: [], isTruncated: false };

  const isUrlEncoded =
    asXmlText(root.encodingtype)?.trim().toLowerCase() === "url";
  const decodeValue = (raw: string): string =>
    isUrlEncoded ? decodeS3UrlEncoding(raw) : raw;

  const isTruncated =
    asXmlText(root.istruncated)?.trim().toLowerCase() === "true";
  // Per S3 ListObjectsV2 spec, EncodingType=url never applies to NextContinuationToken.
  const nextContinuationToken =
    asXmlText(root.nextcontinuationtoken)?.trim() || undefined;

  const objects: S3ObjectEntry[] = [];
  for (const item of asXmlArray(root.contents)) {
    if (!isXmlRecord(item)) continue;

    // Do not trim leading/trailing spaces inside S3 keys; they are valid key characters.
    const rawKey = asXmlText(item.key);
    if (!rawKey) continue;
    const key = decodeValue(rawKey);
    if (!key) continue;

    const rawSize = asXmlText(item.size)?.trim();
    const size = rawSize && /^\d+$/.test(rawSize) ? Number(rawSize) : undefined;
    const etag = asXmlText(item.etag)?.trim() || undefined;
    const lastModified = asXmlText(item.lastmodified)?.trim() || undefined;
    objects.push({ key, size, etag, lastModified });
  }

  return {
    objects,
    isTruncated,
    nextContinuationToken: nextContinuationToken || undefined,
  };
}
