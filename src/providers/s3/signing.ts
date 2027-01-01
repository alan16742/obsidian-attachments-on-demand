import { AwsV4Signer } from "aws4fetch";
import type { SecretResolver } from "../../core/secrets";
import type { S3Rule } from "../../core/types";
import {
  resolveRequiredRuleSecret,
  resolveRuleSecret,
} from "../descriptors";
import {
  applyHeaders,
  getHeaderIgnoreCase,
  setHeaderIgnoreCase,
} from "../shared/http";
import type { PreparedRequest, PrepareRequestInput } from "../types";

export interface ResolvedS3Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export function resolveS3Credentials(
  rule: S3Rule,
  secrets: SecretResolver,
): ResolvedS3Credentials {
  const accessKeyId = rule.accessKeyId?.trim() ?? "";
  if (!accessKeyId) {
    throw new Error(
      "S3 rule is missing Access Key ID or Secret Access Key secret ID",
    );
  }
  return {
    accessKeyId,
    secretAccessKey: resolveRequiredRuleSecret(
      rule,
      "secretAccessKeySecretId",
      secrets,
    ),
    sessionToken: resolveRuleSecret(rule, "sessionTokenSecretId", secrets),
  };
}

export const EMPTY_PAYLOAD_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export async function computePayloadSha256Hex(
  body?: ArrayBuffer | Uint8Array,
): Promise<string> {
  if (!body || body.byteLength === 0) {
    return EMPTY_PAYLOAD_SHA256;
  }
  const hashBuf = await window.crypto.subtle.digest(
    "SHA-256",
    body as BufferSource,
  );
  const hashBytes = new Uint8Array(hashBuf);
  let hex = "";
  for (let i = 0; i < hashBytes.length; i++) {
    hex += hashBytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

const RESERVED_S3_CUSTOM_HEADERS = new Set([
  "authorization",
  "host",
  "x-amz-date",
  "x-amz-content-sha256",
  "x-amz-security-token",
]);

const CANONICAL_S3_HEADERS: Record<string, string> = {
  authorization: "Authorization",
  "content-md5": "Content-MD5",
  "x-amz-date": "X-Amz-Date",
  "x-amz-content-sha256": "X-Amz-Content-Sha256",
  "x-amz-security-token": "X-Amz-Security-Token",
  range: "Range",
};

export interface SignS3RequestOptions {
  /** Override signing timestamp in AWS ISO8601 basic format (YYYYMMDDTHHMMSSZ), e.g. for deterministic tests. */
  datetime?: string;
}

/**
 * Signs an S3 HTTP request using AWS SigV4 (via aws4fetch's AwsV4Signer).
 * Covers method, canonical URI & sorted query, host (incl. non-default port),
 * x-amz-date, x-amz-content-sha256, optional x-amz-security-token, Range, and any x-amz-* headers.
 */
export async function signS3Request(
  rule: S3Rule,
  request: PrepareRequestInput,
  secrets: SecretResolver,
  options: SignS3RequestOptions = {},
): Promise<PreparedRequest> {
  const { accessKeyId, secretAccessKey, sessionToken } = resolveS3Credentials(
    rule,
    secrets,
  );

  // Merge non-reserved custom headers first, then explicit request headers.
  const mergedHeaders = applyHeaders({}, rule.customHeaders, {
    skipEmptyValue: true,
    reservedLowerNames: RESERVED_S3_CUSTOM_HEADERS,
  });
  applyHeaders(mergedHeaders, request.headers);

  // Build the exact subset of headers signed by SigV4:
  // x-amz-content-sha256 (empty hash for GET/HEAD, real SHA-256 when body is provided),
  // Range (if present), and any x-amz-* headers.
  // Content-Type and transport/proxy headers remain unsigned so requestUrl normalization cannot break SigV4.
  const headersToSign: Record<string, string> = {
    "x-amz-content-sha256": await computePayloadSha256Hex(request.body),
  };

  const rangeHeader = getHeaderIgnoreCase(mergedHeaders, "range");
  if (rangeHeader) headersToSign["range"] = rangeHeader;

  const contentMd5Header = getHeaderIgnoreCase(mergedHeaders, "content-md5");
  if (contentMd5Header) headersToSign["content-md5"] = contentMd5Header;

  for (const [k, v] of Object.entries(mergedHeaders)) {
    const lower = k.toLowerCase();
    if (
      lower.startsWith("x-amz-") &&
      lower !== "x-amz-date" &&
      lower !== "x-amz-security-token" &&
      lower !== "x-amz-content-sha256"
    ) {
      headersToSign[lower] = v;
    }
  }

  const signer = new AwsV4Signer({
    method: request.method.toUpperCase(),
    url: request.url,
    headers: headersToSign,
    accessKeyId,
    secretAccessKey,
    sessionToken,
    service: "s3",
    region: rule.region?.trim() || "us-east-1",
    datetime: options.datetime,
    allHeaders: true,
  });

  const signed = await signer.sign();

  const finalHeaders: Record<string, string> = { ...mergedHeaders };
  signed.headers.forEach((value, key) => {
    setHeaderIgnoreCase(finalHeaders, CANONICAL_S3_HEADERS[key] ?? key, value);
  });

  return { url: signed.url.toString(), headers: finalHeaders };
}

export interface PresignS3GetOptions extends SignS3RequestOptions {
  /** Presigned URL validity in seconds (default: 86400 / 1 day). */
  expiresSeconds?: number;
}

/**
 * Generates an AWS SigV4 query-presigned GET URL (`X-Amz-SignedHeaders=host`).
 * Because only `host` is signed, browsers can freely send `Range` headers for media seeking.
 */
export async function signS3PresignedGetUrl(
  rule: S3Rule,
  url: string,
  secrets: SecretResolver,
  options: PresignS3GetOptions = {},
): Promise<string> {
  const { accessKeyId, secretAccessKey, sessionToken } = resolveS3Credentials(
    rule,
    secrets,
  );
  const expiresSeconds = Math.max(
    60,
    Math.min(604_800, Math.floor(options.expiresSeconds ?? 86_400)),
  );
  const targetUrl = new URL(url);
  targetUrl.searchParams.set("X-Amz-Expires", String(expiresSeconds));

  const signer = new AwsV4Signer({
    method: "GET",
    url: targetUrl.toString(),
    headers: {},
    accessKeyId,
    secretAccessKey,
    sessionToken,
    service: "s3",
    region: rule.region?.trim() || "us-east-1",
    datetime: options.datetime,
    signQuery: true,
    allHeaders: true,
  });

  const signed = await signer.sign();
  return signed.url.toString();
}
