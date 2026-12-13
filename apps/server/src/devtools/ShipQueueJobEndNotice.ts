// oxlint-disable effecttsgo/node-builtin-import -- Delivered-markers live next to each ship-queue job record on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { CommandId, MessageId } from "@t3tools/contracts";
import { MIN_JOB_ID, isEnded, jobDir, listJobIds, readJob } from "@t3tools/ship-queue/jobStore";
import type { JobRecord } from "@t3tools/ship-queue/types";
import * as Effect from "effect/Effect";

import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { findNoticeThread, isSystemSentinelThread } from "./ServerApprovalThreadTarget.ts";

const NOTICE_FILE = "thread-notice";
const ARMED = "armed";
const MAX_SEND_ATTEMPTS = 3;
const NEW_ID_LOOKAHEAD = 3;
const DECISION_REASONS = new Set(["action_denied", "action_expired"]);

type EndState = "done" | "failed" | "cancelled";

const noticePath = (queueRoot: string, id: string) =>
  NodePath.join(jobDir(queueRoot, id), NOTICE_FILE);

function readNotice(queueRoot: string, id: string): string {
  try {
    return NodeFS.readFileSync(noticePath(queueRoot, id), "utf8").trim();
  } catch {
    return "";
  }
}

function writeNotice(queueRoot: string, id: string, value: string): void {
  try {
    NodeFS.writeFileSync(noticePath(queueRoot, id), `${value}\n`, { mode: 0o600 });
  } catch {
    return;
  }
}

const endStateOf = (job: JobRecord): EndState =>
  job.state === "done" ? "done" : job.reason === "cancelled" ? "cancelled" : "failed";

function shipQueueJobEndText(job: JobRecord, state: EndState): string {
  const title = job.title.trim() ? ` (${job.title.trim()})` : "";
  if (state === "done") {
    const pr = job.pr ? ` PR #${job.pr} merged.` : "";
    return `Ship queue: job ${job.id}${title} is done.${pr}`;
  }
  if (state === "cancelled") return `Ship queue: job ${job.id}${title} was cancelled.`;
  return `Ship queue: job ${job.id}${title} failed: ${job.reason ?? "unknown"}. Its log: ship-queue status ${job.id}`;
}

export function makeShipQueueJobEndNotices(input: {
  readonly queueRoot: string;
  readonly threads: ThreadManagement.ThreadManagementService["Service"];
}) {
  const { queueRoot, threads } = input;
  const startIds = listJobIds(queueRoot);
  let seenMaxId = Math.max(MIN_JOB_ID - 1, ...startIds.map(Number));
  const armed = new Set(startIds.filter((id) => readNotice(queueRoot, id) === ARMED));
  const attempts = new Map<string, number>();

  const newJobIds = (): string[] => {
    const found: string[] = [];
    let misses = 0;
    for (let n = seenMaxId + 1; misses < NEW_ID_LOOKAHEAD; n += 1) {
      if (NodeFS.existsSync(jobDir(queueRoot, String(n)))) {
        found.push(String(n));
        seenMaxId = n;
        misses = 0;
      } else {
        misses += 1;
      }
    }
    return found;
  };

  const send = Effect.fn("ShipQueueJobEndNotice.send")(function* (job: JobRecord, state: EndState) {
    const shell = yield* findNoticeThread(threads, job.thread_id);
    if (shell === null) return;
    const threadId = shell.id;
    const id = `ship-queue-end:${job.id}:${state}`;
    const text = shipQueueJobEndText(job, state);
    yield* threads.sendToThread({
      projectId: shell.projectId,
      commandId: CommandId.make(id),
      threadId,
      messageId: MessageId.make(id),
      text,
      notification: {
        source: { kind: "system" },
        outcome: state === "done" ? "completed" : state,
        summary:
          state === "done"
            ? "Ship queue: job done"
            : state === "cancelled"
              ? "Ship queue: job cancelled"
              : "Ship queue: job failed",
        detail: text,
      },
      attachments: [],
      mode: "queue",
      createdBy: "agent",
      creationSource: "server",
    });
  });

  const deliver = Effect.fn("ShipQueueJobEndNotice.deliver")(function* (job: JobRecord) {
    const state = endStateOf(job);
    const ok = yield* (
      DECISION_REASONS.has(job.reason ?? "") ? Effect.void : send(job, state)
    ).pipe(
      Effect.as(true),
      Effect.catchCause((cause) =>
        Effect.logWarning("Ship-queue job end notice was not delivered", {
          jobId: job.id,
          cause,
        }).pipe(Effect.as(false)),
      ),
    );
    const tries = (attempts.get(job.id) ?? 0) + 1;
    if (!ok && tries < MAX_SEND_ATTEMPTS) {
      attempts.set(job.id, tries);
      armed.add(job.id);
      return;
    }
    attempts.delete(job.id);
    armed.delete(job.id);
    writeNotice(queueRoot, job.id, `sent:${state}`);
  });

  const reconcile = Effect.fn("ShipQueueJobEndNotice.reconcile")(function* () {
    const fresh = new Set(newJobIds());
    const candidates = new Set([...armed, ...listJobIds(queueRoot, { open: true }), ...fresh]);
    for (const id of candidates) {
      const job = readJob(queueRoot, id);
      if (job === null && fresh.has(id)) {
        armed.add(id);
        continue;
      }
      if (job === null || isSystemSentinelThread(job.thread_id)) {
        armed.delete(id);
        continue;
      }
      const notice = readNotice(queueRoot, id);
      if (notice.startsWith("sent:")) {
        armed.delete(id);
        continue;
      }
      if (!isEnded(job)) {
        if (notice !== ARMED) writeNotice(queueRoot, id, ARMED);
        armed.add(id);
        continue;
      }
      yield* deliver(job);
    }
  });

  return { reconcile };
}
