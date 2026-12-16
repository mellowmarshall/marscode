// oxlint-disable effecttsgo/global-timers -- Incremental read-only SQLite cache for Review Stats thread & delegated subagent projections.
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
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

interface ThreadWatermarkRow {
  readonly total_cnt: number | bigint;
  readonly active_cnt: number | bigint;
  readonly deleted_cnt: number | bigint;
  readonly max_updated: string | null;
  readonly max_deleted: string | null;
}

interface SubagentWatermarkRow {
  readonly total_cnt: number | bigint;
  readonly active_cnt: number | bigint;
  readonly max_rowid: number | bigint | null;
  readonly max_rowid_id: string | null;
  readonly max_updated: string | null;
  readonly table_max_updated: string | null;
}

export interface ReviewSqlInputs {
  readonly lookup: ReviewStatsThreads.ThreadSubmitterLookup | undefined;
  readonly delegatedReviews:
    | ReadonlyArray<ReviewStatsThreads.DelegatedReviewSubagentRow>
    | undefined;
}

interface ReviewSqlCacheState {
  threadsCheckedAtMs: number;
  threadTotalCount: number;
  threadCount: number;
  threadDeletedCount: number;
  threadMaxUpdatedAt: string | null;
  threadMaxDeletedAt: string | null;
  threadRowsById: Map<string, ThreadProjectionRow>;
  lookup: ReviewStatsThreads.ThreadSubmitterLookup | null;

  subagentsCheckedAtMs: number;
  subagentTotalCount: number;
  subagentCount: number;
  subagentMaxRowId: number;
  subagentMaxRowIdId: string | null;
  subagentMaxUpdatedAt: string | null;
  subagentTableMaxUpdatedAt: string | null;
  delegatedById: Map<string, ReviewStatsThreads.DelegatedReviewSubagentRow>;
  delegatedList: ReadonlyArray<ReviewStatsThreads.DelegatedReviewSubagentRow> | null;

  inFlight: {
    readonly forceRefresh: boolean;
    readonly deferred: Deferred.Deferred<ReviewSqlInputs>;
  } | null;
  generation: number;
}

const sqlCacheByClient = new WeakMap<SqlClient.SqlClient, ReviewSqlCacheState>();

function getState(sql: SqlClient.SqlClient): ReviewSqlCacheState {
  let state = sqlCacheByClient.get(sql);
  if (!state) {
    state = {
      threadsCheckedAtMs: 0,
      threadTotalCount: -1,
      threadCount: -1,
      threadDeletedCount: -1,
      threadMaxUpdatedAt: null,
      threadMaxDeletedAt: null,
      threadRowsById: new Map(),
      lookup: null,
      subagentsCheckedAtMs: 0,
      subagentTotalCount: -1,
      subagentCount: -1,
      subagentMaxRowId: -1,
      subagentMaxRowIdId: null,
      subagentMaxUpdatedAt: null,
      subagentTableMaxUpdatedAt: null,
      delegatedById: new Map(),
      delegatedList: null,
      inFlight: null,
      generation: 0,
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

const EMPTY_LOOKUP = ReviewStatsThreads.buildSubmitterLookupFromRows([]);

const loadSubmitterLookup = Effect.fn("ReviewStatsSqlCache.loadSubmitterLookup")(function* (
  sql: SqlClient.SqlClient,
  forceRefresh: boolean,
  expectedGen: number,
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

  const wmResult = yield* sql<ThreadWatermarkRow>`
    SELECT
      COUNT(*) AS total_cnt,
      COALESCE(SUM(CASE WHEN deleted_at IS NULL THEN 1 ELSE 0 END), 0) AS active_cnt,
      COALESCE(SUM(CASE WHEN deleted_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS deleted_cnt,
      MAX(CASE WHEN deleted_at IS NULL THEN updated_at END) AS max_updated,
      MAX(deleted_at) AS max_deleted
    FROM orchestration_v2_projection_threads
  `.pipe(NodeSqliteClient.readOnly, Effect.result);
  if (wmResult._tag === "Failure") {
    return state.lookup ?? EMPTY_LOOKUP;
  }
  const wm = wmResult.success[0];
  const totalCnt = wm ? Number(wm.total_cnt) : 0;
  const activeCnt = wm ? Number(wm.active_cnt) : 0;
  const deletedCnt = wm ? Number(wm.deleted_cnt) : 0;
  const maxUpdated = wm?.max_updated ?? null;
  const maxDeleted = wm?.max_deleted ?? null;

  if (
    state.lookup !== null &&
    totalCnt === state.threadTotalCount &&
    activeCnt === state.threadCount &&
    deletedCnt === state.threadDeletedCount &&
    maxUpdated === state.threadMaxUpdatedAt &&
    maxDeleted === state.threadMaxDeletedAt
  ) {
    if (state.generation === expectedGen) {
      state.threadsCheckedAtMs = now;
    }
    return state.lookup;
  }

  const incremental =
    state.lookup !== null &&
    state.threadMaxUpdatedAt !== null &&
    activeCnt >= state.threadCount &&
    totalCnt >= state.threadTotalCount &&
    deletedCnt === state.threadDeletedCount &&
    maxDeleted === state.threadMaxDeletedAt;

  const rowsResult = yield* (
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
  ).pipe(NodeSqliteClient.readOnly, Effect.result);
  if (rowsResult._tag === "Failure") {
    return state.lookup ?? EMPTY_LOOKUP;
  }

  const nextMap = incremental
    ? new Map(state.threadRowsById)
    : new Map<string, ThreadProjectionRow>();
  for (const row of rowsResult.success) {
    // Re-insert so Map iteration stays ordered by `updated_at ASC` (newest thread wins worktree/branch).
    nextMap.delete(row.thread_id);
    nextMap.set(row.thread_id, row);
  }
  const lookup = ReviewStatsThreads.buildSubmitterLookupFromRows([...nextMap.values()]);
  if (state.generation === expectedGen) {
    state.threadRowsById = nextMap;
    state.threadTotalCount = totalCnt;
    state.threadCount = activeCnt;
    state.threadDeletedCount = deletedCnt;
    state.threadMaxUpdatedAt = maxUpdated;
    state.threadMaxDeletedAt = maxDeleted;
    state.threadsCheckedAtMs = now;
    state.lookup = lookup;
  }
  return lookup;
});

const loadDelegatedReviews = Effect.fn("ReviewStatsSqlCache.loadDelegatedReviews")(function* (
  sql: SqlClient.SqlClient,
  forceRefresh: boolean,
  expectedGen: number,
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

  const wmResult = yield* sql<SubagentWatermarkRow>`
    SELECT
      COUNT(*) AS total_cnt,
      COALESCE(SUM(CASE WHEN status = 'completed' AND child_thread_id IS NOT NULL THEN 1 ELSE 0 END), 0) AS active_cnt,
      MAX(rowid) AS max_rowid,
      (SELECT subagent_id FROM orchestration_v2_projection_subagents ORDER BY rowid DESC LIMIT 1) AS max_rowid_id,
      MAX(CASE WHEN status = 'completed' AND child_thread_id IS NOT NULL THEN updated_at END) AS max_updated,
      MAX(updated_at) AS table_max_updated
    FROM orchestration_v2_projection_subagents
  `.pipe(NodeSqliteClient.readOnly, Effect.result);
  if (wmResult._tag === "Failure") {
    return state.delegatedList ?? [];
  }
  const wm = wmResult.success[0];
  const totalCnt = wm ? Number(wm.total_cnt) : 0;
  const activeCnt = wm ? Number(wm.active_cnt) : 0;
  const maxRowId = wm && wm.max_rowid !== null ? Number(wm.max_rowid) : 0;
  const maxRowIdId = wm?.max_rowid_id ?? null;
  const maxUpdated = wm?.max_updated ?? null;
  const tableMaxUpdated = wm?.table_max_updated ?? null;

  if (
    state.delegatedList !== null &&
    totalCnt === state.subagentTotalCount &&
    activeCnt === state.subagentCount &&
    maxRowId === state.subagentMaxRowId &&
    maxRowIdId === state.subagentMaxRowIdId &&
    maxUpdated === state.subagentMaxUpdatedAt &&
    tableMaxUpdated === state.subagentTableMaxUpdatedAt
  ) {
    if (state.generation === expectedGen) {
      state.subagentsCheckedAtMs = now;
    }
    return state.delegatedList;
  }

  const rowIdsDeletedOrReplaced =
    state.subagentMaxRowId >= 0 &&
    (maxRowId < state.subagentMaxRowId ||
      maxRowId - state.subagentMaxRowId > totalCnt - state.subagentTotalCount ||
      (maxRowId === state.subagentMaxRowId && maxRowIdId !== state.subagentMaxRowIdId));

  const incremental =
    state.delegatedList !== null &&
    state.subagentMaxUpdatedAt !== null &&
    !rowIdsDeletedOrReplaced &&
    activeCnt >= state.subagentCount &&
    totalCnt >= state.subagentTotalCount &&
    !(
      tableMaxUpdated !== state.subagentTableMaxUpdatedAt &&
      activeCnt === state.subagentCount &&
      maxUpdated === state.subagentMaxUpdatedAt
    );

  const subRowsResult = yield* (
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
  ).pipe(NodeSqliteClient.readOnly, Effect.result);
  if (subRowsResult._tag === "Failure") {
    return state.delegatedList ?? [];
  }

  const mapped = ReviewStatsThreads.mapSlimDelegatedReviewRows(subRowsResult.success);
  const nextById = incremental
    ? new Map(state.delegatedById)
    : new Map<string, ReviewStatsThreads.DelegatedReviewSubagentRow>();
  for (const row of mapped) {
    nextById.set(row.subagentId, row);
  }
  const delegatedList = incremental ? rebuildDelegatedList(nextById) : mapped;
  if (state.generation === expectedGen) {
    state.delegatedById = nextById;
    state.subagentTotalCount = totalCnt;
    state.subagentCount = activeCnt;
    state.subagentMaxRowId = maxRowId;
    state.subagentMaxRowIdId = maxRowIdId;
    state.subagentMaxUpdatedAt = maxUpdated;
    state.subagentTableMaxUpdatedAt = tableMaxUpdated;
    state.subagentsCheckedAtMs = now;
    state.delegatedList = delegatedList;
  }
  return delegatedList;
});

export const loadReviewSqlInputs = Effect.fn("ReviewStatsSqlCache.loadReviewSqlInputs")(function* (
  sqlOpt: Option.Option<SqlClient.SqlClient>,
  forceRefresh: boolean,
): Effect.fn.Return<ReviewSqlInputs> {
  if (Option.isNone(sqlOpt)) {
    return { lookup: undefined, delegatedReviews: undefined };
  }
  const sql = sqlOpt.value;
  const state = getState(sql);
  const now = yield* Clock.currentTimeMillis;
  if (
    !forceRefresh &&
    state.lookup !== null &&
    state.delegatedList !== null &&
    now - state.threadsCheckedAtMs < REVIEW_SQL_TTL_MS &&
    now - state.subagentsCheckedAtMs < REVIEW_SQL_TTL_MS
  ) {
    return { lookup: state.lookup, delegatedReviews: state.delegatedList };
  }
  if (!forceRefresh && state.inFlight !== null) {
    return yield* Deferred.await(state.inFlight.deferred);
  }
  if (forceRefresh) {
    state.generation += 1;
  }
  const gen = state.generation;
  const deferred = yield* Deferred.make<ReviewSqlInputs>();
  const entry = { forceRefresh, deferred };
  state.inFlight = entry;
  return yield* Effect.all(
    [loadSubmitterLookup(sql, forceRefresh, gen), loadDelegatedReviews(sql, forceRefresh, gen)],
    { concurrency: "unbounded" },
  ).pipe(
    Effect.map(([lookup, delegatedReviews]): ReviewSqlInputs => ({ lookup, delegatedReviews })),
    Effect.onExit((exit) =>
      Effect.gen(function* () {
        if (state.inFlight === entry) state.inFlight = null;
        if (exit._tag === "Success") {
          yield* Deferred.succeed(deferred, exit.value);
        } else {
          yield* Deferred.succeed(deferred, {
            lookup: state.lookup ?? EMPTY_LOOKUP,
            delegatedReviews: state.delegatedList ?? [],
          });
        }
      }),
    ),
  );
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
