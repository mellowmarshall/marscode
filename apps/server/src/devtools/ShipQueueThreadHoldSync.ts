import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  ShipQueueThreadHold,
} from "@t3tools/contracts/orchestrationV2";
import { isEnded, listJobIds, readJob } from "@t3tools/ship-queue/jobStore";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { isSystemSentinelThread } from "./ServerApprovalThreadTarget.ts";

export type ShipQueueHoldSource = "local" | "remote";

export interface ShipQueueHoldCoordinator {
  readonly withLock: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly setSourceHolds: (
    source: ShipQueueHoldSource,
    threadId: string,
    jobs: ReadonlyArray<ShipQueueThreadHold>,
  ) => ReadonlyArray<ShipQueueThreadHold>;
  readonly getSourceThreadIds: (source: ShipQueueHoldSource) => ReadonlySet<string>;
}

/**
 * Coordinates `thread.shipQueueJobs` across local and PeerLink-remote reconcilers so neither source
 * clobbers holds owned by the other on a host that has both local history and a configured controller.
 */
export function createShipQueueHoldCoordinator(): ShipQueueHoldCoordinator {
  const lock = Semaphore.makeUnsafe(1);
  const bySource: Record<ShipQueueHoldSource, Map<string, ReadonlyArray<ShipQueueThreadHold>>> = {
    local: new Map(),
    remote: new Map(),
  };
  return {
    withLock: (effect) => lock.withPermits(1)(effect),
    setSourceHolds(source, threadId, jobs) {
      const map = bySource[source];
      if (jobs.length === 0) map.delete(threadId);
      else map.set(threadId, jobs);
      const merged: ShipQueueThreadHold[] = [];
      const seen = new Set<string>();
      for (const item of bySource.local.get(threadId) ?? []) {
        if (seen.has(item.jobId)) continue;
        seen.add(item.jobId);
        merged.push(item);
      }
      for (const item of bySource.remote.get(threadId) ?? []) {
        const jobId = seen.has(item.jobId) ? `remote:${item.jobId}` : item.jobId;
        if (seen.has(jobId)) continue;
        seen.add(jobId);
        merged.push(jobId === item.jobId ? item : { ...item, jobId });
      }
      return merged;
    },
    getSourceThreadIds(source) {
      return new Set(bySource[source].keys());
    },
  };
}

const holdKey = (jobs: ReadonlyArray<ShipQueueThreadHold>) =>
  jobs.map((job) => job.jobId).join(",");

function openHoldsByThread(queueRoot: string): Map<string, Array<ShipQueueThreadHold>> {
  const holds = new Map<string, Array<ShipQueueThreadHold>>();
  for (const id of listJobIds(queueRoot, { open: true })) {
    const job = readJob(queueRoot, id);
    const threadId = job?.thread_id?.trim();
    if (
      !job ||
      isEnded(job) ||
      !threadId ||
      isSystemSentinelThread(threadId) ||
      job.origin_environment_id
    ) {
      continue;
    }
    const title = job.title.trim();
    holds.set(threadId, [
      ...(holds.get(threadId) ?? []),
      { jobId: id, ...(title ? { title } : {}) },
    ]);
  }
  return holds;
}

function boundThreadIds(queueRoot: string): Set<string> {
  const threadIds = new Set<string>();
  for (const id of listJobIds(queueRoot)) {
    const job = readJob(queueRoot, id);
    const threadId = job?.thread_id?.trim();
    if (threadId && !isSystemSentinelThread(threadId) && !job?.origin_environment_id) {
      threadIds.add(threadId);
    }
  }
  return threadIds;
}

export function makeShipQueueThreadHolds(input: {
  readonly queueRoot: string;
  readonly threads: ThreadManagement.ThreadManagementService["Service"];
  readonly findThread: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2AppThread | null, ProjectionStore.ProjectionStoreV2Error>;
  readonly holdCoordinator?: ShipQueueHoldCoordinator | undefined;
}) {
  const { queueRoot, threads, findThread, holdCoordinator } = input;
  const applied = new Set<string>();
  let rebuilt = false;
  let commandSeq = 0;

  const apply = Effect.fn("ShipQueueThreadHold.apply")(function* (
    threadId: string,
    jobs: ReadonlyArray<ShipQueueThreadHold>,
  ) {
    const run = Effect.gen(function* () {
      const key = holdKey(jobs);
      const thread = yield* findThread(ThreadId.make(threadId)).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (thread === null || thread.deletedAt !== null) {
        holdCoordinator?.setSourceHolds("local", threadId, []);
        applied.delete(threadId);
        return;
      }
      const archived = thread.archivedAt !== null;
      const localTarget = archived ? [] : jobs;
      const mergedTarget = holdCoordinator
        ? holdCoordinator.setSourceHolds("local", threadId, localTarget)
        : localTarget;
      const target = archived ? [] : mergedTarget;
      if (holdKey(thread.shipQueueJobs ?? []) !== holdKey(target)) {
        commandSeq += 1;
        const ms = yield* Clock.currentTimeMillis;
        yield* threads.dispatch({
          type: "thread.ship-queue-hold.set",
          commandId: CommandId.make(`server:ship-queue-hold:${threadId}:${ms}:${commandSeq}`),
          threadId: thread.id,
          jobs: [...target],
        });
      }
      if (key === "" || archived) applied.delete(threadId);
      else applied.add(threadId);
    });
    yield* holdCoordinator ? holdCoordinator.withLock(run) : run;
  });

  const reconcile = Effect.fn("ShipQueueThreadHold.reconcile")(function* () {
    const desired = openHoldsByThread(queueRoot);
    const candidates = new Set([...desired.keys(), ...applied]);
    if (!rebuilt) {
      for (const threadId of boundThreadIds(queueRoot)) candidates.add(threadId);
    }
    for (const threadId of candidates) {
      yield* apply(threadId, desired.get(threadId) ?? []).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Ship-queue thread hold was not updated", { threadId, cause }),
        ),
      );
    }
    rebuilt = true;
  });

  return { reconcile };
}
