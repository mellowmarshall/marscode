import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Command,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { isAntigravityInstanceId } from "@t3tools/shared/antigravityPool";
import * as DateTime from "effect/DateTime";

import type * as ProjectionStore from "./ProjectionStore.ts";

export const ANTIGRAVITY_POOL_HANDOFF_COMMAND_PREFIX = "agy-pool-handoff:";
export const MAX_ANTIGRAVITY_POOL_HANDOFF_AGE_MS = 15 * 60_000;

export function isAntigravityPoolHandoffCommandId(commandId: string): boolean {
  return commandId.startsWith(ANTIGRAVITY_POOL_HANDOFF_COMMAND_PREFIX);
}

export function isEligibleAntigravityPoolHandoffCandidate(input: {
  readonly candidate: ProjectionStore.ProjectionLimitRecoveryCandidate;
  readonly thread: OrchestrationV2AppThread;
  readonly hasPendingRuntimeRequest: boolean;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly nowMs: number;
}): boolean {
  const { candidate, thread, hasPendingRuntimeRequest, providers, nowMs } = input;
  if (candidate.status !== "failed" || candidate.lastErrorClass !== "usage_limit") return false;
  if (!candidate.latestRunId) return false;
  if (thread.deletedAt !== null || thread.archivedAt !== null) return false;
  if (thread.settledOverride === "settled") return false;
  if (thread.handoff?.state === "departed") return false;
  if (hasPendingRuntimeRequest) return false;
  if (
    thread.limitRecovery?.runId === candidate.latestRunId &&
    thread.limitRecovery.autoResume === false
  ) {
    return false;
  }
  if (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs) {
    return false;
  }
  if (thread.providerInstanceId !== candidate.providerInstanceId) return false;
  if (!isAntigravityInstanceId(providers, thread.providerInstanceId)) return false;

  const failedAtMs = DateTime.toEpochMillis(
    candidate.latestRunCompletedAt ?? candidate.latestRunRequestedAt ?? candidate.updatedAt,
  );
  if (!Number.isFinite(failedAtMs) || nowMs - failedAtMs > MAX_ANTIGRAVITY_POOL_HANDOFF_AGE_MS) {
    return false;
  }
  return true;
}

function runFailedWithUsageLimit(
  run: OrchestrationV2Run,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
): boolean {
  if (run.status !== "failed") return false;
  return turnItems.some(
    (item) =>
      item.runId === run.id &&
      item.type === "error" &&
      item.status === "failed" &&
      item.failure.class === "usage_limit",
  );
}

export function collectExhaustedAntigravityChainInstances(input: {
  readonly currentInstanceId: ProviderInstanceId;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
}): ReadonlySet<string> {
  const tried = new Set<string>([input.currentInstanceId]);
  const executed = [...input.runs]
    .filter(
      (run) => run.status !== "queued" && !(run.status === "cancelled" && run.startedAt === null),
    )
    .sort((left, right) => {
      const leftAt = left.completedAt
        ? DateTime.toEpochMillis(left.completedAt)
        : Number.MAX_SAFE_INTEGER;
      const rightAt = right.completedAt
        ? DateTime.toEpochMillis(right.completedAt)
        : Number.MAX_SAFE_INTEGER;
      if (leftAt !== rightAt) return rightAt - leftAt;
      return right.ordinal - left.ordinal;
    });

  for (const run of executed) {
    if (!runFailedWithUsageLimit(run, input.turnItems)) break;
    tried.add(run.providerInstanceId);
  }
  return tried;
}

export function buildAntigravityPoolHandoffCommand(input: {
  readonly thread: OrchestrationV2AppThread;
  readonly failedRunId: NonNullable<
    ProjectionStore.ProjectionLimitRecoveryCandidate["latestRunId"]
  >;
  readonly targetInstanceId: ProviderInstanceId;
}): OrchestrationV2Command {
  const identity = `${ANTIGRAVITY_POOL_HANDOFF_COMMAND_PREFIX}${input.thread.id}:${input.failedRunId}:${input.targetInstanceId}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(identity),
    messageId: MessageId.make(identity),
    threadId: input.thread.id,
    modelSelection: {
      ...input.thread.modelSelection,
      instanceId: input.targetInstanceId,
    },
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}
