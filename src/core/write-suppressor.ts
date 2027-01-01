const DEFAULT_COOLDOWN_MS = 2_500;
const DEFAULT_EXPECTED_STAT_TTL_MS = 15_000;

interface ExpectedFileStat {
  size: number;
  mtime?: number;
}

/**
 * Tracks vault paths currently being written by the plugin itself (hydration,
 * placeholder creation, dehydration, collision rename) plus either:
 * - an expected post-write `{ size, mtime }` fingerprint (absorbs delayed watcher
 *   echoes up to 15s while immediately letting real user edits through as soon as
 *   `liveStat` diverges), or
 * - a short fallback cooldown window when no stat fingerprint is available.
 */
export class InternalWriteSuppressor {
  private readonly activeCounts = new Map<string, number>();
  private readonly cooldownUntil = new Map<string, number>();
  private readonly expectedStats = new Map<
    string,
    ExpectedFileStat & { expiresAt: number }
  >();
  private readonly defaultCooldownMs: number;

  constructor(defaultCooldownMs = DEFAULT_COOLDOWN_MS) {
    this.defaultCooldownMs = Math.max(0, defaultCooldownMs);
  }

  begin(path: string): void {
    this.expectedStats.delete(path);
    this.activeCounts.set(path, (this.activeCounts.get(path) ?? 0) + 1);
  }

  end(
    path: string,
    cooldownMs = this.defaultCooldownMs,
    expectedStat?: ExpectedFileStat,
  ): void {
    const next = (this.activeCounts.get(path) ?? 0) - 1;
    if (next <= 0) {
      this.activeCounts.delete(path);
    } else {
      this.activeCounts.set(path, next);
    }
    if (expectedStat) {
      this.expectStat(path, expectedStat);
    }
    if (cooldownMs > 0) {
      this.suppress(path, cooldownMs);
    }
  }

  expectStat(
    path: string,
    stat: ExpectedFileStat,
    ttlMs = DEFAULT_EXPECTED_STAT_TTL_MS,
    now = Date.now(),
  ): void {
    this.expectedStats.set(path, {
      size: stat.size,
      mtime: stat.mtime,
      expiresAt: now + Math.max(0, ttlMs),
    });
  }

  suppress(
    path: string,
    cooldownMs = this.defaultCooldownMs,
    now = Date.now(),
  ): void {
    const expiresAt = now + Math.max(0, cooldownMs);
    const existing = this.cooldownUntil.get(path) ?? 0;
    if (expiresAt > existing) {
      this.cooldownUntil.set(path, expiresAt);
    }
  }

  isSuppressed(
    path: string,
    liveStat?: { size: number; mtime?: number },
    now = Date.now(),
  ): boolean {
    if ((this.activeCounts.get(path) ?? 0) > 0) {
      return true;
    }

    const expected = this.expectedStats.get(path);
    if (expected !== undefined) {
      if (now >= expected.expiresAt) {
        this.expectedStats.delete(path);
      } else if (liveStat !== undefined) {
        const matches =
          liveStat.size === expected.size &&
          (expected.mtime === undefined ||
            liveStat.mtime === undefined ||
            Math.round(liveStat.mtime) === Math.round(expected.mtime));
        if (matches) return true;
        // File already diverged from the plugin's write (e.g. fast user edit): lift suppression immediately.
        this.expectedStats.delete(path);
        this.cooldownUntil.delete(path);
        return false;
      }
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
    expectedStat?:
      ExpectedFileStat | ((result: T) => ExpectedFileStat | undefined),
  ): Promise<T> {
    this.begin(path);
    let resolvedExpected: ExpectedFileStat | undefined;
    try {
      const res = await fn();
      resolvedExpected =
        typeof expectedStat === "function" ? expectedStat(res) : expectedStat;
      return res;
    } finally {
      this.end(path, cooldownMs, resolvedExpected);
    }
  }

  clear(): void {
    this.activeCounts.clear();
    this.cooldownUntil.clear();
    this.expectedStats.clear();
  }
}

export function withOptionalSuppression<T>(
  suppressor: InternalWriteSuppressor | undefined,
  path: string,
  fn: () => Promise<T>,
  expectedStat?:
    ExpectedFileStat | ((result: T) => ExpectedFileStat | undefined),
): Promise<T> {
  return suppressor
    ? suppressor.withSuppression(path, fn, undefined, expectedStat)
    : fn();
}
