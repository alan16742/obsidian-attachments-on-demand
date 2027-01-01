import {
  normalizeBaseUrl,
  trimSlashes,
} from "../../core/rules";
import type { S3Rule } from "../../core/types";
import { t } from "../../i18n";
import {
  readString,
  readTrimmed,
  readUrl,
  trimTrailingSlashes,
  type ProviderMeta,
} from "../shared/descriptor";

export function encodeS3PathSegments(path: string): string {
  return path
    .split("/")
    .filter((seg) => seg.length > 0)
    .map((seg) =>
      encodeURIComponent(seg).replace(
        /[!'()*]/g,
        (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
      ),
    )
    .join("/");
}

function normalizeS3Bucket(bucket: string): string {
  return trimSlashes(bucket.trim());
}

export function normalizeS3Prefix(prefix: string): string {
  return trimSlashes(
    prefix
      .trim()
      .replace(/\\/g, "/")
      .replace(/^(?:\.\/)+/, ""),
  );
}

/**
 * Builds the bucket base URL for an S3 rule, supporting both path-style
 * (endpoint/bucket) and virtual-host style (bucket.endpoint).
 * Returns "" if endpoint or bucket is invalid.
 */
export function buildS3BucketBaseUrl(rule: S3Rule): string {
  const endpoint = normalizeBaseUrl(rule.endpoint);
  const bucket = normalizeS3Bucket(rule.bucket);
  if (!endpoint || !bucket || /[\\/\s?#]/.test(bucket)) {
    return "";
  }
  const parsed = new URL(endpoint);
  const basePath = parsed.pathname.replace(/\/+$/, "");
  if (rule.pathStyle) {
    return `${parsed.origin}${basePath}/${encodeS3PathSegments(bucket)}`;
  }
  // Virtual-host style cannot prepend subdomain to IPv6 bracket literals or bucket with ':'
  if (parsed.hostname.startsWith("[") || bucket.includes(":")) {
    return "";
  }
  return `${parsed.protocol}//${bucket}.${parsed.host}${basePath}`;
}

export function buildS3ObjectUrl(rule: S3Rule, relativePath: string): string {
  const bucketBase = buildS3BucketBaseUrl(rule);
  if (!bucketBase) return "";
  const prefix = normalizeS3Prefix(rule.prefix);
  const key = prefix ? `${prefix}/${relativePath}` : relativePath;
  return `${bucketBase}/${encodeS3PathSegments(key)}`;
}

export const s3Meta: ProviderMeta<S3Rule> = {
  label: () => "S3",
  secretFields: [
    {
      key: "secretAccessKeySecretId",
      label: "S3 Secret Access Key",
      required: true,
    },
    {
      key: "sessionTokenSecretId",
      label: "S3 Session Token",
    },
  ],
  extraRedactValues: (rule) => {
    const ak = rule.accessKeyId.trim();
    return ak ? [ak] : [];
  },
  createDefault: (common) => ({
    ...common,
    provider: "s3",
    endpoint: "",
    region: "us-east-1",
    bucket: "",
    prefix: "",
    accessKeyId: "",
    secretAccessKeySecretId: "",
    sessionTokenSecretId: "",
    pathStyle: true,
  }),
  sanitize: (raw, common) => ({
    ...common,
    provider: "s3",
    endpoint: readUrl(raw, "endpoint"),
    region: readTrimmed(raw, "region", "us-east-1"),
    bucket: normalizeS3Bucket(readString(raw, "bucket")),
    prefix: normalizeS3Prefix(readString(raw, "prefix")),
    accessKeyId: readTrimmed(raw, "accessKeyId"),
    secretAccessKeySecretId: readTrimmed(raw, "secretAccessKeySecretId"),
    sessionTokenSecretId: readTrimmed(raw, "sessionTokenSecretId"),
    pathStyle: typeof raw.pathStyle === "boolean" ? raw.pathStyle : true,
  }),
  isValid: (rule) =>
    Boolean(buildS3BucketBaseUrl(rule)) && Boolean(rule.accessKeyId.trim()),
  fields: [
    {
      kind: "text",
      key: "endpoint",
      name: () => t("settings.s3.endpoint.name"),
      placeholder: "https://s3.us-east-1.amazonaws.com",
      transform: trimTrailingSlashes,
      fullWidth: true,
      mappingField: true,
      required: true,
      isInvalid: (r) => !normalizeBaseUrl(r.endpoint),
    },
    {
      kind: "text",
      key: "region",
      name: () => t("settings.s3.region.name"),
      desc: () => t("settings.s3.region.desc"),
      placeholder: "us-east-1",
    },
    {
      kind: "text",
      key: "bucket",
      name: () => t("settings.s3.bucket.name"),
      placeholder: "my-attachments",
      transform: normalizeS3Bucket,
      mappingField: true,
      required: true,
      isInvalid: (r) =>
        !r.bucket.trim() ||
        (Boolean(normalizeBaseUrl(r.endpoint)) && !buildS3BucketBaseUrl(r)),
    },
    {
      kind: "text",
      key: "prefix",
      name: () => t("settings.s3.prefix.name"),
      desc: () => t("settings.s3.prefix.desc"),
      placeholder: "assets",
      transform: normalizeS3Prefix,
      mappingField: true,
    },
    {
      kind: "text",
      key: "accessKeyId",
      name: () => t("settings.s3.accessKeyId.name"),
      desc: () => t("settings.s3.accessKeyId.desc"),
      placeholder: "AKIA...",
      required: true,
      isInvalid: (r) => !r.accessKeyId.trim(),
    },
    {
      kind: "secret",
      key: "secretAccessKeySecretId",
      name: () => t("settings.s3.secretAccessKey.name"),
      desc: () => t("settings.s3.secretAccessKey.desc"),
    },
    {
      kind: "secret",
      key: "sessionTokenSecretId",
      name: () => t("settings.s3.sessionToken.name"),
      desc: () => t("settings.s3.sessionToken.desc"),
    },
    {
      kind: "toggle",
      key: "pathStyle",
      name: () => t("settings.s3.pathStyle.name"),
      desc: () => t("settings.s3.pathStyle.desc"),
    },
  ],
};
