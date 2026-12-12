// oxlint-disable effecttsgo/global-timers -- Incremental read-only SQLite cache for Review Stats thread & delegated subagent projections.
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as ReviewStats from "./ReviewStats.ts";
import * as ReviewStatsThreads from "./ReviewStatsThreads.ts";

const REVIEW_SQL_TTL_MS = 30_000;
const DELEGATED_REVIEW_LIMIT = 2_000;
const WARMUP_DELAY_MS = 1_500;

interface ThreadProjectionRow {
  readonly thread_id: string;
  readonly updated_at: string;
  readonly model: string | null;
  readonly instance_id: string | null;
  readonly provider: string | null;
  readonly default_provider: string | null;
  readonly options_json: string | null;
  readonly branch: string | null;
  readonly worktree_path: string | null;
  readonly is_subagent: number;
}

interface WatermarkRow {
  readonly cnt: number | bigint;
  readonly max_updated: string | null;
}

interface ReviewSqlCacheState {
  threadsCheckedAtMs: number;
  threadCount: number;
  threadMaxUpdatedAt: string | null;
  threadRowsById: Map<string, ThreadProjectionRow>;
  lookup: ReviewStatsThreads.ThreadSubmitterLookup | null;

  subagentsCheckedAtMs: number;
  subagentCount: number;
  subagentMaxUpdatedAt: string | null;
  delegatedById: Map<string, ReviewStatsThreads.DelegatedReviewSubagentRow>;
  delegatedList: ReadonlyArray<ReviewStatsThreads.DelegatedReviewSubagentRow> | null;
  revalidating: boolean;
}

const sqlCacheByClient = new WeakMap<SqlClient.SqlClient, ReviewSqlCacheState>();

function getState(sql: SqlClient.SqlClient): ReviewSqlCacheState {
  let state = sqlCacheByClient.get(sql);
  if (!state) {
    state = {
      threadsCheckedAtMs: 0,
      threadCount: -1,
      threadMaxUpdatedAt: null,
      threadRowsById: new Map(),
      lookup: null,
      subagentsCheckedAtMs: 0,
      subagentCount: -1,
      subagentMaxUpdatedAt: null,
      delegatedById: new Map(),
      delegatedList: null,
      revalidating: false,
    };
    sqlCacheByClient.set(sql, state);
  }
  return state;
}

function delegatedSortTimestamp(row: ReviewStatsThreads.DelegatedReviewSubagentRow): string {
  return row.completedAt ?? row.updatedAt ?? "";
}

function rebuildDelegatedList(
  byId: ReadonlyMap<string, ReviewStatsThreads.DelegatedReviewSubagentRow>,
): ReadonlyArray<ReviewStatsThreads.DelegatedReviewSubagentRow> {
  return [...byId.values()]
    .toSorted((a, b) => delegatedSortTimestamp(b).localeCompare(delegatedSortTimestamp(a)))
    .slice(0, DELEGATED_REVIEW_LIMIT);
}

const loadSubmitterLookup = Effect.fn("ReviewStatsSqlCache.loadSubmitterLookup")(function* (
  sql: SqlClient.SqlClient,
  forceRefresh: boolean,
) {
  const state = getState(sql);
  const now = yield* Clock.currentTimeMillis;
  if (
    !forceRefresh &&
    state.lookup !== null &&
    now - state.threadsCheckedAtMs < REVIEW_SQL_TTL_MS
  ) {
    return state.lookup;
  }

  const wmRows = yield* sql<WatermarkRow>`
    SELECT COUNT(*) AS cnt, MAX(updated_at) AS max_updated
    FROM orchestration_v2_projection_threads
    WHERE deleted_at IS NULL
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.orElseSucceed(() => [] as ReadonlyArray<WatermarkRow>),
  );
  const wm = wmRows[0];
  const cnt = wm ? Number(wm.cnt) : 0;
  const maxUpdated = wm?.max_updated ?? null;

  if (
    state.lookup !== null &&
    cnt === state.threadCount &&
    maxUpdated === state.threadMaxUpdatedAt
  ) {
    state.threadsCheckedAtMs = now;
    return state.lookup;
  }

  const incremental =
    state.lookup !== null && state.threadMaxUpdatedAt !== null && cnt >= state.threadCount;

  const rows = yield* (
    incremental
      ? sql<ThreadProjectionRow>`
          SELECT
            thread_id,
            updated_at,
            json_extract(payload_json, '$.modelSelection.model') AS model,
            json_extract(payload_json, '$.modelSelection.instanceId') AS instance_id,
            json_extract(payload_json, '$.modelSelection.provider') AS provider,
            default_provider,
            json_extract(payload_json, '$.modelSelection.options') AS options_json,
            json_extract(payload_json, '$.branch') AS branch,
            json_extract(payload_json, '$.worktreePath') AS worktree_path,
            CASE
              WHEN thread_id LIKE 'thread:delegated-task:%'
                OR COALESCE(json_extract(payload_json, '$.lineage.relationshipToParent'), '') = 'subagent'
              THEN 1
              ELSE 0
            END AS is_subagent
          FROM orchestration_v2_projection_threads
          WHERE deleted_at IS NULL
            AND updated_at >= ${state.threadMaxUpdatedAt!}
          ORDER BY updated_at ASC
        `
      : sql<ThreadProjectionRow>`
          SELECT
            thread_id,
            updated_at,
            json_extract(payload_json, '$.modelSelection.model') AS model,
            json_extract(payload_json, '$.modelSelection.instanceId') AS instance_id,
            json_extract(payload_json, '$.modelSelection.provider') AS provider,
            default_provider,
            json_extract(payload_json, '$.modelSelection.options') AS options_json,
            json_extract(payload_json, '$.branch') AS branch,
            json_extract(payload_json, '$.worktreePath') AS worktree_path,
            CASE
              WHEN thread_id LIKE 'thread:delegated-task:%'
                OR COALESCE(json_extract(payload_json, '$.lineage.relationshipToParent'), '') = 'subagent'
              THEN 1
              ELSE 0
            END AS is_subagent
          FROM orchestration_v2_projection_threads
          WHERE deleted_at IS NULL
          ORDER BY updated_at ASC
        `
  ).pipe(
    NodeSqliteClient.readOnly,
    Effect.orElseSucceed(() => [] as ReadonlyArray<ThreadProjectionRow>),
  );

  if (!incremental) {
    state.threadRowsById.clear();
  }
  for (const row of rows) {
    // Re-insert so Map iteration stays ordered by `updated_at ASC` (newest thread wins worktree/branch).
    state.threadRowsById.delete(row.thread_id);
    state.threadRowsById.set(row.thread_id, row);
  }
  state.threadCount = cnt;
  state.threadMaxUpdatedAt = maxUpdated;
  state.threadsCheckedAtMs = now;
  state.lookup = ReviewStatsThreads.buildSubmitterLookupFromRows([
    ...state.threadRowsById.values(),
  ]);
  return state.lookup;
});

const loadDelegatedReviews = Effect.fn("ReviewStatsSqlCache.loadDelegatedReviews")(function* (
  sql: SqlClient.SqlClient,
  forceRefresh: boolean,
) {
  const state = getState(sql);
  const now = yield* Clock.currentTimeMillis;
  if (
    !forceRefresh &&
    state.delegatedList !== null &&
    now - state.subagentsCheckedAtMs < REVIEW_SQL_TTL_MS
  ) {
    return state.delegatedList;
  }

  const wmRows = yield* sql<WatermarkRow>`
    SELECT COUNT(*) AS cnt, MAX(updated_at) AS max_updated
    FROM orchestration_v2_projection_subagents
    WHERE status = 'completed'
      AND child_thread_id IS NOT NULL
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.orElseSucceed(() => [] as ReadonlyArray<WatermarkRow>),
  );
  const wm = wmRows[0];
  const cnt = wm ? Number(wm.cnt) : 0;
  const maxUpdated = wm?.max_updated ?? null;

  if (
    state.delegatedList !== null &&
    cnt === state.subagentCount &&
    maxUpdated === state.subagentMaxUpdatedAt
  ) {
    state.subagentsCheckedAtMs = now;
    return state.delegatedList;
  }

  const incremental =
    state.delegatedList !== null &&
    state.subagentMaxUpdatedAt !== null &&
    cnt >= state.subagentCount;

  const subRows = yield* (
    incremental
      ? sql<ReviewStatsThreads.SlimSubagentProjectionRow>`
          SELECT
            subagent_id,
            thread_id,
            child_thread_id,
            status,
            started_at,
            completed_at,
            updated_at,
            provider,
            driver,
            provider_instance_id,
            json_extract(payload_json, '$.prompt') AS prompt,
            json_extract(payload_json, '$.result') AS result,
            json_extract(payload_json, '$.model') AS model,
            json_extract(payload_json, '$.modelSelection') AS model_selection_json
          FROM orchestration_v2_projection_subagents
          WHERE status = 'completed'
            AND child_thread_id IS NOT NULL
            AND updated_at >= ${state.subagentMaxUpdatedAt!}
            AND payload_json LIKE '%Act as the review sub-agent%'
            AND json_extract(payload_json, '$.prompt') LIKE 'Act as the review sub-agent%'
          ORDER BY COALESCE(completed_at, updated_at) DESC
          LIMIT ${DELEGATED_REVIEW_LIMIT}
        `
      : sql<ReviewStatsThreads.SlimSubagentProjectionRow>`
          SELECT
            subagent_id,
            thread_id,
            child_thread_id,
            status,
            started_at,
            completed_at,
            updated_at,
            provider,
            driver,
            provider_instance_id,
            json_extract(payload_json, '$.prompt') AS prompt,
            json_extract(payload_json, '$.result') AS result,
            json_extract(payload_json, '$.model') AS model,
            json_extract(payload_json, '$.modelSelection') AS model_selection_json
          FROM orchestration_v2_projection_subagents
          WHERE status = 'completed'
            AND child_thread_id IS NOT NULL
            AND payload_json LIKE '%Act as the review sub-agent%'
            AND json_extract(payload_json, '$.prompt') LIKE 'Act as the review sub-agent%'
          ORDER BY COALESCE(completed_at, updated_at) DESC
          LIMIT ${DELEGATED_REVIEW_LIMIT}
        `
  ).pipe(
    NodeSqliteClient.readOnly,
    Effect.orElseSucceed(() => [] as ReadonlyArray<ReviewStatsThreads.SlimSubagentProjectionRow>),
  );

  const mapped = ReviewStatsThreads.mapSlimDelegatedReviewRows(subRows);
  if (!incremental) {
    state.delegatedById.clear();
  }
  for (const row of mapped) {
    state.delegatedById.set(row.subagentId, row);
  }
  state.subagentCount = cnt;
  state.subagentMaxUpdatedAt = maxUpdated;
  state.subagentsCheckedAtMs = now;
  state.delegatedList = incremental ? rebuildDelegatedList(state.delegatedById) : mapped;
  return state.delegatedList;
});

export const loadReviewSqlInputs = Effect.fn("ReviewStatsSqlCache.loadReviewSqlInputs")(function* (
  sqlOpt: Option.Option<SqlClient.SqlClient>,
  forceRefresh: boolean,
) {
  if (Option.isNone(sqlOpt)) {
    return {
      lookup: undefined as ReviewStatsThreads.ThreadSubmitterLookup | undefined,
      delegatedReviews: undefined as
        | ReadonlyArray<ReviewStatsThreads.DelegatedReviewSubagentRow>
        | undefined,
    };
  }
  const sql = sqlOpt.value;
  const state = getState(sql);
  const now = yield* Clock.currentTimeMillis;
  if (!forceRefresh && state.lookup !== null && state.delegatedList !== null) {
    const stale =
      now - state.threadsCheckedAtMs >= REVIEW_SQL_TTL_MS ||
      now - state.subagentsCheckedAtMs >= REVIEW_SQL_TTL_MS;
    if (stale && !state.revalidating) {
      state.revalidating = true;
      yield* Effect.forkDetach(
        Effect.all([loadSubmitterLookup(sql, true), loadDelegatedReviews(sql, true)], {
          concurrency: "unbounded",
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              state.revalidating = false;
            }),
          ),
          Effect.ignore,
        ),
      );
    }
    return { lookup: state.lookup, delegatedReviews: state.delegatedList };
  }
  const [lookup, delegatedReviews] = yield* Effect.all(
    [loadSubmitterLookup(sql, forceRefresh), loadDelegatedReviews(sql, forceRefresh)],
    { concurrency: "unbounded" },
  );
  return { lookup, delegatedReviews };
});

/** Deferred startup warm-up so the first open of Usage -> Reviews serves from warm RAM caches. */
export function scheduleReviewStatsWarmup(
  sqlOpt: Option.Option<SqlClient.SqlClient>,
  runPromise: <A, E>(effect: Effect.Effect<A, E, never>) => Promise<A>,
): void {
  const timer = setTimeout(() => {
    void runPromise(
      loadReviewSqlInputs(sqlOpt, false).pipe(
        Effect.tap(({ lookup, delegatedReviews }) =>
          Effect.sync(() => {
            ReviewStats.loadReviewRecordsCached({}, lookup, { delegatedReviews });
          }),
        ),
        Effect.ignore,
      ),
    ).catch(() => undefined);
  }, WARMUP_DELAY_MS);
  timer.unref();
}
