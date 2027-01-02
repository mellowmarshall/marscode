import { assert, it } from "@effect/vitest";
import {
  NodeId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const layerTest = TurnItemPositionStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

it.effect("reuses an item's position across reservations before it is saved", () =>
  Effect.gen(function* () {
    const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const input = {
      threadId: ThreadId.make("thread:position-reuse"),
      turnItemId: TurnItemId.make("item:streaming"),
      runId: null,
    };
    const first = yield* positions.allocate(input);
    assert.equal(first, 1);

    const next = yield* positions.allocate({
      ...input,
      turnItemId: TurnItemId.make("item:next"),
    });
    assert.equal(next, first + 1);
    assert.equal(yield* positions.allocate(input), first);
    assert.equal(
      yield* positions.allocate({
        ...input,
        runId: RunId.make("run:moved"),
        runOrdinal: 2,
      }),
      2_000_001,
    );
    assert.equal(
      yield* positions.allocate({ ...input, threadId: ThreadId.make("thread:other") }),
      1,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "places runless server-approval items at the thread tail after existing runs instead of ordinal 1",
  () =>
    Effect.gen(function* () {
      const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
      const threadId = ThreadId.make("thread:server-approval-tail");
      const now = DateTime.makeUnsafe(Date.parse("2026-12-09T13:00:00.000Z"));
      const run4Item = yield* positions.allocate({
        threadId,
        turnItemId: TurnItemId.make("item:run4:checkpoint"),
        runId: RunId.make("run:4"),
        runOrdinal: 4,
      });
      assert.equal(run4Item, 4_000_001);

      const approvalItem: OrchestrationV2TurnItem = {
        id: TurnItemId.make("turn-item:server-approval:dep:example:1"),
        threadId,
        runId: null,
        nodeId: NodeId.make("node:server-approval:dep:example:1"),
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 4_000_002,
        status: "waiting",
        title: "Ship Queue · example",
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "approval_request",
        requestId: RuntimeRequestId.make("server-approval:dep:example:1"),
        requestKind: "command",
        prompt: "Branch dependency hold · example:r1",
      };
      const normalized = yield* positions.normalize(approvalItem);
      assert.equal(normalized.ordinal, 4_000_002);

      // Re-normalizing on update (e.g. expiresAt refresh or close) preserves the exact tail ordinal.
      const updated = yield* positions.normalize({
        ...approvalItem,
        ordinal: 99,
        status: "completed",
      });
      assert.equal(updated.ordinal, 4_000_002);

      // Subsequent items in Run 4 and Run 5 allocate cleanly after the server approval without collisions.
      const nextInRun4 = yield* positions.allocate({
        threadId,
        turnItemId: TurnItemId.make("item:run4:after-approval"),
        runId: RunId.make("run:4"),
        runOrdinal: 4,
      });
      assert.equal(nextInRun4, 4_000_003);

      const run5First = yield* positions.allocate({
        threadId,
        turnItemId: TurnItemId.make("item:run5:user"),
        runId: RunId.make("run:5"),
        runOrdinal: 5,
      });
      assert.equal(run5First, 5_000_001);
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
);

it.effect("does not reuse a rolled-back first slot claimed by another item", () =>
  Effect.gen(function* () {
    const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const input = {
      threadId: ThreadId.make("thread:rollback"),
      turnItemId: TurnItemId.make("item:retry"),
      runId: null,
      placement: "run_start" as const,
    };
    const undo: Array<() => void> = [];
    assert.equal(
      yield* positions
        .allocate(input)
        .pipe(Effect.provideService(TurnItemPositionStore.Undo, undo)),
      0,
    );
    const claim = yield* positions.prepare(input);
    for (const revert of undo.reverse()) revert();
    assert.equal(
      yield* positions.allocate({ ...input, turnItemId: TurnItemId.make("item:other") }),
      0,
    );
    assert.equal(claim(), 1);
  }).pipe(Effect.provide(Layer.fresh(layerTest))),
);

it.effect(
  "does not collide when concurrent thread_tail prepares claim after the first persists on a cold thread",
  () =>
    Effect.gen(function* () {
      const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
      const threadId = ThreadId.make("thread:concurrent-tail");
      const now = DateTime.makeUnsafe(Date.parse("2026-12-09T13:00:00.000Z"));
      const claimA = yield* positions.prepare({
        threadId,
        turnItemId: TurnItemId.make("item:tail:a"),
        runId: null,
        placement: "thread_tail",
        minOrdinalFloor: 4_000_000,
      });
      const claimB = yield* positions.prepare({
        threadId,
        turnItemId: TurnItemId.make("item:tail:b"),
        runId: null,
        placement: "thread_tail",
        minOrdinalFloor: 4_000_000,
      });
      const ordinalA = claimA();
      assert.equal(ordinalA, 4_000_001);
      positions.persisted({
        id: TurnItemId.make("item:tail:a"),
        threadId,
        runId: null,
        nodeId: NodeId.make("node:tail:a"),
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: ordinalA,
        status: "waiting",
        title: "Approval A",
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "approval_request",
        requestId: RuntimeRequestId.make("server-approval:dep:a:1"),
        requestKind: "command",
        prompt: "Approval A",
      });
      const ordinalB = claimB();
      assert.equal(ordinalB, 4_000_002);
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
);
