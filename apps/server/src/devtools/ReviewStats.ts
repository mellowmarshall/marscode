// oxlint-disable effecttsgo/global-date -- Review Stats' server cache over @t3tools/playbook's stored records and live T3 review threads.
import {
  clearReviewStatsDiskCaches,
  collectReviewRecords,
  appendReviewStatRecord,
  defaultPlaybookStateDir,
  defaultReviewStatsJsonlPath,
  defaultShipJobsDir,
  reviewStatsWriteGeneration,
} from "@t3tools/playbook/statsStore";
import { aggregateReviewStats, sortRecordsNewestFirst } from "@t3tools/playbook/statsAggregate";
import type {
  ReviewStatRecord,
  ReviewStatsQuery,
  ReviewStatsPaths,
} from "@t3tools/playbook/statsTypes";

type ReviewStatsResult = ReturnType<typeof aggregateReviewStats>;

import {
  buildRecordFromDelegatedReview,
  buildSubmitterLookupFromRows,
  classifyFromThreadInfo,
  deriveRepoNameFromWorktree,
  type DelegatedReviewSubagentRow,
  type SubmitterProjectionRow,
  type ThreadSubmitterInfo,
  type ThreadSubmitterLookup,
} from "./ReviewStatsThreads.ts";

export function shouldAutoRecordDelegatedReview(): boolean {
  return !process.env.VITEST || Boolean(process.env.T3_REVIEW_STATS_JSONL);
}

/** Record a completed delegated review thread into review-stats.jsonl once. */
export function tryRecordCompletedDelegatedReview(
  row: DelegatedReviewSubagentRow,
  parentRows: ReadonlyArray<SubmitterProjectionRow>,
  jsonlPath: string = defaultReviewStatsJsonlPath(),
): ReviewStatRecord | null {
  if (!shouldAutoRecordDelegatedReview()) return null;
  try {
    const lookup = buildSubmitterLookupFromRows(parentRows);
    const record = buildRecordFromDelegatedReview(row, lookup, new Date().toISOString());
    if (!record) return null;
    appendReviewStatRecord(record, jsonlPath);
    return record;
  } catch {
    return null;
  }
}

const MIN_UNIQUE_THREAD_PREFIX_LEN = 120;

interface ThreadPrefixCache {
  index: Map<string, Array<readonly [string, ThreadSubmitterInfo]>> | null;
  readonly resolved: Map<string, ThreadSubmitterInfo | null>;
}

function getThreadPrefixIndex(
  lookup: ThreadSubmitterLookup,
  prefixCache: ThreadPrefixCache,
): Map<string, Array<readonly [string, ThreadSubmitterInfo]>> {
  if (prefixCache.index !== null) return prefixCache.index;
  const index = new Map<string, Array<readonly [string, ThreadSubmitterInfo]>>();
  for (const [key, info] of lookup.byThreadId) {
    if (key.length < MIN_UNIQUE_THREAD_PREFIX_LEN) continue;
    const prefix = key.slice(0, MIN_UNIQUE_THREAD_PREFIX_LEN);
    const bucket = index.get(prefix);
    if (bucket) bucket.push([key, info]);
    else index.set(prefix, [[key, info]]);
  }
  prefixCache.index = index;
  return index;
}

function lookupThreadInfo(
  id: string,
  lookup: ThreadSubmitterLookup,
  prefixCache: ThreadPrefixCache,
): ThreadSubmitterInfo | undefined {
  if (!id) return undefined;
  const exact = lookup.byThreadId.get(id);
  if (exact) return exact;
  if (id.length < MIN_UNIQUE_THREAD_PREFIX_LEN) return undefined;
  if (prefixCache.resolved.has(id)) return prefixCache.resolved.get(id) ?? undefined;
  const bucket = getThreadPrefixIndex(lookup, prefixCache).get(
    id.slice(0, MIN_UNIQUE_THREAD_PREFIX_LEN),
  );
  let match: ThreadSubmitterInfo | null = null;
  if (bucket) {
    for (const [key, info] of bucket) {
      if (!key.startsWith(id)) continue;
      if (match !== null) {
        match = null;
        break;
      }
      match = info;
    }
  }
  prefixCache.resolved.set(id, match);
  return match ?? undefined;
}

function enrichActors(
  rec: ReviewStatRecord,
  lookup: ThreadSubmitterLookup | undefined,
  prefixCache: ThreadPrefixCache,
): ReviewStatRecord {
  if (!lookup) return rec;
  let next = rec;
  const parentById = lookupThreadInfo(rec.threadId, lookup, prefixCache);
  if (rec.submitter.model === "unknown") {
    const info =
      parentById ??
      (rec.worktree ? lookup.byWorktree.get(rec.worktree) : undefined) ??
      (rec.branch ? lookup.byBranch.get(rec.branch) : undefined);
    if (info) next = { ...next, submitter: classifyFromThreadInfo(info) };
  }
  if (parentById) {
    const worktree = next.worktree || parentById.worktreePath || "";
    const branch = next.branch || parentById.branch || "";
    const repo =
      next.repo && next.repo !== "unknown" ? next.repo : deriveRepoNameFromWorktree(worktree);
    if (worktree !== next.worktree || branch !== next.branch || repo !== next.repo) {
      next = { ...next, worktree, branch, repo };
    }
  }
  if (rec.reviewThreadId) {
    const revInfo = lookupThreadInfo(rec.reviewThreadId, lookup, prefixCache);
    if (revInfo) next = { ...next, reviewer: classifyFromThreadInfo(revInfo) };
  }
  return next;
}

/** Every record: the playbook store's, live delegated reviews merged in, actors enriched, newest first. */
export function loadReviewRecords(
  paths: ReviewStatsPaths = {},
  lookup?: ThreadSubmitterLookup,
  delegatedReviews?: ReadonlyArray<DelegatedReviewSubagentRow>,
): ReadonlyArray<ReviewStatRecord> {
  const nowIso = new Date().toISOString();
  const live = (delegatedReviews ?? []).flatMap((row) => {
    const rec = buildRecordFromDelegatedReview(row, lookup, nowIso);
    return rec ? [rec] : [];
  });
  const prefixCache: ThreadPrefixCache = { index: null, resolved: new Map() };
  return sortRecordsNewestFirst(
    collectReviewRecords(paths, live).map((rec) => enrichActors(rec, lookup, prefixCache)),
  );
}

const REVIEW_RECORDS_CACHE_TTL_MS = 30_000;
const AGGREGATE_CACHE_MAX_ENTRIES = 32;
const AGGREGATE_NOW_BUCKET_MS = 30_000;

let cachedReviewSnapshot: {
  readonly cacheKey: string;
  readonly generation: number;
  readonly loadedAtMs: number;
  readonly lookupRef: ThreadSubmitterLookup | undefined;
  readonly delegatedRef: ReadonlyArray<DelegatedReviewSubagentRow> | undefined;
  readonly records: ReadonlyArray<ReviewStatRecord>;
} | null = null;

let aggregateCacheRecordsRef: ReadonlyArray<ReviewStatRecord> | null = null;
const aggregateCache = new Map<string, ReviewStatsResult>();

export function aggregateReviewStatsCached(
  records: ReadonlyArray<ReviewStatRecord>,
  query: ReviewStatsQuery,
): ReviewStatsResult {
  if (aggregateCacheRecordsRef !== records) {
    aggregateCache.clear();
    aggregateCacheRecordsRef = records;
  }
  const nowBucket =
    query.days !== undefined && query.nowMs !== undefined
      ? Math.floor(query.nowMs / AGGREGATE_NOW_BUCKET_MS)
      : 0;
  const key = [
    query.side ?? "reviewer",
    query.by ?? "model",
    query.source ?? "all",
    query.repo ?? "",
    query.lab ?? "",
    query.family ?? "",
    query.host ?? "",
    query.localHostName ?? "",
    query.days ?? "",
    query.includeBypasses ? 1 : 0,
    nowBucket,
  ].join("\0");
  const hit = aggregateCache.get(key);
  if (hit) return hit;
  const result = aggregateReviewStats(records, query);
  if (aggregateCache.size >= AGGREGATE_CACHE_MAX_ENTRIES) {
    const oldest = aggregateCache.keys().next().value;
    if (oldest !== undefined) aggregateCache.delete(oldest);
  }
  aggregateCache.set(key, result);
  return result;
}

export function loadReviewRecordsCached(
  paths: ReviewStatsPaths = {},
  lookup?: ThreadSubmitterLookup,
  options?: {
    readonly forceRefresh?: boolean;
    readonly delegatedReviews?: ReadonlyArray<DelegatedReviewSubagentRow> | undefined;
  },
): ReadonlyArray<ReviewStatRecord> {
  const resolved = {
    playbookStateDir: paths.playbookStateDir ?? defaultPlaybookStateDir(),
    shipJobsDir: paths.shipJobsDir ?? defaultShipJobsDir(),
    jsonlPath: paths.jsonlPath ?? defaultReviewStatsJsonlPath(),
  };
  const cacheKey = `${resolved.playbookStateDir}\0${resolved.shipJobsDir}\0${resolved.jsonlPath}`;
  const generation = reviewStatsWriteGeneration();
  const now = Date.now();
  if (
    !options?.forceRefresh &&
    cachedReviewSnapshot &&
    cachedReviewSnapshot.cacheKey === cacheKey &&
    cachedReviewSnapshot.generation === generation &&
    cachedReviewSnapshot.lookupRef === lookup &&
    cachedReviewSnapshot.delegatedRef === options?.delegatedReviews &&
    now - cachedReviewSnapshot.loadedAtMs < REVIEW_RECORDS_CACHE_TTL_MS
  ) {
    return cachedReviewSnapshot.records;
  }
  if (options?.forceRefresh) {
    clearReviewStatsDiskCaches();
  }
  const records = loadReviewRecords(resolved, lookup, options?.delegatedReviews);
  cachedReviewSnapshot = {
    cacheKey,
    generation,
    loadedAtMs: now,
    lookupRef: lookup,
    delegatedRef: options?.delegatedReviews,
    records,
  };
  return records;
}
