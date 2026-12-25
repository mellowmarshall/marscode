import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  ShipQueueThreadHold,
} from "@t3tools/contracts/orchestrationV2";
import { isEnded, listJobIds, readJob } from "@t3tools/ship-queue/jobStore";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { isSystemSentinelThread } from "./ServerApprovalThreadTarget.ts";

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
}) {
  const { queueRoot, threads, findThread } = input;
  const applied = new Set<string>();
  let rebuilt = false;
  let commandSeq = 0;

  const apply = Effect.fn("ShipQueueThreadHold.apply")(function* (
    threadId: string,
    jobs: ReadonlyArray<ShipQueueThreadHold>,
  ) {
    const key = holdKey(jobs);
    const thread = yield* findThread(ThreadId.make(threadId)).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (thread === null || thread.deletedAt !== null) {
      applied.delete(threadId);
      return;
    }
    const archived = thread.archivedAt !== null;
    const target = archived ? [] : jobs;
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
