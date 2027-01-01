import { normalizeBaseUrl } from "../../core/rules";
import type { FolderRule } from "../../core/types";

export interface BaseRuleFields {
  id: string;
  localFolder: string;
  enabled: boolean;
  customHeaders: Record<string, string>;
}

export interface RuleSecretFieldSpec<R extends FolderRule> {
  key: keyof R & `${string}SecretId`;
  label: string;
  required?: boolean;
  /** When true, an empty string ("") stored in SecretStorage is valid (only null fails). */
  allowEmptyValue?: boolean;
  /** Optional predicate; when false, the secret field is skipped by validation. */
  when?: (rule: R) => boolean;
}

type StringKeyOf<R extends FolderRule> = {
  [P in keyof R]: R[P] extends string | undefined ? P : never;
}[keyof R];

type BooleanKeyOf<R extends FolderRule> = {
  [P in keyof R]: R[P] extends boolean ? P : never;
}[keyof R];

export type RuleFieldSpec<R extends FolderRule> =
  | {
      kind: "text";
      key: StringKeyOf<R>;
      name: () => string;
      desc?: () => string;
      placeholder: string;
      transform?: (val: string) => string;
      fullWidth?: boolean;
      mappingField?: boolean;
      required?: boolean;
      cls?: string;
      onBlur?: (val: string) => void;
      isInvalid?: (rule: R) => boolean;
      when?: (rule: R) => boolean;
    }
  | {
      kind: "secret";
      key: StringKeyOf<R> & `${string}SecretId`;
      name: () => string;
      desc: () => string;
      isInvalid?: (rule: R) => boolean;
      when?: (rule: R) => boolean;
    }
  | {
      kind: "toggle";
      key: BooleanKeyOf<R>;
      name: () => string;
      desc?: () => string;
      redisplay?: boolean;
      when?: (rule: R) => boolean;
    };

/**
 * Single cohesive metadata descriptor per storage provider.
 * Keeps defaults, sanitization, validation, secret declarations, and UI form fields
 * co-located inside `src/providers/<name>/meta.ts` without importing HTTP/SDK code.
 */
export interface ProviderMeta<R extends FolderRule = FolderRule> {
  label: () => string;
  secretFields: ReadonlyArray<RuleSecretFieldSpec<R>>;
  /** Optional non-SecretStorage values (e.g. S3 accessKeyId) to redact from logs/errors. */
  extraRedactValues?: (rule: R) => string[];
  createDefault(common: BaseRuleFields): R;
  sanitize(raw: Record<string, unknown>, common: BaseRuleFields): R;
  isValid(rule: R): boolean;
  fields: ReadonlyArray<RuleFieldSpec<R>>;
}

export function trimTrailingSlashes(val: string): string {
  return val.trim().replace(/\/+$/, "");
}

export function readString(raw: Record<string, unknown>, key: string): string {
  return typeof raw[key] === "string" ? raw[key] : "";
}

export function readTrimmed(
  raw: Record<string, unknown>,
  key: string,
  fallback = "",
): string {
  return typeof raw[key] === "string" ? raw[key].trim() : fallback;
}

export function readUrl(raw: Record<string, unknown>, key: string): string {
  const trimmed = readTrimmed(raw, key);
  return normalizeBaseUrl(trimmed) || trimmed;
}
