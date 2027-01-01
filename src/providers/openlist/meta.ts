import {
  encodePathSegments,
  normalizeBaseUrl,
  trimSlashes,
} from "../../core/rules";
import type { OpenListRule } from "../../core/types";
import { t } from "../../i18n";
import {
  readString,
  readTrimmed,
  readUrl,
  trimTrailingSlashes,
  type ProviderMeta,
} from "../shared/descriptor";

export function normalizeOpenListPath(remotePath: string): string {
  const cleaned = trimSlashes(
    remotePath
      .trim()
      .replace(/\\/g, "/")
      .replace(/^(?:\.\/)+/, ""),
  );
  return cleaned ? `/${cleaned}` : "/";
}

export function buildOpenListFullPath(
  rule: OpenListRule,
  relativePath: string,
): string {
  const base = normalizeOpenListPath(rule.remotePath);
  const rel = trimSlashes(relativePath.replace(/\\/g, "/"));
  if (!rel) return base;
  return base === "/" ? `/${rel}` : `${base}/${rel}`;
}

export function buildOpenListObjectUrl(
  rule: OpenListRule,
  relativePath: string,
): string {
  const baseUrl = normalizeBaseUrl(rule.baseUrl);
  if (!baseUrl) return "";
  const fullPath = buildOpenListFullPath(rule, relativePath);
  const encoded = encodePathSegments(fullPath);
  return encoded ? `${baseUrl}/d/${encoded}` : `${baseUrl}/d/`;
}

export const openListMeta: ProviderMeta<OpenListRule> = {
  label: () => "OpenList",
  secretFields: [
    {
      key: "tokenSecretId",
      label: "OpenList API token",
      required: true,
    },
    {
      key: "passwordSecretId",
      label: "OpenList folder password",
      allowEmptyValue: true,
    },
  ],
  createDefault: (common) => ({
    ...common,
    provider: "openlist",
    baseUrl: "",
    remotePath: "/",
    tokenSecretId: "",
    passwordSecretId: "",
  }),
  sanitize: (raw, common) => ({
    ...common,
    provider: "openlist",
    baseUrl: readUrl(raw, "baseUrl"),
    remotePath: normalizeOpenListPath(readString(raw, "remotePath")),
    tokenSecretId: readTrimmed(raw, "tokenSecretId"),
    passwordSecretId: readTrimmed(raw, "passwordSecretId"),
  }),
  isValid: (rule) => Boolean(normalizeBaseUrl(rule.baseUrl)),
  fields: [
    {
      kind: "text",
      key: "baseUrl",
      name: () => t("settings.openlist.baseUrl.name"),
      desc: () => t("settings.openlist.baseUrl.desc"),
      placeholder: "https://openlist.example.com",
      transform: trimTrailingSlashes,
      fullWidth: true,
      mappingField: true,
      required: true,
      isInvalid: (r) => !normalizeBaseUrl(r.baseUrl),
    },
    {
      kind: "text",
      key: "remotePath",
      name: () => t("settings.openlist.remotePath.name"),
      desc: () => t("settings.openlist.remotePath.desc"),
      placeholder: "/assets",
      transform: normalizeOpenListPath,
      fullWidth: true,
      mappingField: true,
    },
    {
      kind: "secret",
      key: "tokenSecretId",
      name: () => t("settings.openlist.token.name"),
      desc: () => t("settings.openlist.token.desc"),
    },
    {
      kind: "secret",
      key: "passwordSecretId",
      name: () => t("settings.openlist.password.name"),
      desc: () => t("settings.openlist.password.desc"),
    },
  ],
};
