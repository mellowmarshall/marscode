import { CommandId, MessageId, ThreadId } from "@t3tools/contracts";
import { resolveQueueRoot } from "@t3tools/ship-queue/cli";
import { cancelRequested, hasLiveWatcher, isEnded, readJob } from "@t3tools/ship-queue/jobStore";
import {
  isProcessAlive as defaultIsProcessAlive,
  type ProcessIdentity,
} from "@t3tools/ship-queue/processIdentity";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import type { GuardThreadNotice } from "./GuardThreadNotice.ts";

export interface GuardThreadNotifierOptions {
  readonly shipQueueRootOverride?: string | undefined;
  readonly isProcessAlive?: ((identity: ProcessIdentity) => boolean) | undefined;
}

/**
 * Sends a guard decision into the requesting thread as a queued message, so an idle agent wakes
 * with what to re-run. Suppresses stale/redundant ship-queue wakes when the thread already has
 * active or background work, when a live `ship-queue watch` process is attached, or when the
 * referenced job already ended or was cancelled.
 */
export const makeGuardThreadNotifier = Effect.fn("GuardThreadNotifier.make")(function* (
  options?: GuardThreadNotifierOptions,
) {
  const threads = yield* Effect.serviceOption(ThreadManagement.ThreadManagementService);
  if (Option.isNone(threads)) return undefined;
  const queueRoot = options?.shipQueueRootOverride ?? resolveQueueRoot(process.env);
  const checkAlive = options?.isProcessAlive ?? defaultIsProcessAlive;
  const services = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(services);
  const send = Effect.fn("GuardThreadNotifier.send")(function* (notice: GuardThreadNotice) {
    const threadId = ThreadId.make(notice.threadId);
    const shell = yield* threads.value.getThreadShell(threadId);
    if (shell === null || shell.deletedAt !== null) return;
    if (notice.guard === "ship-queue" || Boolean(notice.jobId)) {
      const threadBusy =
        shell.activeRunId !== null ||
        shell.activityRunStatus != null ||
        (shell.pendingBackgroundTasks?.length ?? 0) > 0;
      if (threadBusy) return;
      if (notice.jobId) {
        const job = readJob(queueRoot, notice.jobId);
        if (!job) return;
        if (cancelRequested(queueRoot, notice.jobId)) return;
        const failedForThisDecision =
          job.state === "failed" &&
          ((notice.decision === "denied" && job.reason === "action_denied") ||
            (notice.decision === "expired" && job.reason === "action_expired"));
        if (isEnded(job) && !failedForThisDecision) return;
        if (hasLiveWatcher(queueRoot, notice.jobId, checkAlive)) return;
      }
    }
    const id = `guard-decision:${notice.requestId}:${notice.decision}`;
    const outcome =
      notice.decision === "approved"
        ? "completed"
        : notice.decision === "denied"
          ? "cancelled"
          : "failed";
    const summary =
      notice.decision === "approved"
        ? "Host guard: Owner approved request"
        : notice.decision === "denied"
          ? "Host guard: Owner denied request"
          : "Host guard: Approval request expired";
    yield* threads.value.sendToThread({
      projectId: shell.projectId,
      commandId: CommandId.make(id),
      threadId,
      messageId: MessageId.make(id),
      text: notice.text,
      notification: {
        source: { kind: "system" },
        outcome,
        summary,
        detail: notice.text,
      },
      attachments: [],
      mode: "queue",
      createdBy: "agent",
      creationSource: "server",
    });
  });
  return (notice: GuardThreadNotice): void => {
    runFork(
      send(notice).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Guard decision notice was not delivered", {
            threadId: notice.threadId,
            cause,
          }),
        ),
      ),
    );
  };
});
