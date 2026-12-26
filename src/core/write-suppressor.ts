const DEFAULT_COOLDOWN_MS = 2_500;

/**
 * Tracks vault paths currently being written by the plugin itself (hydration,
 * placeholder creation, dehydration, collision rename) plus a short post-write
 * cooldown window to absorb asynchronous filesystem watcher events.
 */
export class InternalWriteSuppressor {
  private readonly activeCounts = new Map<string, number>();
  private readonly cooldownUntil = new Map<string, number>();
  private readonly defaultCooldownMs: number;

  constructor(defaultCooldownMs = DEFAULT_COOLDOWN_MS) {
    this.defaultCooldownMs = Math.max(0, defaultCooldownMs);
  }

  begin(path: string): void {
    this.activeCounts.set(path, (this.activeCounts.get(path) ?? 0) + 1);
  }

  end(path: string, cooldownMs = this.defaultCooldownMs): void {
    const next = (this.activeCounts.get(path) ?? 0) - 1;
    if (next <= 0) {
      this.activeCounts.delete(path);
    } else {
      this.activeCounts.set(path, next);
    }
    if (cooldownMs > 0) {
      this.suppress(path, cooldownMs);
    }
  }

  suppress(path: string, cooldownMs = this.defaultCooldownMs): void {
    const expiresAt = Date.now() + Math.max(0, cooldownMs);
    const existing = this.cooldownUntil.get(path) ?? 0;
    if (expiresAt > existing) {
      this.cooldownUntil.set(path, expiresAt);
    }
  }

  isSuppressed(path: string, now = Date.now()): boolean {
    if ((this.activeCounts.get(path) ?? 0) > 0) {
      return true;
    }
    const expiresAt = this.cooldownUntil.get(path);
    if (expiresAt === undefined) return false;
    if (now < expiresAt) return true;
    this.cooldownUntil.delete(path);
    return false;
  }

  async withSuppression<T>(
    path: string,
    fn: () => Promise<T>,
    cooldownMs = this.defaultCooldownMs,
  ): Promise<T> {
    this.begin(path);
    try {
      return await fn();
    } finally {
      this.end(path, cooldownMs);
    }
  }

  clear(): void {
    this.activeCounts.clear();
    this.cooldownUntil.clear();
  }
}

export function withOptionalSuppression<T>(
  suppressor: InternalWriteSuppressor | undefined,
  path: string,
  fn: () => Promise<T>,
): Promise<T> {
  return suppressor ? suppressor.withSuppression(path, fn) : fn();
}
