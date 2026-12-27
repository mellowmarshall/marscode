import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import {
  antigravityPoolHealthForModel,
  antigravityPoolMembers,
  isAntigravityAccountPoolingEnabled,
  isAntigravityInstanceId,
} from "@t3tools/shared/antigravityPool";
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
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";

// Events that can make a thread a candidate or change its command; streaming items cannot.
const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const poolRouterOpt = yield* Effect.serviceOption(AntigravityPoolRouter.AntigravityPoolRouter);
  const providerRegistryOpt = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const limitSourcesOpt = yield* Effect.serviceOption(UsageLimitSources.UsageLimitSources);
  const due = DueHint.make();
  const attemptedPoolHandoffs = new Set<string>();
  const exhaustedPoolBackoffUntil = new Map<string, number>();
  const MAX_ATTEMPTED_POOL_HANDOFFS = 256;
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
  yield* forkParked(
    Stream.runForEach(orchestrator.streamReactorEvents("withTurnItems"), (event) =>
      affectsLimitRecovery(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(
    Stream.runForEach(settings.streamChanges, () =>
      Effect.sync(() => {
        exhaustedPoolBackoffUntil.clear();
      }).pipe(Effect.andThen(due.invalidate)),
    ),
  );
  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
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
      for (const candidate of activeLimits) {
        if (!candidate.latestRunId) continue;
        if (!isAntigravityInstanceId(providers, candidate.providerInstanceId)) continue;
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
        const records = yield* projections
          .getThreadRecords(candidate.id, ["runs", "turnItems", "runtimeRequests"], {
            turnItemTypes: ["error"],
            turnItemStatuses: ["failed"],
            runtimeRequestStatuses: ["pending"],
          })
          .pipe(Effect.option);
        if (Option.isNone(records)) continue;
        const { thread, runs, turnItems, runtimeRequests } = records.value;
        if (
          !isEligibleAntigravityPoolHandoffCandidate({
            candidate,
            thread,
            hasPendingRuntimeRequest: runtimeRequests.length > 0,
            providers,
            nowMs,
          })
        ) {
          continue;
        }
        if (thread.lineage.relationshipToParent === "subagent" && thread.lineage.parentThreadId) {
          const parentRecordsOpt = yield* projections
            .getThreadRecords(thread.lineage.parentThreadId, ["subagents"], {
              subagentChildThreadIds: [thread.id],
            })
            .pipe(Effect.option);
          if (Option.isSome(parentRecordsOpt)) {
            const { thread: parentThread, subagents } = parentRecordsOpt.value;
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
          failedRunId: candidate.latestRunId,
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
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
    });
    for (const thread of candidates) {
      if (handedOffThreadIds.has(thread.id)) continue;
      const command = limitRecoveryCommand(
        thread,
        preferences.autoResumeLimitedThreads,
        nowMs,
        preferences.snoozeLimitedThreads,
      );
      if (command === null) continue;
      acted = true;
      yield* Effect.gen(function* () {
        if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
          yield* orchestrator.autoArmLimitRecovery({
            commandId: command.commandId,
            threadId: command.threadId,
            limitRecovery: command.limitRecovery,
          });
        } else {
          yield* threads.dispatch(command);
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
    // A sweep that acted, or failed to, re-checks on the next tick.
    if (acted) return;
    const wakeAt = yield* projections.getLimitRecoveryWakeAt(now);
    const nextWake =
      earliestPoolRetryWakeMs !== null
        ? Math.min(wakeAt ?? Infinity, earliestPoolRetryWakeMs)
        : (wakeAt ?? Infinity);
    yield* due.record(readVersion, nextWake, nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
