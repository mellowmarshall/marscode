import { RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  isServerApprovalRequestId,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { CAPTAIN_ROLE_ITEM_PREFIX } from "@t3tools/shared/toolOutput";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

export class TurnItemPositionStoreError extends Schema.TaggedError<TurnItemPositionStoreError>()(
  "TurnItemPositionStoreError",
  {
    threadId: ThreadId,
    turnItemId: TurnItemId,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

// The publication lane owns the undo log. A rollback gives back item assignments,
// never a range's high-water mark.
export const Undo = Context.Reference<Array<() => void> | undefined>(
  "t3/TurnItemPositionStore/Undo",
  { defaultValue: () => undefined },
);

export interface TurnItemPositionStoreV2Shape {
  readonly allocate: (input: {
    readonly threadId: ThreadId;
    readonly turnItemId: TurnItemId;
    readonly runId: RunId | null;
    readonly runOrdinal?: number;
    // `run_start` takes the run's unused first slot, ahead of its items, and appends once it is taken.
    // `thread_tail` appends after every existing item in the thread regardless of run range.
    // `newest_run` puts an item with no run after the items of the newest run that left the queue.
    readonly placement?: "append" | "run_start" | "thread_tail" | "newest_run";
    // Minimum predecessor ordinal when appending at `thread_tail` (e.g. legacy imported threads).
    readonly minOrdinalFloor?: number;
    // Keep an existing position even when it lies outside the run's range.
    readonly keepExisting?: boolean;
    readonly moveToEnd?: boolean;
  }) => Effect.Effect<number, TurnItemPositionStoreError>;
  /** Read a cold range before taking the publication lane. Claim the slot under it. */
  readonly prepare: (
    input: Parameters<TurnItemPositionStoreV2Shape["allocate"]>[0],
  ) => Effect.Effect<() => number, TurnItemPositionStoreError>;
  readonly persisted: (item: OrchestrationV2TurnItem) => void;
  readonly normalize: (
    item: OrchestrationV2TurnItem,
    runOrdinal?: number,
    moveToEnd?: boolean,
  ) => Effect.Effect<OrchestrationV2TurnItem, TurnItemPositionStoreError>;
}

export class TurnItemPositionStoreV2 extends Context.Service<
  TurnItemPositionStoreV2,
  TurnItemPositionStoreV2Shape
>()("t3/orchestration-v2/TurnItemPositionStore/TurnItemPositionStoreV2") {}

export const positionInput = (
  item: OrchestrationV2TurnItem,
  runOrdinal: number | undefined,
  moveToEnd: boolean,
): Parameters<TurnItemPositionStoreV2Shape["allocate"]>[0] => {
  const threadTail =
    item.runId === null &&
    item.type === "approval_request" &&
    isServerApprovalRequestId(item.requestId);
  return {
    threadId: item.threadId,
    turnItemId: item.id,
    runId: item.runId,
    // Queued steers keep their submission order until their run starts (see Orchestrator).
    keepExisting: item.status === "pending",
    ...(threadTail
      ? {
          placement: "thread_tail" as const,
          minOrdinalFloor: Math.max(0, item.ordinal - 1),
        }
      : {}),
    moveToEnd,
    ...(runOrdinal === undefined ? {} : { runOrdinal }),
    // A request that belongs to no run, its reply, a failed delivery of that reply, and a captain's
    // change of role are news. Clients would take a position ahead of the first run for history
    // they have not loaded, and drop it.
    ...(!threadTail &&
    item.runId === null &&
    (item.id.startsWith(CAPTAIN_ROLE_ITEM_PREFIX) ||
      (item.nodeId !== null &&
        (item.type === "approval_request" ||
          item.type === "user_input_request" ||
          item.type === "user_message" ||
          item.type === "error")))
      ? { placement: "newest_run" as const }
      : {}),
  };
};

export const layer: Layer.Layer<TurnItemPositionStoreV2, never, SqlClient.SqlClient> = Layer.effect(
  TurnItemPositionStoreV2,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const ranges = new Map<ThreadId, Map<number, { high: number; first: boolean }>>();
    const threadHighs = new Map<ThreadId, number>();
    const positions = new Map<
      ThreadId,
      Map<TurnItemId, { ordinal: number; rolledBack: boolean }>
    >();
    const prepare: TurnItemPositionStoreV2Shape["prepare"] = Effect.fnUntraced(
      function* (input) {
        const {
          threadId,
          turnItemId,
          runId,
          placement,
          minOrdinalFloor = 0,
          moveToEnd,
          keepExisting,
        } = input;
        const undo = yield* Undo;
        const items =
          positions.get(threadId) ??
          new Map<TurnItemId, { ordinal: number; rolledBack: boolean }>();
        positions.set(threadId, items);
        const thread = ranges.get(threadId) ?? new Map<number, { high: number; first: boolean }>();
        ranges.set(threadId, thread);
        if (placement === "thread_tail") {
          const reserved = items.get(turnItemId);
          const seed = (yield* sql<{ existing: number | null; high: number | null }>`
            SELECT (SELECT ordinal FROM orchestration_v2_projection_turn_items
                      WHERE thread_id = ${threadId} AND turn_item_id = ${turnItemId}) AS existing,
              (SELECT MAX(ordinal) FROM orchestration_v2_projection_turn_items
                WHERE inline_work_output >= 0 AND thread_id = ${threadId}) AS high`)[0];
          return () => {
            let threadHigh = Math.max(seed?.high ?? 0, threadHighs.get(threadId) ?? 0);
            for (const range of thread.values()) {
              if (range.high > threadHigh) threadHigh = range.high;
            }
            for (const reservation of items.values()) {
              if (!reservation.rolledBack && reservation.ordinal > threadHigh) {
                threadHigh = reservation.ordinal;
              }
            }
            const prior = items.get(turnItemId);
            const existing =
              prior?.ordinal ??
              (reserved?.rolledBack ? undefined : reserved?.ordinal) ??
              seed?.existing;
            if (existing != null && (!moveToEnd || existing === threadHigh)) {
              return existing;
            }
            const ordinal = Math.max(threadHigh, minOrdinalFloor) + 1;
            threadHighs.set(threadId, Math.max(threadHighs.get(threadId) ?? 0, ordinal));
            const tailRange = thread.get(Math.floor(ordinal / 1_000_000) * 1_000_000);
            if (tailRange) tailRange.high = Math.max(tailRange.high, ordinal);
            const reservation = { ordinal, rolledBack: false };
            items.set(turnItemId, reservation);
            undo?.push(() => {
              reservation.rolledBack = true;
              if (items.get(turnItemId) !== reservation) return;
              if (prior === undefined) items.delete(turnItemId);
              else items.set(turnItemId, prior);
            });
            return ordinal;
          };
        }
        const run =
          input.runOrdinal ??
          (runId === null && placement !== "newest_run"
            ? 0
            : (yield* sql<{
                ordinal: number | null;
              }>`SELECT MAX(ordinal) AS ordinal FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} AND ${placement === "newest_run" ? sql`status <> 'queued'` : sql`run_id = ${runId}`}`)[0]
                ?.ordinal);
        const base = (run ?? 0) * 1_000_000;
        // An in-memory reservation can be newer than the row. Recheck after every yield.
        const reserved = items.get(turnItemId);
        const seed =
          thread.has(base) && items.has(turnItemId)
            ? undefined
            : (yield* sql<{ existing: number | null; high: number | null; first: number }>`
            SELECT (SELECT ordinal FROM orchestration_v2_projection_turn_items
                      WHERE thread_id = ${threadId} AND turn_item_id = ${turnItemId}) AS existing,
              (SELECT MAX(ordinal) FROM orchestration_v2_projection_turn_items
                WHERE inline_work_output >= 0 AND thread_id = ${threadId} AND ordinal BETWEEN ${base} AND ${base + 999999}) AS high,
              EXISTS(SELECT 1 FROM orchestration_v2_projection_turn_items
                WHERE inline_work_output >= 0 AND thread_id = ${threadId} AND ordinal = ${base}) AS first`)[0];
        return () => {
          let initialHigh = seed?.high ?? base;
          const persistedHigh = threadHighs.get(threadId);
          if (
            persistedHigh !== undefined &&
            persistedHigh >= base &&
            persistedHigh < base + 1_000_000 &&
            persistedHigh > initialHigh
          ) {
            initialHigh = persistedHigh;
          }
          for (const reservation of items.values()) {
            if (
              !reservation.rolledBack &&
              reservation.ordinal >= base &&
              reservation.ordinal < base + 1_000_000 &&
              reservation.ordinal > initialHigh
            ) {
              initialHigh = reservation.ordinal;
            }
          }
          const range = thread.get(base) ?? { high: initialHigh, first: !!seed?.first };
          thread.set(base, range);
          const prior = items.get(turnItemId);
          const existing =
            prior?.ordinal ??
            (reserved?.rolledBack ? undefined : reserved?.ordinal) ??
            seed?.existing;
          if (
            existing != null &&
            (moveToEnd
              ? existing === range.high
              : keepExisting ||
                run == null ||
                (runId === null && input.runOrdinal === undefined) ||
                (existing >= base && existing < base + 1_000_000))
          )
            return existing;
          const atStart = placement === "run_start" && !range.first;
          const ordinal = atStart ? base : ++range.high;
          if (atStart) range.first = true;
          const reservation = { ordinal, rolledBack: false };
          items.set(turnItemId, reservation);
          undo?.push(() => {
            reservation.rolledBack = true;
            if (items.get(turnItemId) !== reservation) return;
            if (prior === undefined) items.delete(turnItemId);
            else items.set(turnItemId, prior);
            if (atStart) range.first = false;
          });
          return ordinal;
        };
      },
      (effect, { threadId, turnItemId }) =>
        effect.pipe(
          Effect.mapError(
            (cause) => new TurnItemPositionStoreError({ threadId, turnItemId, cause }),
          ),
        ),
    );
    const allocate: TurnItemPositionStoreV2Shape["allocate"] = (input) =>
      prepare(input).pipe(Effect.map((claim) => claim()));

    return TurnItemPositionStoreV2.of({
      allocate,
      prepare,
      persisted: (item) => {
        const items = positions.get(item.threadId);
        if (items?.get(item.id)?.ordinal === item.ordinal) items.delete(item.id);
        threadHighs.set(item.threadId, Math.max(threadHighs.get(item.threadId) ?? 0, item.ordinal));
        const range = ranges
          .get(item.threadId)
          ?.get(Math.floor(item.ordinal / 1_000_000) * 1_000_000);
        if (range) range.high = Math.max(range.high, item.ordinal);
      },
      // Per-event normalization shares the enclosing orchestration span.
      normalize: Effect.fnUntraced(function* (item, runOrdinal, moveToEnd = false) {
        return yield* allocate(positionInput(item, runOrdinal, moveToEnd)).pipe(
          Effect.map((ordinal) => (item.ordinal === ordinal ? item : { ...item, ordinal })),
        );
      }),
    });
  }),
);
