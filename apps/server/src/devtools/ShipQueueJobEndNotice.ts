// oxlint-disable effecttsgo/node-builtin-import -- Delivered-markers live next to each ship-queue job record on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import {
  formatChallengeWaitLabel,
  hasPendingChallengeResume,
  isParkedOnChallenge,
  withoutHoldInstruction,
} from "@t3tools/ship-queue/challengeGate";
import {
  MIN_JOB_ID,
  cancelRequested,
  isEnded,
  jobDir,
  jobReviewPath,
  listJobIds,
  readJob,
} from "@t3tools/ship-queue/jobStore";
import type { JobRecord } from "@t3tools/ship-queue/types";
import * as Effect from "effect/Effect";

import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { findNoticeThread, isSystemSentinelThread } from "./ServerApprovalThreadTarget.ts";

const NOTICE_FILE = "thread-notice";
const CHALLENGE_NOTICE_FILE = "thread-challenge-notice";
const ARMED = "armed";
const MAX_SEND_ATTEMPTS = 3;
const NEW_ID_LOOKAHEAD = 3;
const MAX_CHALLENGE_REPORT_CHARS = 2_000;
const DECISION_REASONS = new Set(["action_denied", "action_expired"]);

type EndState = "done" | "failed" | "cancelled";

const noticePath = (queueRoot: string, id: string, file: string) =>
  NodePath.join(jobDir(queueRoot, id), file);

function readNotice(queueRoot: string, id: string, file = NOTICE_FILE): string {
  try {
    return NodeFS.readFileSync(noticePath(queueRoot, id, file), "utf8").trim();
  } catch {
    return "";
  }
}

function writeNotice(queueRoot: string, id: string, value: string, file = NOTICE_FILE): void {
  try {
    NodeFS.writeFileSync(noticePath(queueRoot, id, file), `${value}\n`, { mode: 0o600 });
  } catch {
    return;
  }
}

const endStateOf = (job: JobRecord): EndState =>
  job.state === "done" ? "done" : job.reason === "cancelled" ? "cancelled" : "failed";

const challengeNoticeKey = (job: JobRecord): string =>
  (job.waiting_since?.trim() || job.challenged_tip?.trim() || "1").replace(
    /[^A-Za-z0-9._:-]+/g,
    "_",
  );

function readChallengeReportExcerpt(queueRoot: string, id: string): string {
  try {
    const raw = NodeFS.readFileSync(jobReviewPath(queueRoot, id), "utf8");
    const cleaned = withoutHoldInstruction(raw).trim();
    if (!cleaned) return "";
    return cleaned.length > MAX_CHALLENGE_REPORT_CHARS
      ? `${cleaned.slice(0, MAX_CHALLENGE_REPORT_CHARS - 1).trimEnd()}…`
      : cleaned;
  } catch {
    return "";
  }
}

function shipQueueJobEndText(job: JobRecord, state: EndState): string {
  const title = job.title.trim() ? ` (${job.title.trim()})` : "";
  if (state === "done") {
    const pr = job.pr ? ` PR #${job.pr} merged.` : "";
    return `Ship queue: job ${job.id}${title} is done.${pr}`;
  }
  if (state === "cancelled") return `Ship queue: job ${job.id}${title} was cancelled.`;
  return `Ship queue: job ${job.id}${title} failed: ${job.reason ?? "unknown"}. Its log: ship-queue status ${job.id}`;
}

function shipQueueChallengeText(queueRoot: string, job: JobRecord): string {
  const title = job.title.trim() ? ` (${job.title.trim()})` : "";
  const reportPath = jobReviewPath(queueRoot, job.id);
  const excerpt = readChallengeReportExcerpt(queueRoot, job.id);
  const header = `Ship queue: job ${job.id}${title} is CHALLENGED and on hold (${formatChallengeWaitLabel()} TTL).`;
  const body = excerpt ? `\n${excerpt}` : "";
  const actions = `\nReport: ${reportPath}\nEvaluate the findings: run \`ship-queue resume ${job.id} --reason "<why>"\` to continue, or \`ship-queue cancel ${job.id}\`, fix, and resubmit.`;
  return `${header}${body}${actions}`;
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
  const challengeAttempts = new Map<string, { readonly key: string; readonly tries: number }>();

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

  const sendChallenge = Effect.fn("ShipQueueJobEndNotice.sendChallenge")(function* (
    job: JobRecord,
    key: string,
  ) {
    const shell = yield* findNoticeThread(threads, job.thread_id);
    if (shell === null) return;
    const id = `ship-queue-challenged:${job.id}:${key}`;
    const text = shipQueueChallengeText(queueRoot, job);
    yield* threads.sendToThread({
      projectId: shell.projectId,
      commandId: CommandId.make(id),
      threadId: shell.id,
      messageId: MessageId.make(id),
      text,
      notification: {
        source: { kind: "system" },
        outcome: "updated",
        summary: "Ship queue: job challenged",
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
    challengeAttempts.delete(job.id);
    armed.delete(job.id);
    writeNotice(queueRoot, job.id, `sent:${state}`);
  });

  const deliverChallenge = Effect.fn("ShipQueueJobEndNotice.deliverChallenge")(function* (
    job: JobRecord,
  ) {
    const key = challengeNoticeKey(job);
    const marker = `sent:${key}`;
    if (readNotice(queueRoot, job.id, CHALLENGE_NOTICE_FILE) === marker) return;
    if (hasPendingChallengeResume(queueRoot, job.id) || cancelRequested(queueRoot, job.id)) return;
    const ok = yield* sendChallenge(job, key).pipe(
      Effect.as(true),
      Effect.catchCause((cause) =>
        Effect.logWarning("Ship-queue challenge notice was not delivered", {
          jobId: job.id,
          cause,
        }).pipe(Effect.as(false)),
      ),
    );
    const prev = challengeAttempts.get(job.id);
    const tries = (prev && prev.key === key ? prev.tries : 0) + 1;
    if (!ok && tries < MAX_SEND_ATTEMPTS) {
      challengeAttempts.set(job.id, { key, tries });
      return;
    }
    challengeAttempts.delete(job.id);
    writeNotice(queueRoot, job.id, marker, CHALLENGE_NOTICE_FILE);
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
      if (job === null || isSystemSentinelThread(job.thread_id) || job.origin_environment_id) {
        armed.delete(id);
        attempts.delete(id);
        challengeAttempts.delete(id);
        continue;
      }
      const notice = readNotice(queueRoot, id);
      if (notice.startsWith("sent:")) {
        armed.delete(id);
        attempts.delete(id);
        challengeAttempts.delete(id);
        continue;
      }
      if (!isEnded(job)) {
        if (notice !== ARMED) writeNotice(queueRoot, id, ARMED);
        armed.add(id);
        if (isParkedOnChallenge(job)) {
          yield* deliverChallenge(job);
        }
        continue;
      }
      yield* deliver(job);
    }
  });

  return { reconcile };
}
