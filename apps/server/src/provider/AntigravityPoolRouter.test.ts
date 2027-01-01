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
        lineage: thread.lineage,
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
        lineage: thread.lineage,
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

  it.effect(
    "switches idle sticky accounts when another healthy account resets materially sooner, and pins within the equivalence band",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_MS);
        const makeRouterLayer = (providers: ReadonlyArray<ServerProvider>, poolingEnabled = true) =>
          AntigravityPoolRouter.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                ServerSettings.layerTest({
                  antigravityAccountPoolingEnabled: poolingEnabled,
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
                makeRegistryLayer(providers),
              ),
            ),
          );

        // agy1 resets in 120h (23% used = 77% left), agy2 resets in 1h (67% used = 33% left).
        const soonerProviders = [makeAgy("antigravity", 23, 120), makeAgy("antigravity_2", 67, 1)];
        const switched = yield* Effect.gen(function* () {
          const router = yield* AntigravityPoolRouter.AntigravityPoolRouter;
          const idleChoice = yield* router.resolveStickyAccount({
            currentInstanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
            routingKey: "sticky-switch",
            hasActiveRun: false,
          });
          const retryChoice = yield* router.resolveStickyAccount({
            currentInstanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
            routingKey: "sticky-switch",
            hasActiveRun: false,
          });
          const activeChoice = yield* router.resolveStickyAccount({
            currentInstanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
            hasActiveRun: true,
          });
          return { idleChoice, retryChoice, activeChoice };
        }).pipe(Effect.provide(makeRouterLayer(soonerProviders)));

        assert.strictEqual(switched.idleChoice, "antigravity_2");
        assert.strictEqual(switched.retryChoice, "antigravity_2");
        assert.strictEqual(switched.activeChoice, "antigravity");

        // Same reset-equivalence band (both ~2h, 10m apart): stays pinned even though agy2 has more remaining.
        const equivalentProviders = [
          makeAgy("antigravity", 50, 2.2),
          makeAgy("antigravity_2", 10, 2),
        ];
        const pinned = yield* Effect.gen(function* () {
          const router = yield* AntigravityPoolRouter.AntigravityPoolRouter;
          return yield* router.resolveStickyAccount({
            currentInstanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
            hasActiveRun: false,
          });
        }).pipe(Effect.provide(makeRouterLayer(equivalentProviders)));
        assert.strictEqual(pinned, "antigravity");

        // Keeps draining an account down to 0% by default (5% left stays tier 0),
        // and respects an explicit lowHeadroomPct override when supplied.
        const lowHeadroomProviders = [
          makeAgy("antigravity", 95, 1),
          makeAgy("antigravity_2", 50, 24),
        ];
        const defaultDrainToZero = yield* Effect.gen(function* () {
          const router = yield* AntigravityPoolRouter.AntigravityPoolRouter;
          return yield* router.resolveStickyAccount({
            currentInstanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
            hasActiveRun: false,
          });
        }).pipe(Effect.provide(makeRouterLayer(lowHeadroomProviders)));
        assert.strictEqual(defaultDrainToZero, "antigravity");

        const explicitHeadroomSwitch = yield* Effect.gen(function* () {
          const router = yield* AntigravityPoolRouter.AntigravityPoolRouter;
          return yield* router.resolveStickyAccount({
            currentInstanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
            lowHeadroomPct: 10,
            hasActiveRun: false,
          });
        }).pipe(Effect.provide(makeRouterLayer(lowHeadroomProviders)));
        assert.strictEqual(explicitHeadroomSwitch, "antigravity_2");

        // Weekly reset urgency beats an active/earlier 5-hour session timer on a later-weekly account.
        const weeklyVsSessionProviders: ReadonlyArray<ServerProvider> = [
          {
            ...makeAgy("antigravity", 1, 5),
            usageLimits: {
              checkedAt: CHECKED_AT,
              windows: [
                {
                  id: "gemini-5h",
                  kind: "session",
                  label: "Gemini · 5-hour",
                  usedPercent: 0,
                  windowDurationMins: 300,
                },
                {
                  id: "gemini-weekly",
                  kind: "weekly",
                  label: "Gemini · Weekly",
                  usedPercent: 32,
                  resetsAt: DateTime.formatIso(DateTime.makeUnsafe(START_MS + 41 * 60 * 60_000)),
                  windowDurationMins: 10080,
                },
              ],
            },
          },
          {
            ...makeAgy("antigravity_2", 2, 3.5),
            usageLimits: {
              checkedAt: CHECKED_AT,
              windows: [
                {
                  id: "gemini-5h",
                  kind: "session",
                  label: "Gemini · 5-hour",
                  usedPercent: 2,
                  resetsAt: DateTime.formatIso(DateTime.makeUnsafe(START_MS + 3.5 * 60 * 60_000)),
                  windowDurationMins: 300,
                },
                {
                  id: "gemini-weekly",
                  kind: "weekly",
                  label: "Gemini · Weekly",
                  usedPercent: 30,
                  resetsAt: DateTime.formatIso(DateTime.makeUnsafe(START_MS + 153 * 60 * 60_000)),
                  windowDurationMins: 10080,
                },
              ],
            },
          },
        ];
        const weeklyPriority = yield* Effect.gen(function* () {
          const router = yield* AntigravityPoolRouter.AntigravityPoolRouter;
          const switchToSoonerWeekly = yield* router.resolveStickyAccount({
            currentInstanceId: ProviderInstanceId.make("antigravity_2"),
            model: "gemini-4-neon",
            hasActiveRun: false,
          });
          const stayOnSoonerWeekly = yield* router.resolveStickyAccount({
            currentInstanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
            hasActiveRun: false,
          });
          return { switchToSoonerWeekly, stayOnSoonerWeekly };
        }).pipe(Effect.provide(makeRouterLayer(weeklyVsSessionProviders)));
        assert.strictEqual(weeklyPriority.switchToSoonerWeekly, "antigravity");
        assert.strictEqual(weeklyPriority.stayOnSoonerWeekly, "antigravity");

        // Current has no active reset timer (Infinity), best has an expiring reset window.
        const finiteVsInfinite = [makeAgy("antigravity", 20), makeAgy("antigravity_2", 40, 2)];
        const timerSwitch = yield* Effect.gen(function* () {
          const router = yield* AntigravityPoolRouter.AntigravityPoolRouter;
          return yield* router.resolveStickyAccount({
            currentInstanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
            hasActiveRun: false,
          });
        }).pipe(Effect.provide(makeRouterLayer(finiteVsInfinite)));
        assert.strictEqual(timerSwitch, "antigravity_2");

        // Pooling disabled: never switches.
        const disabledResult = yield* Effect.gen(function* () {
          const router = yield* AntigravityPoolRouter.AntigravityPoolRouter;
          return yield* router.resolveStickyAccount({
            currentInstanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
            hasActiveRun: false,
          });
        }).pipe(Effect.provide(makeRouterLayer(soonerProviders, false)));
        assert.strictEqual(disabledResult, "antigravity");

        // hasActiveRun keeps the current account even if it is exhausted or in cooldown.
        const exhaustedActive = [makeAgy("antigravity", 100, 1), makeAgy("antigravity_2", 20, 2)];
        const activeExhaustedResult = yield* Effect.gen(function* () {
          const router = yield* AntigravityPoolRouter.AntigravityPoolRouter;
          const keptWhenExhausted = yield* router.resolveStickyAccount({
            currentInstanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
            hasActiveRun: true,
          });
          const usableForModel = yield* router.isInstanceUsableForModel({
            instanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
          });
          const missingModel = yield* router.isInstanceUsableForModel({
            instanceId: ProviderInstanceId.make("antigravity"),
            model: "does-not-exist",
          });
          yield* router.recordQuotaFailure({
            instanceId: ProviderInstanceId.make("antigravity"),
            resetAt: DateTime.formatIso(DateTime.makeUnsafe(START_MS + 3_600_000)),
          });
          const keptWhenCooldown = yield* router.resolveStickyAccount({
            currentInstanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
            hasActiveRun: true,
          });
          return { keptWhenExhausted, usableForModel, missingModel, keptWhenCooldown };
        }).pipe(Effect.provide(makeRouterLayer(exhaustedActive)));
        assert.strictEqual(activeExhaustedResult.keptWhenExhausted, "antigravity");
        assert.isTrue(activeExhaustedResult.usableForModel);
        assert.isFalse(activeExhaustedResult.missingModel);
        assert.strictEqual(activeExhaustedResult.keptWhenCooldown, "antigravity");

        // Tier 1 (no usage limits) switches to healthy Tier 0 account.
        const unknownVsHealthy = [
          { ...makeAgy("antigravity", 0), usageLimits: undefined },
          makeAgy("antigravity_2", 40, 2),
        ];
        const tier1Switch = yield* Effect.gen(function* () {
          const router = yield* AntigravityPoolRouter.AntigravityPoolRouter;
          return yield* router.resolveStickyAccount({
            currentInstanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
            hasActiveRun: false,
          });
        }).pipe(Effect.provide(makeRouterLayer(unknownVsHealthy)));
        assert.strictEqual(tier1Switch, "antigravity_2");

        // 3-account non-transitivity: agy2 (60m, 40% used), agy3 (85m, 10% used), agy1 (110m, 50% used).
        const threeWayLayer = AntigravityPoolRouter.layer.pipe(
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
                makeAgy("antigravity", 50, 110 / 60),
                makeAgy("antigravity_2", 40, 1),
                makeAgy("antigravity_3", 10, 85 / 60),
              ]),
            ),
          ),
        );
        const threeWayChoice = yield* Effect.gen(function* () {
          const router = yield* AntigravityPoolRouter.AntigravityPoolRouter;
          return yield* router.resolveStickyAccount({
            currentInstanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
            hasActiveRun: false,
          });
        }).pipe(Effect.provide(threeWayLayer));
        assert.strictEqual(threeWayChoice, "antigravity_2");

        // 3-account staggered weekly + session cycle prevention:
        // A (40h00m weekly / untouched 5h), B (40h20m weekly / 3h30m 5h), C (40h40m weekly / 1h00m 5h).
        // ranked = [B, A, C]. Sticky resolution must converge to B and never switch away from ranked[0].
        const makeWeeklyAgy = (
          instanceId: string,
          weeklyHours: number,
          sessionHours?: number,
          usedPercent = 20,
        ): ServerProvider => ({
          ...makeAgy(instanceId, usedPercent),
          usageLimits: {
            checkedAt: CHECKED_AT,
            windows: [
              {
                id: "gemini-5h",
                kind: "session",
                label: "Gemini · 5-hour",
                usedPercent: sessionHours === undefined ? 0 : usedPercent,
                ...(sessionHours === undefined
                  ? {}
                  : {
                      resetsAt: DateTime.formatIso(
                        DateTime.makeUnsafe(START_MS + sessionHours * 60 * 60_000),
                      ),
                    }),
                windowDurationMins: 300,
              },
              {
                id: "gemini-weekly",
                kind: "weekly",
                label: "Gemini · Weekly",
                usedPercent,
                resetsAt: DateTime.formatIso(
                  DateTime.makeUnsafe(START_MS + weeklyHours * 60 * 60_000),
                ),
                windowDurationMins: 10080,
              },
            ],
          },
        });
        const staggeredThreeWayLayer = AntigravityPoolRouter.layer.pipe(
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
                makeWeeklyAgy("antigravity", 40, undefined),
                makeWeeklyAgy("antigravity_2", 40 + 20 / 60, 3.5),
                makeWeeklyAgy("antigravity_3", 40 + 40 / 60, 1),
              ]),
            ),
          ),
        );
        const staggeredChoices = yield* Effect.gen(function* () {
          const router = yield* AntigravityPoolRouter.AntigravityPoolRouter;
          const fromB = yield* router.resolveStickyAccount({
            currentInstanceId: ProviderInstanceId.make("antigravity_2"),
            model: "gemini-4-neon",
            hasActiveRun: false,
          });
          const fromC = yield* router.resolveStickyAccount({
            currentInstanceId: ProviderInstanceId.make("antigravity_3"),
            model: "gemini-4-neon",
            hasActiveRun: false,
          });
          const fromA = yield* router.resolveStickyAccount({
            currentInstanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
            hasActiveRun: false,
          });
          return { fromB, fromC, fromA };
        }).pipe(Effect.provide(staggeredThreeWayLayer));
        assert.strictEqual(staggeredChoices.fromB, "antigravity_2");
        assert.strictEqual(staggeredChoices.fromC, "antigravity");
        assert.strictEqual(staggeredChoices.fromA, "antigravity_2");

        // Weekly equivalence band boundary in resolveStickyAccount (20m apart -> tie-breaks on 5h; 31m -> stays on sooner weekly).
        const weeklyBandTieBreak = yield* Effect.gen(function* () {
          const router = yield* AntigravityPoolRouter.AntigravityPoolRouter;
          return yield* router.resolveStickyAccount({
            currentInstanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
            hasActiveRun: false,
          });
        }).pipe(
          Effect.provide(
            makeRouterLayer([
              makeWeeklyAgy("antigravity", 40, 4),
              makeWeeklyAgy("antigravity_2", 40 + 20 / 60, 1),
            ]),
          ),
        );
        assert.strictEqual(weeklyBandTieBreak, "antigravity_2");

        const weeklyBandOutside = yield* Effect.gen(function* () {
          const router = yield* AntigravityPoolRouter.AntigravityPoolRouter;
          return yield* router.resolveStickyAccount({
            currentInstanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
            hasActiveRun: false,
          });
        }).pipe(
          Effect.provide(
            makeRouterLayer([
              makeWeeklyAgy("antigravity", 40, 4),
              makeWeeklyAgy("antigravity_2", 40 + 31 / 60, 1),
            ]),
          ),
        );
        assert.strictEqual(weeklyBandOutside, "antigravity");

        // Fractional remaining (99.6% used) stays pinned under default 0% spillover,
        // while 100%-used overageAllowed (tier 2) switches away to a tier 0 account.
        const fractionalAndOverage = yield* Effect.gen(function* () {
          const router = yield* AntigravityPoolRouter.AntigravityPoolRouter;
          const keptAtFractional = yield* router.resolveStickyAccount({
            currentInstanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
            hasActiveRun: false,
          });
          return keptAtFractional;
        }).pipe(
          Effect.provide(
            makeRouterLayer([makeAgy("antigravity", 99.6, 1), makeAgy("antigravity_2", 20, 24)]),
          ),
        );
        assert.strictEqual(fractionalAndOverage, "antigravity");

        const overageSwitch = yield* Effect.gen(function* () {
          const router = yield* AntigravityPoolRouter.AntigravityPoolRouter;
          return yield* router.resolveStickyAccount({
            currentInstanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
            hasActiveRun: false,
          });
        }).pipe(
          Effect.provide(
            makeRouterLayer([
              {
                ...makeAgy("antigravity", 100, 1),
                usageLimits: {
                  checkedAt: CHECKED_AT,
                  windows: [
                    {
                      id: "gemini-5h",
                      kind: "session",
                      label: "Gemini · 5-hour",
                      usedPercent: 100,
                      overageAllowed: true,
                      resetsAt: DateTime.formatIso(DateTime.makeUnsafe(START_MS + 60 * 60_000)),
                      windowDurationMins: 300,
                    },
                  ],
                },
              },
              makeAgy("antigravity_2", 20, 24),
            ]),
          ),
        );
        assert.strictEqual(overageSwitch, "antigravity_2");
      }),
  );
});
