import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  antigravityPoolHealthForModel,
  antigravityPoolMembers,
  isAntigravityAccountPoolingEnabled,
  isAntigravityInstanceId,
} from "@t3tools/shared/antigravityPool";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AntigravityPoolRouter from "../provider/AntigravityPoolRouter.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { routineSpan } from "@t3tools/shared/observability";
import {
  ANTIGRAVITY_POOL_HANDOFF_COMMAND_PREFIX,
  MAX_ANTIGRAVITY_POOL_HANDOFF_AGE_MS,
  buildAntigravityPoolHandoffCommand,
  collectExhaustedAntigravityChainInstances,
  isEligibleAntigravityPoolHandoffCandidate,
} from "./antigravityPoolHandoff.ts";
import { limitRecoveryCommand, makeRefillTracker } from "./usageLimitRecovery.ts";

// Events that can make a thread a candidate or change its command; streaming items cannot.
const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

// Followed from here on: a window can be used up and refill before the next sweep.
const startsLimitWait = (event: OrchestrationV2DomainEvent) =>
  (event.type === "turn-item.updated" &&
    event.payload.type === "error" &&
    event.payload.failure.class === "usage_limit") ||
  (event.type === "thread.metadata-updated" && event.payload.limitRecovery?.autoResume === true);

// A reading can clear before the provider accepts work again, but must not start a retry loop.
const MAX_EARLY_TRIES = 3;

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const poolRouterOpt = yield* Effect.serviceOption(AntigravityPoolRouter.AntigravityPoolRouter);
  const providerRegistryOpt = Option.some(registry);
  const limitSourcesOpt = yield* Effect.serviceOption(UsageLimitSources.UsageLimitSources);
  const scope = yield* Effect.scope;
  // Null while no thread waits for a reset, so provider updates cost nothing then.
  let refills: ReturnType<typeof makeRefillTracker> | null = null;
  // Early tries per thread, read only while its latest one stands refused ahead of the same reset.
  const earlyTries = new Map<ThreadId, number>();
  let refillsSeen = 0;
  // The refill each thread last tried to resume on. One held back, as by a snooze, tries later.
  const refillsTried = new Map<ThreadId, number>();
  const due = DueHint.make();
  const attemptedPoolHandoffs = new Set<string>();
  const exhaustedPoolBackoffUntil = new Map<string, number>();
  const MAX_ATTEMPTED_POOL_HANDOFFS = 256;
  const MAX_POOL_HANDOFF_CANDIDATES_PER_SWEEP = 16;
  const MAX_POOL_HANDOFF_RUN_LOOKBACK = 16;
  const EXHAUSTED_POOL_FALLBACK_BACKOFF_MS = 60_000;
  const rememberAttemptedHandoff = (key: string) => {
    exhaustedPoolBackoffUntil.delete(key);
    if (
      attemptedPoolHandoffs.size >= MAX_ATTEMPTED_POOL_HANDOFFS &&
      !attemptedPoolHandoffs.has(key)
    ) {
      const oldest = attemptedPoolHandoffs.values().next().value;
      if (oldest !== undefined) attemptedPoolHandoffs.delete(oldest);
    }
    attemptedPoolHandoffs.add(key);
  };
  const rememberPoolBackoff = (key: string, untilMs: number) => {
    if (
      exhaustedPoolBackoffUntil.size >= MAX_ATTEMPTED_POOL_HANDOFFS &&
      !exhaustedPoolBackoffUntil.has(key)
    ) {
      const oldest = exhaustedPoolBackoffUntil.keys().next().value;
      if (oldest !== undefined) exhaustedPoolBackoffUntil.delete(oldest);
    }
    exhaustedPoolBackoffUntil.set(key, untilMs);
  };
  const followRefills = Effect.gen(function* () {
    if (refills !== null) return;
    const tracker = makeRefillTracker();
    refills = tracker;
    tracker.observe(yield* registry.getProviders, DateTime.toEpochMillis(yield* DateTime.now));
  });
  yield* forkParked(
    Stream.runForEach(orchestrator.streamReactorEvents("withTurnItems"), (event) =>
      affectsLimitRecovery(event)
        ? Effect.andThen(due.invalidate, startsLimitWait(event) ? followRefills : Effect.void)
        : Effect.void,
    ),
  );
  yield* forkParked(
    Stream.runForEach(settings.streamChanges, () =>
      Effect.sync(() => {
        exhaustedPoolBackoffUntil.clear();
      }).pipe(Effect.andThen(due.invalidate)),
    ),
  );
  // Idle accounts report no usage, so the worker asks while threads wait on them.
  const rereads = new Map<ProviderInstanceId, { atMs: number; running: boolean }>();
  // The latest failure per instance whose threads could still resume early.
  let waitingSince = new Map<ProviderInstanceId, number>();
  let minIntervalMs = 0;
  let nextAt = Infinity;
  const rereadAt = (instanceId: ProviderInstanceId, sinceMs: number, nowMs: number) => {
    const attempt = rereads.get(instanceId);
    return attempt?.running || refills === null
      ? Infinity
      : refills.rereadAt(instanceId, sinceMs, attempt?.atMs ?? -Infinity, minIntervalMs, nowMs);
  };
  const observe = Effect.fnUntraced(function* (providers: ReadonlyArray<ServerProvider>) {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (refills?.observe(providers, nowMs)) {
      refillsSeen++;
      yield* due.invalidate;
    } else if (
      waitingSince.entries().some(([id, sinceMs]) => rereadAt(id, sinceMs, nowMs) < nextAt)
    )
      yield* due.invalidate;
  });
  yield* forkParked(Stream.runForEach(registry.streamChanges, observe));
  const reread = Effect.fnUntraced(function* (instanceId: ProviderInstanceId, atMs: number) {
    const attempt = { atMs, running: true };
    rereads.set(instanceId, attempt);
    yield* registry.refreshUsageLimits(instanceId).pipe(
      Effect.ignoreCause({ log: true }),
      Effect.andThen(Effect.flatMap(registry.getProviders, observe)),
      Effect.ensuring(
        Effect.suspend(() => {
          attempt.running = false;
          return due.invalidate;
        }),
      ),
      Effect.forkIn(scope),
    );
  });
  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const refill = refillsSeen;
    const preferences = yield* settings.getSettings;
    let acted = false;
    let earliestPoolRetryWakeMs: number | null = null;
    const notePoolRetryWake = (ms: number) => {
      if (ms > nowMs && (earliestPoolRetryWakeMs === null || ms < earliestPoolRetryWakeMs)) {
        earliestPoolRetryWakeMs = ms;
      }
    };
    const handedOffThreadIds = new Set<string>();

    if (
      isAntigravityAccountPoolingEnabled(preferences) &&
      Option.isSome(poolRouterOpt) &&
      Option.isSome(providerRegistryOpt)
    ) {
      const providers = yield* providerRegistryOpt.value.getProviders.pipe(
        Effect.orElseSucceed(() => []),
      );
      const activeLimits = yield* projections.getLimitRecoveryCandidates({
        now,
        autoResume: preferences.autoResumeLimitedThreads,
        snooze: preferences.snoozeLimitedThreads,
        activeLimitsOnly: true,
      });
      const pendingCandidates: Array<{
        readonly candidate: (typeof activeLimits)[number];
        readonly latestRunId: NonNullable<(typeof activeLimits)[number]["latestRunId"]>;
        readonly attemptKey: string;
        readonly failedAtMs: number;
      }> = [];
      for (const candidate of activeLimits) {
        if (!candidate.latestRunId) continue;
        if (!isAntigravityInstanceId(providers, candidate.providerInstanceId)) continue;
        if (
          candidate.status !== "failed" ||
          candidate.lastErrorClass !== "usage_limit" ||
          candidate.archivedAt !== null ||
          candidate.settledOverride === "settled" ||
          candidate.pendingRuntimeRequest !== null ||
          (candidate.limitRecovery?.runId === candidate.latestRunId &&
            candidate.limitRecovery.autoResume === false) ||
          (candidate.snoozedUntil != null && DateTime.toEpochMillis(candidate.snoozedUntil) > nowMs)
        ) {
          continue;
        }
        const attemptKey = `${candidate.id}:${candidate.latestRunId}`;
        if (attemptedPoolHandoffs.has(attemptKey)) continue;
        const backoffUntil = exhaustedPoolBackoffUntil.get(attemptKey);
        if (backoffUntil !== undefined && backoffUntil > nowMs) {
          notePoolRetryWake(backoffUntil);
          continue;
        }
        const failedAtMs = DateTime.toEpochMillis(
          candidate.latestRunCompletedAt ?? candidate.latestRunRequestedAt ?? candidate.updatedAt,
        );
        if (
          !Number.isFinite(failedAtMs) ||
          nowMs - failedAtMs > MAX_ANTIGRAVITY_POOL_HANDOFF_AGE_MS
        ) {
          rememberAttemptedHandoff(attemptKey);
          continue;
        }
        if (pendingCandidates.length >= MAX_POOL_HANDOFF_CANDIDATES_PER_SWEEP) {
          acted = true;
          break;
        }
        pendingCandidates.push({
          candidate,
          latestRunId: candidate.latestRunId,
          attemptKey,
          failedAtMs,
        });
      }
      const batchChildIds = pendingCandidates.map((entry) => entry.candidate.id);
      const parentCache = new Map<
        ThreadId,
        {
          readonly thread: OrchestrationV2AppThread;
          readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
        } | null
      >();
      for (const { candidate, latestRunId, attemptKey, failedAtMs } of pendingCandidates) {
        const records = yield* projections
          .getThreadRecords(candidate.id, ["runs", "turnItems"], {
            latestRunLimit: MAX_POOL_HANDOFF_RUN_LOOKBACK,
            turnItemTypes: ["error"],
            turnItemStatuses: ["failed"],
          })
          .pipe(Effect.option);
        if (Option.isNone(records)) continue;
        const { thread, runs, turnItems } = records.value;
        if (
          !isEligibleAntigravityPoolHandoffCandidate({
            candidate,
            thread,
            hasPendingRuntimeRequest: candidate.pendingRuntimeRequest !== null,
            providers,
            nowMs,
          })
        ) {
          continue;
        }
        if (thread.lineage.relationshipToParent === "subagent" && thread.lineage.parentThreadId) {
          const parentId = thread.lineage.parentThreadId;
          let parentRecords = parentCache.get(parentId);
          if (parentRecords === undefined) {
            const loaded = yield* projections
              .getThreadRecords(parentId, ["subagents"], {
                subagentChildThreadIds: batchChildIds,
              })
              .pipe(Effect.option);
            parentRecords = Option.isSome(loaded)
              ? { thread: loaded.value.thread, subagents: loaded.value.subagents }
              : null;
            parentCache.set(parentId, parentRecords);
          }
          if (parentRecords !== null) {
            const { thread: parentThread, subagents } = parentRecords;
            if (
              parentThread.archivedAt !== null ||
              parentThread.deletedAt !== null ||
              parentThread.settledOverride === "settled"
            ) {
              rememberAttemptedHandoff(attemptKey);
              continue;
            }
            const failedRun = runs.find((run) => run.id === candidate.latestRunId);
            const matchingTask =
              (failedRun?.delegatedTaskId !== undefined
                ? subagents.find((task) => task.id === failedRun.delegatedTaskId)
                : undefined) ??
              [...subagents]
                .filter((task) => task.childThreadId === thread.id)
                .sort(
                  (left, right) =>
                    DateTime.toEpochMillis(right.updatedAt) -
                    DateTime.toEpochMillis(left.updatedAt),
                )[0];
            if (
              matchingTask !== undefined &&
              (matchingTask.status === "cancelled" ||
                matchingTask.cancelledRunId !== undefined ||
                matchingTask.completionDelivery?.state === "disposed")
            ) {
              rememberAttemptedHandoff(attemptKey);
              continue;
            }
          }
        }
        yield* poolRouterOpt.value.recordQuotaFailure({
          instanceId: thread.providerInstanceId,
          resetAt: candidate.usageLimitResetAt,
        });
        const tried = collectExhaustedAntigravityChainInstances({
          currentInstanceId: thread.providerInstanceId,
          runs,
          turnItems,
        });
        const members = antigravityPoolMembers(providers, preferences, thread.projectId);
        if (members.every((member) => tried.has(member.instanceId))) {
          rememberAttemptedHandoff(attemptKey);
          continue;
        }
        const targetInstanceId = yield* poolRouterOpt.value.selectAccount({
          model: thread.modelSelection.model,
          projectId: thread.projectId,
          excludeInstanceIds: tried,
          routingKey: `${ANTIGRAVITY_POOL_HANDOFF_COMMAND_PREFIX}${thread.id}:${candidate.latestRunId}`,
        });
        if (targetInstanceId === null || targetInstanceId === thread.providerInstanceId) {
          const expiresAtMs = failedAtMs + MAX_ANTIGRAVITY_POOL_HANDOFF_AGE_MS;
          const nextCooldownMs = yield* poolRouterOpt.value.nextCooldownExpiryMs;
          const usageLimitSources = Option.isSome(limitSourcesOpt)
            ? yield* limitSourcesOpt.value.current.pipe(Effect.orElseSucceed(() => []))
            : [];
          const poolHealth = antigravityPoolHealthForModel({
            providers,
            now: nowMs,
            model: thread.modelSelection.model,
            settings: preferences,
            projectId: thread.projectId,
            usageLimitSources,
          });
          const earliestResetMs = poolHealth.earliestResetAt
            ? Date.parse(poolHealth.earliestResetAt)
            : Number.NaN;
          const retryCandidates = [
            nextCooldownMs !== null && nextCooldownMs > nowMs ? nextCooldownMs : null,
            Number.isFinite(earliestResetMs) && earliestResetMs > nowMs ? earliestResetMs : null,
          ].filter((value): value is number => value !== null);
          const nextRetryMs = Math.min(
            expiresAtMs,
            retryCandidates.length > 0
              ? Math.min(...retryCandidates)
              : nowMs + EXHAUSTED_POOL_FALLBACK_BACKOFF_MS,
          );
          if (nextRetryMs > nowMs && nextRetryMs < expiresAtMs) {
            rememberPoolBackoff(attemptKey, nextRetryMs);
            notePoolRetryWake(nextRetryMs);
          } else {
            rememberAttemptedHandoff(attemptKey);
          }
          continue;
        }
        rememberAttemptedHandoff(attemptKey);
        const handoffCommand = buildAntigravityPoolHandoffCommand({
          thread,
          failedRunId: latestRunId,
          targetInstanceId,
        });
        const dispatched = yield* threads.dispatch(handoffCommand).pipe(
          Effect.as(true),
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.antigravity-pool-handoff.dispatch-failed", {
              threadId: thread.id,
              targetInstanceId,
              cause,
            }).pipe(Effect.as(false)),
          ),
        );
        if (dispatched) {
          acted = true;
          handedOffThreadIds.add(thread.id);
        }
      }
    }

    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      includePendingResumes: true,
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
    });
    const waiting = new Map<ProviderInstanceId, number>();
    for (const thread of candidates) {
      if (handedOffThreadIds.has(thread.id)) continue;
      const tries =
        thread.refusedContinuationOfRunId === undefined ? 0 : (earlyTries.get(thread.id) ?? 0);
      // Another refusal without a reset would lose the one this thread still waits for.
      const mayResumeEarly = !thread.refusedWithoutReset && tries < MAX_EARLY_TRIES;
      const commandFor = (refilled: boolean, candidate = thread) =>
        limitRecoveryCommand(
          candidate,
          preferences.autoResumeLimitedThreads,
          nowMs,
          preferences.snoozeLimitedThreads,
          refilled,
        );
      const command = commandFor(
        refill > (refillsTried.get(thread.id) ?? 0) &&
          mayResumeEarly &&
          refills?.hasRefilled(thread, nowMs) === true,
      );
      if (command === null) {
        const { providerInstanceId, latestRunCompletedAt, snoozedUntil } = thread;
        // Reads go on through a snooze that ends before the reset, so its refill is not missed.
        const wakesEarly =
          snoozedUntil != null &&
          DateTime.toEpochMillis(snoozedUntil) < Date.parse(thread.usageLimitResetAt ?? "");
        if (
          mayResumeEarly &&
          latestRunCompletedAt != null &&
          commandFor(true, wakesEarly ? { ...thread, snoozedUntil: null } : thread)?.type ===
            "message.dispatch"
        )
          waiting.set(
            providerInstanceId,
            Math.max(
              waiting.get(providerInstanceId) ?? -Infinity,
              DateTime.toEpochMillis(latestRunCompletedAt),
            ),
          );
        continue;
      }
      // A failed early send waits for the reset or another refill instead of repeating every tick.
      const early =
        command.type === "message.dispatch" && Date.parse(thread.usageLimitResetAt ?? "") > nowMs;
      acted ||= !early;
      if (early) refillsTried.set(thread.id, refill);
      yield* Effect.gen(function* () {
        if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
          yield* orchestrator.autoArmLimitRecovery({
            commandId: command.commandId,
            threadId: command.threadId,
            limitRecovery: command.limitRecovery,
          });
        } else {
          yield* threads.dispatch(command);
          if (early) earlyTries.set(thread.id, tries + 1);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
            threadId: thread.id,
            cause,
          }),
        ),
      );
    }
    waitingSince = waiting;
    minIntervalMs = Duration.toMillis(
      resolveServerBackgroundActivitySettings(preferences).providerHealthRefreshInterval,
    );
    if (waiting.size > 0) yield* followRefills;
    let rereadDueAt = Infinity;
    for (const [instanceId, attempt] of rereads)
      if (!attempt.running && !waiting.has(instanceId)) rereads.delete(instanceId);
    for (const [instanceId, sinceMs] of waiting) {
      const at = rereadAt(instanceId, sinceMs, nowMs);
      if (at <= nowMs) yield* reread(instanceId, nowMs);
      else rereadDueAt = Math.min(rereadDueAt, at);
    }
    // A sweep that acted, or failed to, re-checks on the next tick.
    if (acted) return;
    const wakeAt = yield* projections.getLimitRecoveryWakeAt(now);
    if (wakeAt !== null) yield* followRefills;
    // A thread that began waiting during this sweep keeps its readings.
    else if ((yield* due.version) === readVersion) refills = null;
    nextAt = Math.min(wakeAt ?? Infinity, rereadDueAt, earliestPoolRetryWakeMs ?? Infinity);
    yield* due.record(readVersion, nextAt, nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
