import type { NonceStore } from "./types.js";

export interface MemoryNonceStoreOptions {
  /** Clock in milliseconds (Date.now by default). */
  now?: () => number;
  /** Hard cap on remembered nonces; the oldest are dropped first. Default 10000. */
  maxEntries?: number;
}

/**
 * Per-instance replay cache with TTL eviction. Good enough for serverless because a
 * token is also bound to one body and lives 60 seconds; pass a shared store
 * (DB / KV) as `config.nonceStore` for strict multi-instance protection.
 */
export function createMemoryNonceStore(options: MemoryNonceStoreOptions = {}): NonceStore & { size(): number } {
  const now = options.now ?? Date.now;
  const maxEntries = options.maxEntries ?? 10_000;
  /** jti -> expiry (ms). Insertion order doubles as age order. */
  const seen = new Map<string, number>();
  let lastSweep = 0;

  function sweep(t: number) {
    for (const [jti, expiresAt] of seen) {
      if (expiresAt <= t) seen.delete(jti);
    }
    lastSweep = t;
  }

  return {
    async checkAndRemember(jti: string, ttlSeconds: number): Promise<boolean> {
      const t = now();
      if (t - lastSweep >= 5_000 || seen.size >= maxEntries) sweep(t);

      const expiresAt = seen.get(jti);
      if (expiresAt !== undefined && expiresAt > t) return false;

      seen.delete(jti);
      seen.set(jti, t + Math.max(1, ttlSeconds) * 1000);
      while (seen.size > maxEntries) {
        const oldest = seen.keys().next().value;
        if (oldest === undefined) break;
        seen.delete(oldest);
      }
      return true;
    },
    size: () => seen.size,
  };
}
