/** Bounded client-side SWR cache for UsageReviewsPanel across tab switches and filter toggles. */
import type { ReviewStatsPayload } from "./devtoolsReviewStatsTypes";

const MAX_ENTRIES = 32;

const cache = new Map<string, ReviewStatsPayload>();

export function readUsageReviewsCache(key: string): ReviewStatsPayload | null {
  return cache.get(key) ?? null;
}

export function writeUsageReviewsCache(key: string, payload: ReviewStatsPayload): void {
  if (cache.size >= MAX_ENTRIES && !cache.has(key)) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, payload);
}
