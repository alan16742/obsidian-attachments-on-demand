import type { SecretResolver } from "../core/secrets";
import type { FolderRule, RemoteProviderId } from "../core/types";
import { openListMeta } from "./openlist/meta";
import { s3Meta } from "./s3/meta";
import type { ProviderMeta, RuleSecretFieldSpec } from "./shared/descriptor";
import { webDavMeta } from "./webdav/meta";

/**
 * Single source of truth for all provider metadata descriptors.
 * To add a new storage provider, create `src/providers/<name>/meta.ts` + `index.ts`
 * and register it here and in `src/providers/index.ts`.
 */
export const PROVIDER_DESCRIPTORS: {
  [P in RemoteProviderId]: ProviderMeta<Extract<FolderRule, { provider: P }>>;
} = {
  webdav: webDavMeta,
  s3: s3Meta,
  openlist: openListMeta,
};

export function isSupportedProviderId(value: unknown): value is RemoteProviderId {
  return (
    typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(PROVIDER_DESCRIPTORS, value)
  );
}

export function getProviderDescriptor<R extends FolderRule>(
  rule: R,
): ProviderMeta<R> {
  return PROVIDER_DESCRIPTORS[rule.provider] as unknown as ProviderMeta<R>;
}

function getSecretIdValue<R extends FolderRule>(
  rule: R,
  key: keyof R & `${string}SecretId`,
): string {
  const raw = rule[key];
  return typeof raw === "string" ? raw.trim() : "";
}

function getSecretSpec<R extends FolderRule>(
  rule: R,
  key: keyof R & `${string}SecretId`,
): RuleSecretFieldSpec<R> | undefined {
  return getProviderDescriptor(rule).secretFields.find((f) => f.key === key);
}

/**
 * Resolves a single SecretStorage-backed field on any `FolderRule` using its
 * declarative spec in the provider's `meta.ts`.
 */
export function resolveRuleSecret<R extends FolderRule>(
  rule: R,
  key: keyof R & `${string}SecretId`,
  secrets: SecretResolver,
): string | undefined {
  const spec = getSecretSpec(rule, key);
  const label = spec?.label ?? key;
  const id = getSecretIdValue(rule, key);
  if (!id) {
    if (spec?.required) {
      throw new Error(`Missing ${label} secret ID`);
    }
    return undefined;
  }
  const value = secrets.getSecret(id);
  const missing = spec?.allowEmptyValue ? value === null : !value;
  if (missing) {
    throw new Error(
      `${label} secret "${id}" was not found in Obsidian SecretStorage`,
    );
  }
  return value!;
}

/**
 * Resolves a required SecretStorage-backed field on any `FolderRule`,
 * throwing if either the secret ID or its stored value is missing/empty.
 */
export function resolveRequiredRuleSecret<R extends FolderRule>(
  rule: R,
  key: keyof R & `${string}SecretId`,
  secrets: SecretResolver,
): string {
  const spec = getSecretSpec(rule, key);
  const value = resolveRuleSecret(rule, key, secrets);
  if (value === undefined || (!spec?.allowEmptyValue && !value)) {
    throw new Error(`Missing ${spec?.label ?? key} secret ID`);
  }
  return value;
}

/**
 * Checks whether a single SecretStorage-backed field on `rule` is invalid
 * (required but unset, or set to an ID that is missing/empty in SecretStorage).
 */
export function isRuleSecretMissing<R extends FolderRule>(
  rule: R,
  key: keyof R & `${string}SecretId`,
  secrets: SecretResolver,
): boolean {
  const spec = getSecretSpec(rule, key);
  if (!spec || (spec.when && !spec.when(rule))) return false;
  const id = getSecretIdValue(rule, key);
  if (!id) return Boolean(spec.required);
  const value = secrets.getSecret(id);
  return spec.allowEmptyValue ? value === null : !value;
}

/**
 * Returns true if any active SecretStorage-backed field on `rule` is invalid.
 */
export function hasMissingRuleSecrets(
  rule: FolderRule,
  secrets: SecretResolver,
): boolean {
  return getProviderDescriptor(rule).secretFields.some((spec) =>
    isRuleSecretMissing(rule, spec.key, secrets),
  );
}

export function collectRuleSecretValues(
  rule: FolderRule,
  secrets?: SecretResolver,
): string[] {
  const desc = getProviderDescriptor(rule);
  const values: string[] = desc.extraRedactValues
    ? [...desc.extraRedactValues(rule)]
    : [];
  if (secrets) {
    for (const spec of desc.secretFields) {
      const id = getSecretIdValue(rule, spec.key);
      if (!id) continue;
      const value = secrets.getSecret(id);
      if (value) values.push(value);
    }
  }
  return values;
}

/**
 * Redacts any credentials from a rule that might accidentally appear in error messages.
 */
export function redactRuleSecrets(
  message: string,
  rule: FolderRule,
  secrets?: SecretResolver,
): string {
  let out = message;
  for (const secret of collectRuleSecretValues(rule, secrets)) {
    out = out.split(secret).join("[REDACTED]");
  }
  return out;
}
