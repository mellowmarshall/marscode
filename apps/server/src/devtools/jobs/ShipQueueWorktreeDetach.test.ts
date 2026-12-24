import { it as effectIt } from "@effect/vitest";
import { EventId, RunId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { describe, expect, it, vi } from "vite-plus/test";

import { ShipQueueWorktreeDetacher, type DetachableThread } from "./ShipQueueWorktreeDetach.ts";
import type { ShipQueueBridgeUpdate } from "./ShipQueueBridge.ts";
import type { JobSummary } from "./types.ts";

function makeShipJob(overrides: Partial<JobSummary> = {}): JobSummary {
  return {
    id: "ship:42",
    revision: 1,
    source: "ship-queue",
    kind: "ship",
    title: "fix: demo",
    phaseLabel: "Done",
    state: "done",
    binding: {
      threadId: "thread-1",
      repo: "mellowmarshall/marscode",
      branch: "fix/demo",
      worktreePath: "/data/Dev/marscode/fix-demo",
      host: "devbox",
    },
    timing: { startedAt: "2026-01-01T00:00:00.000Z" },
    cancellable: false,
    ...overrides,
  };
}

function makeUpdate(jobs: ReadonlyArray<JobSummary>): ShipQueueBridgeUpdate {
  const map = new Map<string, JobSummary>();
  for (const job of jobs) map.set(job.id, job);
  return {
    jobs: map,
    changedIds: jobs.map((job) => job.id),
    removedIds: [],
    queueMeta: {},
    queueMetaChanged: false,
  };
}

describe("ShipQueueWorktreeDetacher", () => {
  it("detaches matching threads when a done ship job's worktree and branch were reaped", async () => {
    const detachThread = vi.fn(async () => {});
    const isBranchRemoved = vi.fn(async () => true);
    const detacher = new ShipQueueWorktreeDetacher({
      pathExists: () => false,
      isBranchRemoved,
      findThreadsByWorktreePath: async (worktreePath) =>
        worktreePath === "/data/Dev/marscode/fix-demo"
          ? [
              {
                id: "thread-1",
                projectId: "proj-1",
                worktreePath: "/data/Dev/marscode/fix-demo",
                branch: "fix/demo",
              },
            ]
          : [],
      detachThread,
    });

    await detacher.handleUpdate(makeUpdate([makeShipJob()]));
    expect(isBranchRemoved).toHaveBeenCalledWith({
      threadId: "thread-1",
      projectId: "proj-1",
      branch: "fix/demo",
    });
    expect(detachThread).toHaveBeenCalledTimes(1);
    expect(detachThread).toHaveBeenCalledWith({
      threadId: "thread-1",
      expectedWorktreePath: "/data/Dev/marscode/fix-demo",
      expectedBranch: "fix/demo",
    });

    // Repeated updates for the same completed job are deduplicated.
    await detacher.handleUpdate(makeUpdate([makeShipJob({ revision: 2 })]));
    expect(detachThread).toHaveBeenCalledTimes(1);
  });

  it("does not detach when the worktree still exists on disk (e.g. LEFT_DIRTY)", async () => {
    const detachThread = vi.fn(async () => {});
    const detacher = new ShipQueueWorktreeDetacher({
      pathExists: () => true,
      isBranchRemoved: async () => true,
      findThreadsByWorktreePath: async () => [
        {
          id: "thread-1",
          projectId: "proj-1",
          worktreePath: "/data/Dev/marscode/fix-demo",
          branch: "fix/demo",
        },
      ],
      detachThread,
    });

    await detacher.handleUpdate(makeUpdate([makeShipJob()]));
    expect(detachThread).not.toHaveBeenCalled();
  });

  it("does not detach when the folder is gone but the branch still exists (e.g. LEFT_AHEAD)", async () => {
    const detachThread = vi.fn(async () => {});
    const detacher = new ShipQueueWorktreeDetacher({
      pathExists: () => false,
      isBranchRemoved: async () => false,
      findThreadsByWorktreePath: async () => [
        {
          id: "thread-1",
          projectId: "proj-1",
          worktreePath: "/data/Dev/marscode/fix-demo",
          branch: "fix/demo",
        },
      ],
      detachThread,
    });

    await detacher.handleUpdate(makeUpdate([makeShipJob()]));
    expect(detachThread).not.toHaveBeenCalled();
  });

  it("does not detach a thread on a different branch reusing the same worktree path", async () => {
    const detachThread = vi.fn(async () => {});
    const detacher = new ShipQueueWorktreeDetacher({
      pathExists: () => false,
      isBranchRemoved: async () => true,
      findThreadsByWorktreePath: async () => [
        {
          id: "thread-new",
          projectId: "proj-1",
          worktreePath: "/data/Dev/marscode/fix-demo",
          branch: "fix/reused-path",
        },
      ],
      detachThread,
    });

    await detacher.handleUpdate(makeUpdate([makeShipJob()]));
    expect(detachThread).not.toHaveBeenCalled();
  });

  it("deduplicates overlapping updates and falls back to bound threadId lookup", async () => {
    const detachThread = vi.fn(async () => {});
    let releaseLookup: (() => void) | undefined;
    const lookupBlocked = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });
    const detacher = new ShipQueueWorktreeDetacher({
      pathExists: () => false,
      isBranchRemoved: async () => true,
      findThreadsByWorktreePath: async () => {
        await lookupBlocked;
        return [];
      },
      getThreadById: async (threadId) =>
        threadId === "thread-bound"
          ? {
              id: "thread-bound",
              projectId: "proj-1",
              worktreePath: "/data/Dev/marscode/fix-demo/",
              branch: "fix/demo",
            }
          : null,
      detachThread,
    });

    const update = makeUpdate([
      makeShipJob({ id: "ship:43", state: "running" }),
      makeShipJob({
        id: "ship:44",
        state: "done",
        binding: {
          threadId: "thread-bound",
          branch: "fix/demo",
          worktreePath: "/data/Dev/marscode/fix-demo",
          host: "devbox",
        },
      }),
    ]);

    const first = detacher.handleUpdate(update);
    const second = detacher.handleUpdate(update);
    releaseLookup!();
    await Promise.all([first, second]);

    expect(detachThread).toHaveBeenCalledTimes(1);
    expect(detachThread).toHaveBeenCalledWith({
      threadId: "thread-bound",
      expectedWorktreePath: "/data/Dev/marscode/fix-demo/",
      expectedBranch: "fix/demo",
    });
  });

  const fixtureWorktree = "/worktrees/fix-demo";
  const makeFixtureShipJob = (overrides: Partial<JobSummary> = {}) =>
    makeShipJob({
      ...overrides,
      binding: {
        threadId: "thread-1",
        repo: "owner/repo",
        branch: "fix/demo",
        worktreePath: fixtureWorktree,
        host: "devbox",
        ...overrides.binding,
      },
    });

  effectIt.live(
    "defers detaching while a thread has an active run and detaches once run.updated completes",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
          let thread: DetachableThread = {
            id: "thread-1",
            projectId: "proj-1",
            worktreePath: fixtureWorktree,
            branch: "fix/demo",
            activeRunId: "run-1",
            status: "running",
            pendingRuntimeRequest: null,
            pendingBackgroundTasks: [],
          };
          const detachThread = vi.fn(async () => {
            thread = { ...thread, worktreePath: null, branch: null };
          });
          const detacher = new ShipQueueWorktreeDetacher({
            pathExists: () => false,
            isBranchRemoved: async () => true,
            findThreadsByWorktreePath: async () => (thread.worktreePath ? [thread] : []),
            getThreadById: async (id) => (id === thread.id ? thread : null),
            detachThread,
            streamDomainEvents: Stream.fromQueue(events),
          });
          yield* Effect.addFinalizer(() => Effect.promise(() => detacher.dispose()));

          yield* Effect.promise(() => detacher.handleUpdate(makeUpdate([makeFixtureShipJob()])));
          expect(detachThread).not.toHaveBeenCalled();
          expect(detacher.pendingCount).toBe(1);

          thread = { ...thread, activeRunId: null, status: "completed" };
          const now = DateTime.makeUnsafe("2026-01-01T00:01:00.000Z");
          yield* Queue.offer(events, {
            id: EventId.make("evt-run-done"),
            type: "run.updated",
            threadId: ThreadId.make("thread-1"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            occurredAt: now,
            payload: {
              id: RunId.make("run-1"),
              threadId: ThreadId.make("thread-1"),
              ordinal: 1,
              status: "completed",
            },
          } as unknown as OrchestrationV2DomainEvent);

          yield* Effect.promise(() =>
            vi.waitFor(() => expect(detachThread).toHaveBeenCalledTimes(1)),
          );
          expect(detacher.pendingCount).toBe(0);
        }),
      ),
  );

  it("keeps the detach deferred when another run starts before flush completes", async () => {
    let thread: DetachableThread = {
      id: "thread-1",
      projectId: "proj-1",
      worktreePath: fixtureWorktree,
      branch: "fix/demo",
      activeRunId: "run-1",
      status: "running",
    };
    const detachThread = vi.fn(async () => {
      thread = { ...thread, worktreePath: null, branch: null };
    });
    const detacher = new ShipQueueWorktreeDetacher({
      pathExists: () => false,
      isBranchRemoved: async () => true,
      findThreadsByWorktreePath: async () => [thread],
      getThreadById: async (id) => (id === thread.id ? thread : null),
      detachThread,
    });

    await detacher.handleUpdate(makeUpdate([makeFixtureShipJob()]));
    expect(detachThread).not.toHaveBeenCalled();
    expect(detacher.pendingCount).toBe(1);

    thread = { ...thread, activeRunId: "run-2", status: "starting" };
    await detacher.flushPending("thread-1");
    expect(detachThread).not.toHaveBeenCalled();
    expect(detacher.pendingCount).toBe(1);

    thread = { ...thread, activeRunId: null, status: "completed" };
    await detacher.flushPending("thread-1");
    expect(detachThread).toHaveBeenCalledTimes(1);
    expect(detacher.pendingCount).toBe(0);
    await detacher.dispose();
  });

  it("defers when detachThread rejects due to a concurrent run start and retries on idle", async () => {
    let thread: DetachableThread = {
      id: "thread-1",
      projectId: "proj-1",
      worktreePath: fixtureWorktree,
      branch: "fix/demo",
      activeRunId: null,
      status: "idle",
    };
    let attempt = 0;
    const detachThread = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) {
        thread = { ...thread, activeRunId: "run-2", status: "running" };
        throw new Error("Thread thread-1 has unfinished work.");
      }
      thread = { ...thread, worktreePath: null, branch: null };
    });
    const detacher = new ShipQueueWorktreeDetacher({
      pathExists: () => false,
      isBranchRemoved: async () => true,
      findThreadsByWorktreePath: async () => [thread],
      getThreadById: async (id) => (id === thread.id ? thread : null),
      detachThread,
    });

    await detacher.handleUpdate(makeUpdate([makeFixtureShipJob()]));
    expect(detachThread).toHaveBeenCalledTimes(1);
    expect(detacher.pendingCount).toBe(1);

    thread = { ...thread, activeRunId: null, status: "completed" };
    await detacher.flushPending("thread-1");
    expect(detachThread).toHaveBeenCalledTimes(2);
    expect(detacher.pendingCount).toBe(0);
    await detacher.dispose();
  });

  it("defers for pending runtime requests and awaited background tasks, then detaches when cleared", async () => {
    let thread: DetachableThread = {
      id: "thread-1",
      projectId: "proj-1",
      worktreePath: fixtureWorktree,
      branch: "fix/demo",
      activeRunId: null,
      status: "idle",
      pendingRuntimeRequest: { id: RuntimeRequestId.make("req-1") },
      pendingBackgroundTasks: [{ kind: "background_task", awaited: true }],
    };
    const detachThread = vi.fn(async () => {
      thread = { ...thread, worktreePath: null, branch: null };
    });
    const detacher = new ShipQueueWorktreeDetacher({
      pathExists: () => false,
      isBranchRemoved: async () => true,
      findThreadsByWorktreePath: async () => [thread],
      getThreadById: async (id) => (id === thread.id ? thread : null),
      detachThread,
    });

    await detacher.handleUpdate(makeUpdate([makeFixtureShipJob()]));
    expect(detachThread).not.toHaveBeenCalled();

    thread = { ...thread, pendingRuntimeRequest: null };
    await detacher.flushPending("thread-1");
    expect(detachThread).not.toHaveBeenCalled();

    thread = {
      ...thread,
      pendingBackgroundTasks: [{ kind: "command" }],
    };
    await detacher.flushPending("thread-1");
    expect(detachThread).toHaveBeenCalledTimes(1);
    expect(detacher.pendingCount).toBe(0);
    await detacher.dispose();
  });

  it("wakes deferred detaches on pull request sync and terminal turn item events", async () => {
    let thread: DetachableThread = {
      id: "thread-1",
      projectId: "proj-1",
      worktreePath: fixtureWorktree,
      branch: "fix/demo",
      activeRunId: null,
      status: "idle",
      pendingBackgroundTasks: [{ kind: "monitor", awaited: true }],
    };
    const detachThread = vi.fn(async () => {
      thread = { ...thread, worktreePath: null, branch: null };
    });
    const detacher = new ShipQueueWorktreeDetacher({
      pathExists: () => false,
      isBranchRemoved: async () => true,
      findThreadsByWorktreePath: async () => [thread],
      getThreadById: async (id) => (id === thread.id ? thread : null),
      detachThread,
    });

    const now = DateTime.makeUnsafe("2026-01-01T00:01:00.000Z");

    await detacher.handleUpdate(makeUpdate([makeFixtureShipJob({ id: "ship:61" })]));
    expect(detacher.pendingCount).toBe(1);
    thread = { ...thread, pendingBackgroundTasks: [] };
    detacher.handleDomainEvent({
      id: EventId.make("evt-pr-sync"),
      type: "thread.pull-request-synced",
      threadId: ThreadId.make("thread-1"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      occurredAt: now,
      payload: {},
    } as unknown as OrchestrationV2DomainEvent);
    await vi.waitFor(() => expect(detachThread).toHaveBeenCalledTimes(1));
    expect(detacher.pendingCount).toBe(0);

    thread = {
      ...thread,
      worktreePath: fixtureWorktree,
      branch: "fix/demo",
      pendingBackgroundTasks: [{ kind: "monitor", awaited: true }],
    };
    await detacher.handleUpdate(makeUpdate([makeFixtureShipJob({ id: "ship:62" })]));
    expect(detacher.pendingCount).toBe(1);
    thread = { ...thread, pendingBackgroundTasks: [] };
    detacher.handleDomainEvent({
      id: EventId.make("evt-pr-link"),
      type: "thread.pull-request-link-updated",
      threadId: ThreadId.make("thread-1"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      occurredAt: now,
      payload: {},
    } as unknown as OrchestrationV2DomainEvent);
    await vi.waitFor(() => expect(detachThread).toHaveBeenCalledTimes(2));
    expect(detacher.pendingCount).toBe(0);

    thread = {
      ...thread,
      worktreePath: fixtureWorktree,
      branch: "fix/demo",
      pendingBackgroundTasks: [{ kind: "command", awaited: true }],
    };
    await detacher.handleUpdate(makeUpdate([makeFixtureShipJob({ id: "ship:63" })]));
    expect(detacher.pendingCount).toBe(1);
    thread = { ...thread, pendingBackgroundTasks: [] };
    detacher.handleDomainEvent({
      id: EventId.make("evt-cmd-done"),
      type: "turn-item.updated",
      threadId: ThreadId.make("thread-1"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      occurredAt: now,
      payload: { type: "command_execution", status: "completed" },
    } as unknown as OrchestrationV2DomainEvent);
    await vi.waitFor(() => expect(detachThread).toHaveBeenCalledTimes(3));
    expect(detacher.pendingCount).toBe(0);

    thread = {
      ...thread,
      worktreePath: fixtureWorktree,
      branch: "fix/demo",
      pendingRuntimeRequest: { id: RuntimeRequestId.make("secret-1") },
    };
    await detacher.handleUpdate(makeUpdate([makeFixtureShipJob({ id: "ship:64" })]));
    expect(detacher.pendingCount).toBe(1);
    thread = { ...thread, pendingRuntimeRequest: null };
    detacher.handleDomainEvent({
      id: EventId.make("evt-secret-done"),
      type: "turn-item.updated",
      threadId: ThreadId.make("thread-1"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      occurredAt: now,
      payload: { type: "secret_request", status: "completed" },
    } as unknown as OrchestrationV2DomainEvent);
    await vi.waitFor(() => expect(detachThread).toHaveBeenCalledTimes(4));
    expect(detacher.pendingCount).toBe(0);
    await detacher.dispose();
  });

  it("drops deferred detaches when the worktree, branch, or thread metadata changes", async () => {
    let exists = false;
    let branchRemoved = true;
    let thread: DetachableThread = {
      id: "thread-1",
      projectId: "proj-1",
      worktreePath: fixtureWorktree,
      branch: "fix/demo",
      activeRunId: "run-1",
      status: "running",
    };
    const detachThread = vi.fn(async () => {});
    const detacher = new ShipQueueWorktreeDetacher({
      pathExists: () => exists,
      isBranchRemoved: async () => branchRemoved,
      findThreadsByWorktreePath: async () => [thread],
      getThreadById: async () => thread,
      detachThread,
    });

    await detacher.handleUpdate(makeUpdate([makeFixtureShipJob({ id: "ship:51" })]));
    expect(detacher.pendingCount).toBe(1);
    detacher.handleDomainEvent({
      id: EventId.make("evt-meta"),
      type: "thread.metadata-updated",
      threadId: ThreadId.make("thread-1"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      occurredAt: DateTime.makeUnsafe("2026-01-01T00:01:00.000Z"),
      payload: { worktreePath: null, branch: null },
    } as unknown as OrchestrationV2DomainEvent);
    expect(detacher.pendingCount).toBe(0);

    await detacher.handleUpdate(makeUpdate([makeFixtureShipJob({ id: "ship:52" })]));
    expect(detacher.pendingCount).toBe(1);
    thread = { ...thread, activeRunId: null, status: "completed" };
    exists = true;
    await detacher.flushPending("thread-1");
    expect(detacher.pendingCount).toBe(0);
    expect(detachThread).not.toHaveBeenCalled();

    exists = false;
    thread = { ...thread, activeRunId: "run-2", status: "running" };
    await detacher.handleUpdate(makeUpdate([makeFixtureShipJob({ id: "ship:53" })]));
    expect(detacher.pendingCount).toBe(1);
    thread = { ...thread, activeRunId: null, status: "completed" };
    branchRemoved = false;
    await detacher.flushPending("thread-1");
    expect(detacher.pendingCount).toBe(0);
    expect(detachThread).not.toHaveBeenCalled();

    branchRemoved = true;
    thread = { ...thread, activeRunId: "run-3", status: "running" };
    await detacher.handleUpdate(makeUpdate([makeFixtureShipJob({ id: "ship:54" })]));
    expect(detacher.pendingCount).toBe(1);
    detacher.handleDomainEvent({
      id: EventId.make("evt-del"),
      type: "thread.deleted",
      threadId: ThreadId.make("thread-1"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      occurredAt: DateTime.makeUnsafe("2026-01-01T00:02:00.000Z"),
      payload: { id: ThreadId.make("thread-1") },
    } as unknown as OrchestrationV2DomainEvent);
    expect(detacher.pendingCount).toBe(0);
    await detacher.dispose();
  });
});
