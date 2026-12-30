import type { App } from "obsidian";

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
  const map: ReadonlyMap<string, string> =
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
