const LOADING_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="96" viewBox="0 0 160 96">
  <rect width="160" height="96" rx="8" fill="#888888" fill-opacity="0.14"/>
  <circle cx="80" cy="40" r="11" fill="none" stroke="#888888" stroke-opacity="0.65" stroke-width="2.5" stroke-dasharray="44 24"/>
  <text x="80" y="72" text-anchor="middle" font-family="sans-serif" font-size="11" fill="#888888" fill-opacity="0.85">Loading...</text>
</svg>`;

const ERROR_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="180" height="96" viewBox="0 0 180 96">
  <rect width="180" height="96" rx="8" fill="#cc4444" fill-opacity="0.12" stroke="#cc4444" stroke-opacity="0.35"/>
  <text x="90" y="44" text-anchor="middle" font-family="sans-serif" font-size="12" font-weight="600" fill="#cc4444">Hydration failed</text>
  <text x="90" y="66" text-anchor="middle" font-family="sans-serif" font-size="10" fill="#888888">Retry later or check network</text>
</svg>`;

export class SentinelRegistry {
  private pathToSentinel = new Map<string, string>();
  private resolvedMap = new Map<string, string>();
  private errorSvgUrl: string | null = null;
  private revokeTimers = new Set<ReturnType<typeof setTimeout>>();

  getOrCreateLoadingSentinel(filePath: string): string {
    const existing = this.pathToSentinel.get(filePath);
    if (existing) return existing;

    const blob = new Blob([LOADING_SVG], { type: "image/svg+xml" });
    const url = URL.createObjectURL(blob);
    this.pathToSentinel.set(filePath, url);
    return url;
  }

  getErrorSentinel(): string {
    if (!this.errorSvgUrl) {
      this.errorSvgUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(ERROR_SVG)}`;
    }
    return this.errorSvgUrl;
  }

  markResolved(
    filePath: string,
    sentinelUrl: string,
    newUrl: string,
    graceMs = 15_000,
  ): void {
    if (this.pathToSentinel.get(filePath) === sentinelUrl) {
      this.pathToSentinel.delete(filePath);
    }
    this.resolvedMap.set(sentinelUrl, newUrl);

    const timer = setTimeout(() => {
      this.revokeTimers.delete(timer);
      this.resolvedMap.delete(sentinelUrl);
      if (sentinelUrl.startsWith("blob:")) {
        URL.revokeObjectURL(sentinelUrl);
      }
    }, graceMs);
    this.revokeTimers.add(timer);
  }

  markFailed(filePath: string, sentinelUrl: string): string {
    const errUrl = this.getErrorSentinel();
    this.markResolved(filePath, sentinelUrl, errUrl, 10_000);
    return errUrl;
  }

  getActiveResolvedPairs(): Array<[string, string]> {
    return Array.from(this.resolvedMap.entries());
  }

  destroy(): void {
    for (const timer of this.revokeTimers) {
      clearTimeout(timer);
    }
    this.revokeTimers.clear();

    for (const url of this.pathToSentinel.values()) {
      if (url.startsWith("blob:")) {
        URL.revokeObjectURL(url);
      }
    }
    this.pathToSentinel.clear();

    for (const url of this.resolvedMap.keys()) {
      if (url.startsWith("blob:")) {
        URL.revokeObjectURL(url);
      }
    }
    this.resolvedMap.clear();
  }
}
