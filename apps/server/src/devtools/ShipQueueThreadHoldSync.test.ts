// oxlint-disable effecttsgo/node-builtin-import -- Real ship-queue job store + real OrchestrationV2 thread holds (#839).
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { it } from "@effect/vitest";
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { createJob, endJob, failJob } from "@t3tools/ship-queue/jobStore";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import { afterEach, describe, expect } from "vite-plus/test";

import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { isAutoSettlementCandidate } from "../orchestration-v2/ThreadSettlementService.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectEnrichment from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { subscribeOrchestrationV2Shell } from "../ws.ts";
import { makeShipQueueThreadHolds } from "./ShipQueueThreadHoldSync.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

const clock = { now: () => "2026-12-12T12:00:00.000Z" };
const instanceId = ProviderInstanceId.make("codex");
const projectId = ProjectId.make("project:hold");
const fakeAdapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider session needed"),
} as ProviderAdapter.ProviderAdapter["Service"];

const makeLayer = () => {
  const layerDatabase = SqlitePersistence.layerMemory;
  return Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
    ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
    OrchestrationEventStore.layer.pipe(Layer.provide(layerDatabase)),
    ProviderReplayHarness.layerWithRegistry(
      { name: "ship-queue-thread-hold" },
      ProviderAdapterRegistry.layerFromAdapters([fakeAdapter]),
      { databaseLayer: layerDatabase, runEffectWorker: true },
    ),
  );
};

function makeJob(queueRoot: string, threadId: string, title: string) {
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
      thread_id: threadId,
    },
    "body",
    clock,
  ).id;
}

describe("ShipQueueThreadHold (#839)", () => {
  it.live(
    "holds a thread Waiting while its bound job is open, clears on end, and rebuilds after a restart",
    () =>
      Effect.gen(function* () {
        const queueRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-hold-"));
        tempDirs.push(queueRoot);
        const threads = yield* ThreadManagement.ThreadManagementService;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("thread:ship-queue-hold");
        yield* threads.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-hold-thread"),
          threadId,
          projectId,
          title: "Ship hold",
          modelSelection: { instanceId, model: "gpt-5.3-codex" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        const holdTasks = Effect.gen(function* () {
          const shell = yield* threads.getThreadShell(threadId);
          return (shell?.pendingBackgroundTasks ?? []).filter((task) =>
            task.taskId.startsWith("ship-queue-job:"),
          );
        });
        const autoSettles = Effect.gen(function* () {
          const [candidate] = yield* projections.getSettlementCandidates(threadId);
          return candidate === undefined
            ? null
            : isAutoSettlementCandidate(candidate, Date.parse(clock.now()));
        });
        const findThread = projections.findThread;

        const job = makeJob(queueRoot, threadId, "landing");
        const first = makeShipQueueThreadHolds({ queueRoot, threads, findThread });
        yield* first.reconcile();
        const held = yield* holdTasks;
        expect(held).toEqual([
          {
            taskId: `ship-queue-job:${job}`,
            description: `Ship queue job ${job}: landing`,
            kind: "background_task",
            awaited: true,
          },
        ]);
        expect(backgroundWorkHoldsCompletion(held)).toBe(true);
        expect(yield* autoSettles).toBe(false);

        const events = yield* OrchestrationEventStore.OrchestrationEventStore;
        const cursorWhileHeld = yield* events.latestApplicationSequence;
        endJob(queueRoot, job, { state: "done", line: `DONE job=${job}` }, clock);
        yield* first.reconcile();
        const resumed = yield* subscribeOrchestrationV2Shell({
          afterSequence: cursorWhileHeld,
          requestCompletionMarker: true,
        }).pipe(
          Effect.flatMap((stream) =>
            stream.pipe(
              Stream.takeUntil((item) => item.kind === "synchronized"),
              Stream.runCollect,
            ),
          ),
          Effect.provideService(ProjectService.ProjectService, {
            getShell: () => Effect.succeedNone,
          } as unknown as ProjectService.ProjectService["Service"]),
          Effect.provideServiceEffect(
            ProjectEnrichment.ProjectEnrichmentService,
            PubSub.unbounded().pipe(
              Effect.map(
                (changes) =>
                  ({
                    subscribeChanges: PubSub.subscribe(changes),
                  }) as unknown as ProjectEnrichment.ProjectEnrichmentService["Service"],
              ),
            ),
          ),
        );
        const resumedShell = Array.from(resumed)
          .flatMap((item) =>
            item.kind === "thread.updated" && item.thread.id === threadId ? [item.thread] : [],
          )
          .at(-1);
        expect(resumedShell).toBeDefined();
        expect(resumedShell?.pendingBackgroundTasks ?? []).toEqual([]);
        expect(yield* holdTasks).toEqual([]);
        expect((yield* projections.findThread(threadId))?.shipQueueJobs).toBeUndefined();
        expect(yield* autoSettles).toBe(true);

        const second = makeJob(queueRoot, threadId, "second");
        yield* first.reconcile();
        expect((yield* holdTasks).map((task) => task.taskId)).toEqual([`ship-queue-job:${second}`]);

        failJob(queueRoot, second, "rebase_conflict", clock);
        const restarted = makeShipQueueThreadHolds({ queueRoot, threads, findThread });
        yield* restarted.reconcile();
        expect(yield* holdTasks).toEqual([]);

        const third = makeJob(queueRoot, threadId, "third");
        const restartedAgain = makeShipQueueThreadHolds({ queueRoot, threads, findThread });
        yield* restartedAgain.reconcile();
        expect((yield* holdTasks).map((task) => task.taskId)).toEqual([`ship-queue-job:${third}`]);

        yield* threads.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("archive-hold-thread"),
          threadId,
        });
        yield* restartedAgain.reconcile();
        expect((yield* projections.findThread(threadId))?.shipQueueJobs).toBeUndefined();
        yield* restartedAgain.reconcile();
        expect((yield* projections.findThread(threadId))?.shipQueueJobs).toBeUndefined();

        failJob(queueRoot, third, "rebase_conflict", clock);
        yield* restartedAgain.reconcile();
        yield* threads.dispatch({
          type: "thread.unarchive",
          commandId: CommandId.make("unarchive-hold-thread"),
          threadId,
        });
        yield* restartedAgain.reconcile();
        expect(yield* holdTasks).toEqual([]);

        const fourth = makeJob(queueRoot, threadId, "fourth");
        yield* restartedAgain.reconcile();
        expect((yield* holdTasks).map((task) => task.taskId)).toEqual([`ship-queue-job:${fourth}`]);
      }).pipe(Effect.scoped, Effect.provide(makeLayer())),
  );
});
