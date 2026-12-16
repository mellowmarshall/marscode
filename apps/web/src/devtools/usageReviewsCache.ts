/** Bounded client-side SWR cache for UsageReviewsPanel across tab switches and filter toggles. */
import type { ReviewStatsPayload } from "./devtoolsReviewStatsTypes";

const MAX_ENTRIES = 32;
const USAGE_REVIEWS_CACHE_TTL_MS = 60_000;

interface CachedReviewStats {
  readonly payload: ReviewStatsPayload;
  readonly fetchedAtMs: number;
}

const cache = new Map<string, CachedReviewStats>();

export function readUsageReviewsCache(key: string): ReviewStatsPayload | null {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.fetchedAtMs >= USAGE_REVIEWS_CACHE_TTL_MS) {
    cache.delete(key);
    return null;
  }
  return entry.payload;
}

export function writeUsageReviewsCache(key: string, payload: ReviewStatsPayload): void {
  if (cache.size >= MAX_ENTRIES && !cache.has(key)) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { payload, fetchedAtMs: Date.now() });
}

export function _resetUsageReviewsCacheForTests(): void {
  cache.clear();
}
