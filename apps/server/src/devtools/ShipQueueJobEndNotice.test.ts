// oxlint-disable effecttsgo/node-builtin-import -- Real ship-queue job store for job-end notices (#839).
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { it } from "@effect/vitest";
import { ProjectId, ThreadId, type OrchestrationV2ThreadShell } from "@t3tools/contracts";
import { createJob, endJob, failJob, jobDir, updateJob } from "@t3tools/ship-queue/jobStore";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect } from "vite-plus/test";

import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { SYSTEM_APPROVALS_THREAD_ID } from "./ServerApprovalThreadTarget.ts";
import { makeShipQueueJobEndNotices } from "./ShipQueueJobEndNotice.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

const clock = { now: () => "2026-12-12T12:00:00.000Z" };
const THREAD = "thread:end-notice";
const ARCHIVED = "thread:end-notice-archived";

function makeJob(queueRoot: string, threadId: string | undefined, title: string) {
  return createJob(
    queueRoot,
    {
      repo: "example/repo",
      primary: queueRoot,
      worktree: queueRoot,
      branch: `feat/${title}`,
      base_branch: "main",
      remote: "origin",
      head_sha: "0123456789abcdef0123456789abcdef01234567",
      title,
      ...(threadId === undefined ? {} : { thread_id: threadId }),
    },
    "body",
    clock,
  ).id;
}

function makeThreads(sent: Array<{ threadId: string; text: string; commandId: string }>) {
  const shell = (id: string, archived: boolean) =>
    ({
      id: ThreadId.make(id),
      projectId: ProjectId.make("project:test"),
      deletedAt: null,
      archivedAt: archived ? clock.now() : null,
    }) as unknown as OrchestrationV2ThreadShell;
  const shells = new Map([
    [THREAD, shell(THREAD, false)],
    [ARCHIVED, shell(ARCHIVED, true)],
    [SYSTEM_APPROVALS_THREAD_ID, shell(SYSTEM_APPROVALS_THREAD_ID, false)],
  ]);
  return {
    getThreadShell: (threadId: string) => Effect.succeed(shells.get(threadId) ?? null),
    sendToThread: (input: { threadId: string; text: string; commandId: string }) =>
      Effect.sync(() => {
        sent.push({ threadId: input.threadId, text: input.text, commandId: input.commandId });
      }),
  } as unknown as ThreadManagement.ThreadManagementService["Service"];
}

describe("ShipQueueJobEndNotice (#839)", () => {
  it.effect(
    "tells the bound thread once per job end, across restarts, never for old jobs, owner decisions, archived or system threads",
    () =>
      Effect.gen(function* () {
        const queueRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-job-end-"));
        tempDirs.push(queueRoot);
        const sent: Array<{ threadId: string; text: string; commandId: string }> = [];
        const threads = makeThreads(sent);

        const oldJob = makeJob(queueRoot, THREAD, "old");
        failJob(queueRoot, oldJob, "rebase_conflict", clock);
        const merged = makeJob(queueRoot, THREAD, "merged");
        const cancelled = makeJob(queueRoot, THREAD, "cancelled");
        const unbound = makeJob(queueRoot, undefined, "unbound");
        const denied = makeJob(queueRoot, THREAD, "denied");
        const expired = makeJob(queueRoot, THREAD, "expired");
        const archived = makeJob(queueRoot, ARCHIVED, "archived");
        const system = makeJob(queueRoot, SYSTEM_APPROVALS_THREAD_ID, "system");

        const first = makeShipQueueJobEndNotices({ queueRoot, threads });
        yield* first.reconcile();
        expect(sent).toEqual([]);

        updateJob(queueRoot, merged, { pr: 42 });
        endJob(queueRoot, merged, { state: "done", line: `DONE job=${merged} pr=42` }, clock);
        endJob(queueRoot, unbound, { state: "done", line: `DONE job=${unbound}` }, clock);
        failJob(queueRoot, denied, "action_denied", clock);
        failJob(queueRoot, expired, "action_expired", clock);
        endJob(queueRoot, archived, { state: "done", line: `DONE job=${archived}` }, clock);
        endJob(queueRoot, system, { state: "done", line: `DONE job=${system}` }, clock);
        yield* first.reconcile();
        yield* first.reconcile();
        expect(sent).toEqual([
          {
            threadId: THREAD,
            commandId: `ship-queue-end:${merged}:done`,
            text: `Ship queue: job ${merged} (merged) is done. PR #42 merged.`,
          },
        ]);

        failJob(queueRoot, cancelled, "cancelled", clock);
        const restarted = makeShipQueueJobEndNotices({ queueRoot, threads });
        yield* restarted.reconcile();
        yield* restarted.reconcile();
        expect(sent.map((s) => s.commandId)).toEqual([
          `ship-queue-end:${merged}:done`,
          `ship-queue-end:${cancelled}:cancelled`,
        ]);
        expect(sent[1]?.text).toBe(`Ship queue: job ${cancelled} (cancelled) was cancelled.`);

        const quick = makeJob(queueRoot, THREAD, "quick");
        failJob(queueRoot, quick, "house stage=secret-scan", clock);
        yield* restarted.reconcile();
        expect(sent.at(-1)?.text).toBe(
          `Ship queue: job ${quick} (quick) failed: house stage=secret-scan. Its log: ship-queue status ${quick}`,
        );
        expect(sent).toHaveLength(3);
      }),
  );

  it.effect(
    "finds a new job whose record lands after its directory, and retries a failed send",
    () =>
      Effect.gen(function* () {
        const queueRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-job-end-"));
        tempDirs.push(queueRoot);
        const sent: Array<{ threadId: string; text: string; commandId: string }> = [];
        const threads = makeThreads(sent);
        const notices = makeShipQueueJobEndNotices({ queueRoot, threads });

        const late = makeJob(queueRoot, THREAD, "late");
        const record = NodePath.join(jobDir(queueRoot, late), "job.json");
        const hidden = `${record}.claiming`;
        NodeFS.renameSync(record, hidden);
        yield* notices.reconcile();
        NodeFS.renameSync(hidden, record);
        failJob(queueRoot, late, "rebase_conflict", clock);
        yield* notices.reconcile();
        expect(sent.map((s) => s.commandId)).toEqual([`ship-queue-end:${late}:failed`]);

        let refuse = true;
        const flaky = {
          ...threads,
          sendToThread: (input: { threadId: string; text: string; commandId: string }) =>
            refuse ? Effect.die(new Error("thread busy")) : threads.sendToThread(input as never),
        } as unknown as ThreadManagement.ThreadManagementService["Service"];
        const retrying = makeShipQueueJobEndNotices({ queueRoot, threads: flaky });
        const retried = makeJob(queueRoot, THREAD, "retried");
        endJob(queueRoot, retried, { state: "done", line: `DONE job=${retried}` }, clock);
        yield* retrying.reconcile();
        refuse = false;
        yield* retrying.reconcile();
        yield* retrying.reconcile();
        expect(sent.map((s) => s.commandId)).toEqual([
          `ship-queue-end:${late}:failed`,
          `ship-queue-end:${retried}:done`,
        ]);
      }),
  );
});
