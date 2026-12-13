// oxlint-disable effecttsgo/node-builtin-import -- Real ship-queue job store + real approval thread resolver for job-end notices (#839).
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { it } from "@effect/vitest";
import { ProjectId, ThreadId, type OrchestrationV2ThreadShell } from "@t3tools/contracts";
import { createJob, endJob, failJob, updateJob } from "@t3tools/ship-queue/jobStore";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect } from "vite-plus/test";

import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { makeApprovalThreadResolver } from "./ServerApprovalThreadTarget.ts";
import { makeShipQueueJobEndNotices } from "./ShipQueueJobEndNotice.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

const clock = { now: () => "2026-12-12T12:00:00.000Z" };
const THREAD = "thread:end-notice";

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
  const shell = {
    id: ThreadId.make(THREAD),
    projectId: ProjectId.make("project:test"),
    deletedAt: null,
    archivedAt: null,
  } as OrchestrationV2ThreadShell;
  return {
    getThreadShell: (threadId: string) => Effect.succeed(threadId === THREAD ? shell : null),
    sendToThread: (input: { threadId: string; text: string; commandId: string }) =>
      Effect.sync(() => {
        sent.push({ threadId: input.threadId, text: input.text, commandId: input.commandId });
      }),
  } as unknown as ThreadManagement.ThreadManagementService["Service"];
}

describe("ShipQueueJobEndNotice (#839)", () => {
  it.effect(
    "tells the bound thread once per job end, across restarts, and never for old jobs",
    () =>
      Effect.gen(function* () {
        const queueRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-job-end-"));
        tempDirs.push(queueRoot);
        const sent: Array<{ threadId: string; text: string; commandId: string }> = [];
        const threads = makeThreads(sent);
        const resolver = yield* makeApprovalThreadResolver(threads);

        const oldJob = makeJob(queueRoot, THREAD, "old");
        failJob(queueRoot, oldJob, "rebase_conflict", clock);
        const merged = makeJob(queueRoot, THREAD, "merged");
        const cancelled = makeJob(queueRoot, THREAD, "cancelled");
        const unbound = makeJob(queueRoot, undefined, "unbound");

        const first = makeShipQueueJobEndNotices({ queueRoot, threads, resolver });
        yield* first.reconcile();
        expect(sent).toEqual([]);

        updateJob(queueRoot, merged, { pr: 42 });
        endJob(queueRoot, merged, { state: "done", line: `DONE job=${merged} pr=42` }, clock);
        endJob(queueRoot, unbound, { state: "done", line: `DONE job=${unbound}` }, clock);
        yield* first.reconcile();
        yield* first.reconcile();
        expect(sent).toEqual([
          {
            threadId: THREAD,
            commandId: `ship-queue-end:${merged}:done`,
            text: `Ship queue: job ${merged} (merged) is done. PR #42 merged.`,
          },
        ]);

        // The server restarts; the armed job still reports its end, the delivered one stays quiet.
        failJob(queueRoot, cancelled, "cancelled", clock);
        const restarted = makeShipQueueJobEndNotices({ queueRoot, threads, resolver });
        yield* restarted.reconcile();
        yield* restarted.reconcile();
        expect(sent.map((s) => s.commandId)).toEqual([
          `ship-queue-end:${merged}:done`,
          `ship-queue-end:${cancelled}:cancelled`,
        ]);
        expect(sent[1]?.text).toBe(`Ship queue: job ${cancelled} (cancelled) was cancelled.`);

        // A job submitted after start that ends before any tick is still told.
        const quick = makeJob(queueRoot, THREAD, "quick");
        failJob(queueRoot, quick, "house stage=secret-scan", clock);
        yield* restarted.reconcile();
        expect(sent.at(-1)?.text).toBe(
          `Ship queue: job ${quick} (quick) failed: house stage=secret-scan. Its log: ship-queue status ${quick}`,
        );
        expect(sent).toHaveLength(3);
      }),
  );
});
