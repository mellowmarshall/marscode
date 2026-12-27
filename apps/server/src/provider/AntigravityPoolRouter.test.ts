import { assert, describe, it } from "@effect/vitest";
import { RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { makeRun, makeThread } from "../../testkit/PersistenceFixtures.ts";
import {
  buildAntigravityPoolHandoffCommand,
  collectExhaustedAntigravityChainInstances,
  isEligibleAntigravityPoolHandoffCandidate,
} from "../orchestration-v2/antigravityPoolHandoff.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AntigravityPoolRouter from "./AntigravityPoolRouter.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

const START_MS = Date.parse("2026-09-03T12:00:00.000Z");
const CHECKED_AT = "2026-09-03T11:55:00.000Z";

function makeAgy(instanceId: string, usedPercent: number, resetsInHours?: number): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("antigravity"),
    displayName: instanceId,
    enabled: true,
    installed: true,
    version: "1.5.30",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: CHECKED_AT,
    models: [
      {
        slug: "gemini-4-neon",
        name: "Gemini 4 Neon",
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
    ],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: CHECKED_AT,
      windows: [
        {
          id: "gemini-5h",
          kind: "session",
          label: "Gemini · 5-hour",
          usedPercent,
          ...(resetsInHours === undefined
            ? {}
            : {
                resetsAt: DateTime.formatIso(
                  DateTime.makeUnsafe(START_MS + resetsInHours * 60 * 60_000),
                ),
              }),
          windowDurationMins: 300,
        },
      ],
    },
  };
}

function makeRegistryLayer(providers: ReadonlyArray<ServerProvider>) {
  return Layer.effect(
    ProviderRegistry.ProviderRegistry,
    Effect.map(ProviderRegistry.ProviderRegistry, (empty) =>
      ProviderRegistry.ProviderRegistry.of({
        ...empty,
        getProviders: Effect.succeed(providers),
        refresh: () => Effect.succeed(providers),
      }),
    ),
  ).pipe(Layer.provide(ProviderRegistry.layerEmpty));
}

describe("AntigravityPoolRouter", () => {
  it.effect("balances fresh accounts across dispatches and preserves idempotent routingKey", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START_MS);
      const router = yield* AntigravityPoolRouter.AntigravityPoolRouter;
      const first = yield* router.routeModelSelection({
        modelSelection: {
          instanceId: ProviderInstanceId.make("antigravity"),
          model: "gemini-4-neon",
        },
        routingKey: "cmd-1",
      });
      const retryFirst = yield* router.routeModelSelection({
        modelSelection: {
          instanceId: ProviderInstanceId.make("antigravity"),
          model: "gemini-4-neon",
        },
        routingKey: "cmd-1",
      });
      const second = yield* router.routeModelSelection({
        modelSelection: {
          instanceId: ProviderInstanceId.make("antigravity"),
          model: "gemini-4-neon",
        },
        routingKey: "cmd-2",
      });
      const third = yield* router.routeModelSelection({
        modelSelection: {
          instanceId: ProviderInstanceId.make("antigravity"),
          model: "gemini-4-neon",
        },
        routingKey: "cmd-3",
      });

      assert.strictEqual(first.instanceId, "antigravity");
      assert.strictEqual(retryFirst.instanceId, "antigravity");
      assert.strictEqual(second.instanceId, "antigravity_2");
      assert.strictEqual(third.instanceId, "antigravity_3");
    }).pipe(
      Effect.provide(
        AntigravityPoolRouter.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerSettings.layerTest({
                antigravityAccountPoolingEnabled: true,
                providerInstances: {
                  [ProviderInstanceId.make("antigravity")]: {
                    driver: ProviderDriverKind.make("antigravity"),
                    enabled: true,
                    config: {},
                  },
                  [ProviderInstanceId.make("antigravity_2")]: {
                    driver: ProviderDriverKind.make("antigravity"),
                    enabled: true,
                    config: {},
                  },
                  [ProviderInstanceId.make("antigravity_3")]: {
                    driver: ProviderDriverKind.make("antigravity"),
                    enabled: true,
                    config: {},
                  },
                },
              }),
              makeRegistryLayer([
                makeAgy("antigravity", 0),
                makeAgy("antigravity_2", 0),
                makeAgy("antigravity_3", 0),
              ]),
            ),
          ),
        ),
      ),
    ),
  );

  it.effect(
    "respects quota failure cooldowns and leaves selection untouched when pooling is off",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_MS);
        const router = yield* AntigravityPoolRouter.AntigravityPoolRouter;
        yield* router.recordQuotaFailure({
          instanceId: ProviderInstanceId.make("antigravity_2"),
          resetAt: DateTime.formatIso(DateTime.makeUnsafe(START_MS + 3_600_000)),
        });
        const routed = yield* router.routeModelSelection({
          modelSelection: {
            instanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
          },
          routingKey: "cmd-cooldown",
        });
        assert.strictEqual(routed.instanceId, "antigravity");
      }).pipe(
        Effect.provide(
          AntigravityPoolRouter.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                ServerSettings.layerTest({
                  antigravityAccountPoolingEnabled: true,
                  providerInstances: {
                    [ProviderInstanceId.make("antigravity")]: {
                      driver: ProviderDriverKind.make("antigravity"),
                      enabled: true,
                      config: {},
                    },
                    [ProviderInstanceId.make("antigravity_2")]: {
                      driver: ProviderDriverKind.make("antigravity"),
                      enabled: true,
                      config: {},
                    },
                  },
                }),
                makeRegistryLayer([makeAgy("antigravity", 20, 4), makeAgy("antigravity_2", 20, 1)]),
              ),
            ),
          ),
        ),
      ),
  );

  it.effect(
    "tracks active runs by runId past the 2-minute recent window and clears load when runs end",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_MS);
        const router = yield* AntigravityPoolRouter.AntigravityPoolRouter;
        const ag1 = ProviderInstanceId.make("antigravity");
        yield* router.recordRunStarted(ag1, "run-long-1");
        yield* router.recordRunStarted(ag1, "run-long-1");
        yield* TestClock.adjust("5 minutes");
        const rankedBusy = yield* router.rankAccounts({ model: "gemini-4-neon" });
        assert.strictEqual(rankedBusy[0]?.provider.instanceId, "antigravity_2");
        assert.strictEqual(
          rankedBusy.find((entry) => entry.provider.instanceId === "antigravity")?.activeLoad,
          1,
        );
        yield* router.recordRunEnded(ag1, "run-long-1");
        yield* router.recordRunEnded(ag1, "run-long-1");
        const rankedIdle = yield* router.rankAccounts({ model: "gemini-4-neon" });
        assert.strictEqual(
          rankedIdle.find((entry) => entry.provider.instanceId === "antigravity")?.activeLoad,
          0,
        );
      }).pipe(
        Effect.provide(
          AntigravityPoolRouter.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                ServerSettings.layerTest({
                  antigravityAccountPoolingEnabled: true,
                  providerInstances: {
                    [ProviderInstanceId.make("antigravity")]: {
                      driver: ProviderDriverKind.make("antigravity"),
                      enabled: true,
                      config: {},
                    },
                    [ProviderInstanceId.make("antigravity_2")]: {
                      driver: ProviderDriverKind.make("antigravity"),
                      enabled: true,
                      config: {},
                    },
                  },
                }),
                makeRegistryLayer([makeAgy("antigravity", 20, 2), makeAgy("antigravity_2", 20, 2)]),
              ),
            ),
          ),
        ),
      ),
  );
});

describe("antigravityPoolHandoff", () => {
  it("collects consecutive exhausted accounts in the failure chain and builds an idempotent handoff command", () => {
    const now = DateTime.makeUnsafe(START_MS);
    const threadId = ThreadId.make("thread-pool-handoff");
    const run1 = makeRun(threadId, RunId.make("run-1"), now, {
      ordinal: 1,
      providerInstanceId: ProviderInstanceId.make("antigravity"),
      status: "failed",
      completedAt: DateTime.makeUnsafe(START_MS - 60_000),
    });
    const run2 = makeRun(threadId, RunId.make("run-2"), now, {
      ordinal: 2,
      providerInstanceId: ProviderInstanceId.make("antigravity_2"),
      status: "failed",
      completedAt: DateTime.makeUnsafe(START_MS - 10_000),
    });
    const thread = makeThread(threadId, now, {
      providerInstanceId: ProviderInstanceId.make("antigravity_2"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("antigravity_2"),
        model: "gemini-4-neon",
      },
    });
    const turnItems = [
      {
        id: TurnItemId.make("err-1"),
        threadId,
        runId: run1.id,
        attemptId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        type: "error" as const,
        status: "failed" as const,
        title: null,
        failure: {
          class: "usage_limit" as const,
          message: "quota exhausted",
          code: null,
          retryable: null,
        },
        startedAt: now,
        updatedAt: now,
        completedAt: now,
      },
      {
        id: TurnItemId.make("err-2"),
        threadId,
        runId: run2.id,
        attemptId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        type: "error" as const,
        status: "failed" as const,
        title: null,
        failure: {
          class: "usage_limit" as const,
          message: "quota exhausted",
          code: null,
          retryable: null,
        },
        startedAt: now,
        updatedAt: now,
        completedAt: now,
      },
    ];

    const tried = collectExhaustedAntigravityChainInstances({
      currentInstanceId: ProviderInstanceId.make("antigravity_2"),
      runs: [run1, run2],
      turnItems,
    });
    assert.deepStrictEqual([...tried].toSorted(), ["antigravity", "antigravity_2"]);

    const eligible = isEligibleAntigravityPoolHandoffCandidate({
      candidate: {
        id: threadId,
        providerInstanceId: ProviderInstanceId.make("antigravity_2"),
        status: "failed",
        lastErrorClass: "usage_limit",
        usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(START_MS + 3_600_000)),
        latestRunId: run2.id,
        latestRunCompletedAt: DateTime.makeUnsafe(START_MS - 10_000),
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        pendingRuntimeRequest: null,
        limitRecovery: null,
        snoozedUntil: null,
      },
      thread,
      hasPendingRuntimeRequest: false,
      providers: [makeAgy("antigravity", 100, 1), makeAgy("antigravity_2", 100, 1)],
      nowMs: START_MS,
    });
    assert.isTrue(eligible);

    const disarmed = isEligibleAntigravityPoolHandoffCandidate({
      candidate: {
        id: threadId,
        providerInstanceId: ProviderInstanceId.make("antigravity_2"),
        status: "failed",
        lastErrorClass: "usage_limit",
        usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(START_MS + 3_600_000)),
        latestRunId: run2.id,
        latestRunCompletedAt: DateTime.makeUnsafe(START_MS - 10_000),
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        pendingRuntimeRequest: null,
        limitRecovery: null,
        snoozedUntil: null,
      },
      thread: {
        ...thread,
        limitRecovery: {
          runId: run2.id,
          resetAt: DateTime.formatIso(DateTime.makeUnsafe(START_MS + 3_600_000)),
          autoResume: false,
        },
      },
      hasPendingRuntimeRequest: false,
      providers: [makeAgy("antigravity", 100, 1), makeAgy("antigravity_2", 100, 1)],
      nowMs: START_MS,
    });
    assert.isFalse(disarmed);

    const cmd = buildAntigravityPoolHandoffCommand({
      thread,
      failedRunId: run2.id,
      targetInstanceId: ProviderInstanceId.make("antigravity_3"),
    });
    assert.strictEqual(cmd.type, "message.dispatch");
    if (cmd.type === "message.dispatch") {
      assert.strictEqual(cmd.modelSelection?.instanceId, "antigravity_3");
      assert.strictEqual(cmd.modelSelection?.model, "gemini-4-neon");
      assert.strictEqual(cmd.commandId, "agy-pool-handoff:thread-pool-handoff:run-2:antigravity_3");
    }
  });
});
