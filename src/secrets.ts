import type { App } from "obsidian";
import type { FolderRule, S3Rule, WebDavRule } from "./types";

export interface SecretResolver {
  getSecret(id: string): string | null;
}

export function createObsidianSecretResolver(app: App): SecretResolver {
  return {
    getSecret(id: string): string | null {
      const trimmed = id.trim();
      if (!trimmed) return null;
      return app.secretStorage.getSecret(trimmed);
    },
  };
}

export function createMapSecretResolver(
  secrets: Record<string, string> | ReadonlyMap<string, string>,
): SecretResolver {
  const map =
    secrets instanceof Map ? secrets : new Map(Object.entries(secrets));
  return {
    getSecret(id: string): string | null {
      const trimmed = id.trim();
      if (!trimmed) return null;
      return map.get(trimmed) ?? null;
    },
  };
}

export const EMPTY_SECRET_RESOLVER: SecretResolver = {
  getSecret: () => null,
};

export function resolveWebDavPassword(
  rule: WebDavRule,
  secrets: SecretResolver,
): string {
  const secretId = rule.passwordSecretId?.trim() ?? "";
  if (!secretId) return "";
  const value = secrets.getSecret(secretId);
  if (value === null) {
    throw new Error(
      `WebDAV password secret "${secretId}" was not found in Obsidian SecretStorage`,
    );
  }
  return value;
}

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
  const secretKeyId = rule.secretAccessKeySecretId?.trim() ?? "";
  if (!accessKeyId || !secretKeyId) {
    throw new Error(
      "S3 rule is missing Access Key ID or Secret Access Key secret ID",
    );
  }
  const secretAccessKey = secrets.getSecret(secretKeyId);
  if (!secretAccessKey) {
    throw new Error(
      `S3 Secret Access Key "${secretKeyId}" was not found in Obsidian SecretStorage`,
    );
  }

  const sessionTokenId = rule.sessionTokenSecretId?.trim() ?? "";
  let sessionToken: string | undefined;
  if (sessionTokenId) {
    const resolvedToken = secrets.getSecret(sessionTokenId);
    if (!resolvedToken) {
      throw new Error(
        `S3 Session Token "${sessionTokenId}" was not found in Obsidian SecretStorage`,
      );
    }
    sessionToken = resolvedToken;
  }

  return {
    accessKeyId,
    secretAccessKey,
    sessionToken,
  };
}

export function collectRuleSecretValues(
  rule: FolderRule,
  secrets?: SecretResolver,
): string[] {
  const values: string[] = [];
  if (rule.provider === "s3") {
    if (rule.accessKeyId) values.push(rule.accessKeyId);
    if (secrets) {
      const secretKey = rule.secretAccessKeySecretId
        ? secrets.getSecret(rule.secretAccessKeySecretId)
        : null;
      if (secretKey) values.push(secretKey);
      const token = rule.sessionTokenSecretId
        ? secrets.getSecret(rule.sessionTokenSecretId)
        : null;
      if (token) values.push(token);
    }
  } else if (secrets && rule.passwordSecretId) {
    const pw = secrets.getSecret(rule.passwordSecretId);
    if (pw) values.push(pw);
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
    if (secret && secret.length > 0) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}
