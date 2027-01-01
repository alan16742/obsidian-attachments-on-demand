import { getHeaderIgnoreCase } from "../providers";
import { getLowerExtension } from "../core/rules";
import { getDirectLinkCategory } from "../core/settings";

const HTML_EXTENSIONS = new Set(["html", "htm", "xhtml"]);

export interface PayloadValidationResult {
  ok: boolean;
  reason?: string;
}

/**
 * Validates downloaded bytes before overwriting a 0-byte placeholder file so that
 * HTTP error pages, captive portals, or empty responses never corrupt it.
 */
export function validateDownloadPayload(
  status: number,
  headers: Record<string, string> | undefined,
  buffer: ArrayBuffer,
  filePath: string,
): PayloadValidationResult {
  if (status < 200 || status >= 300) {
    return { ok: false, reason: `Unexpected HTTP status ${status}` };
  }
  if (buffer.byteLength === 0) {
    return { ok: false, reason: "Empty response body (0 bytes)" };
  }

  const ext = getLowerExtension(filePath);
  const contentType = (getHeaderIgnoreCase(headers, "content-type") ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();

  if (
    !HTML_EXTENSIONS.has(ext) &&
    (contentType === "text/html" || contentType === "application/xhtml+xml")
  ) {
    return {
      ok: false,
      reason: `Rejected HTML response (${contentType}) for .${ext || "unknown"} file`,
    };
  }

  if (ext !== "svg" && getDirectLinkCategory(filePath) !== null) {
    const sampleLen = Math.min(buffer.byteLength, 256);
    const sampleText = new TextDecoder("utf-8", { fatal: false })
      .decode(new Uint8Array(buffer, 0, sampleLen))
      .replace(/^\uFEFF/, "")
      .trimStart()
      .slice(0, 64)
      .toLowerCase();
    if (
      sampleText.startsWith("<!doctype html") ||
      sampleText.startsWith("<html")
    ) {
      return {
        ok: false,
        reason: `Response body looks like HTML error page for .${ext} file`,
      };
    }
  }

  return { ok: true };
}
