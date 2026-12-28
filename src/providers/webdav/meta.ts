import { normalizeBaseUrl } from "../../core/rules";
import type { WebDavRule } from "../../core/types";
import { t } from "../../i18n";
import {
  readString,
  readTrimmed,
  readUrl,
  type ProviderMeta,
} from "../shared/descriptor";

const missingBasicAuth = (r: WebDavRule): boolean =>
  !r.username?.trim() && !r.passwordSecretId?.trim();

export const webDavMeta: ProviderMeta<WebDavRule> = {
  id: "webdav",
  tag: "[WebDAV]",
  label: () => "WebDAV",
  secretFields: [
    {
      key: "passwordSecretId",
      label: "WebDAV password",
      allowEmptyValue: true,
      when: (r) => r.useBasicAuth,
    },
  ],
  createDefault: (common) => ({
    ...common,
    provider: "webdav",
    remoteBaseUrl: "",
    useBasicAuth: false,
    username: "",
    passwordSecretId: "",
  }),
  sanitize: (raw, common) => ({
    ...common,
    provider: "webdav",
    remoteBaseUrl: readUrl(raw, "remoteBaseUrl"),
    useBasicAuth: Boolean(raw.useBasicAuth),
    username: readString(raw, "username"),
    passwordSecretId: readTrimmed(raw, "passwordSecretId"),
  }),
  isValid: (rule) =>
    Boolean(normalizeBaseUrl(rule.remoteBaseUrl)) &&
    (!rule.useBasicAuth || !missingBasicAuth(rule)),
  fields: [
    {
      kind: "text",
      key: "remoteBaseUrl",
      name: () => t("settings.webdav.remoteBaseUrl.name"),
      desc: () => t("settings.webdav.remoteBaseUrl.desc"),
      placeholder: "https://example.com/assets",
      transform: (v) => v.trim().replace(/\/+$/, ""),
      fullWidth: true,
      mappingField: true,
      required: true,
      isInvalid: (r) => !normalizeBaseUrl(r.remoteBaseUrl),
    },
    {
      kind: "toggle",
      key: "useBasicAuth",
      name: () => t("settings.webdav.useBasicAuth.name"),
      desc: () => t("settings.webdav.useBasicAuth.desc"),
      redisplay: true,
    },
    {
      kind: "text",
      key: "username",
      name: () => t("settings.webdav.username.name"),
      placeholder: "username",
      transform: (v) => v,
      when: (r) => r.useBasicAuth,
      isInvalid: missingBasicAuth,
    },
    {
      kind: "secret",
      key: "passwordSecretId",
      name: () => t("settings.webdav.password.name"),
      desc: () => t("settings.webdav.password.desc"),
      when: (r) => r.useBasicAuth,
      isInvalid: missingBasicAuth,
    },
  ],
};
