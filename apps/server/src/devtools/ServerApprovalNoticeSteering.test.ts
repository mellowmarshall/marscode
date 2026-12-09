// @effect-diagnostics nodeBuiltinImport:off - Real OrchestrationV2 + ThreadManagementService steering/notification delivery tests (#678).
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import { createJob, updateJob } from "@t3tools/ship-queue/jobStore";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { afterEach, describe, expect } from "vite-plus/test";

import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { makeGuardThreadNotifier } from "./GuardThreadNotifier.ts";
import { deliverDepDecisionNotice } from "./ServerApprovalDepNotice.ts";

const tempDirs: string[] = [];
const mkTempDir = (prefix: string): string => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.3-codex" };

function makeSteeringHarness(options: { readonly supportsActiveSteering: boolean }) {
  return Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace(
      `approval-notice-steer-${options.supportsActiveSteering ? "steer" : "queue"}`,
    );
    const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
    const steeredTexts: string[] = [];
    const startedTexts: string[] = [];
    let interruptCalls = 0;
    const steeredDeferred = yield* Deferred.make<string>();
    const steeredQueue = yield* Queue.unbounded<string>();
    const capabilities = {
      ...CodexProviderCapabilitiesV2,
      turns: {
        ...CodexProviderCapabilitiesV2.turns,
        supportsActiveSteering: options.supportsActiveSteering,
        activeSteeringInterruptsTools: false,
      },
    };
    const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
      instanceId,
      driver,
      getCapabilities: () => Effect.succeed(capabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: (input) =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          return {
            instanceId,
            driver,
            providerSessionId: input.providerSessionId,
            providerSession: {
              id: input.providerSessionId,
              driver,
              providerInstanceId: instanceId,
              status: "ready",
              cwd,
              model: modelSelection.model,
              capabilities,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
            events: Stream.fromQueue(events),
            ensureThread: ({ threadId }) =>
              Effect.succeed({
                id: ProviderThreadId.make(`provider-thread:${threadId}`),
                driver,
                providerInstanceId: instanceId,
                providerSessionId: input.providerSessionId,
                appThreadId: threadId,
                ownerNodeId: null,
                nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
              }),
            resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
            startTurn: (turn) =>
              Effect.gen(function* () {
                startedTexts.push(turn.message.text);
                yield* Queue.offer(events, {
                  type: "provider_turn.updated",
                  driver,
                  providerTurn: {
                    id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                    providerThreadId: turn.providerThread.id,
                    nodeId: turn.rootNodeId,
                    runAttemptId: turn.attemptId,
                    nativeTurnRef: {
                      driver,
                      nativeId: `native:${turn.attemptId}`,
                      strength: "strong",
                    },
                    ordinal: turn.providerTurnOrdinal,
                    status: "running",
                    startedAt: now,
                    completedAt: null,
                  },
                });
              }),
            steerTurn: (turn) =>
              Effect.gen(function* () {
                steeredTexts.push(turn.message.text);
                yield* Deferred.succeed(steeredDeferred, turn.message.text);
                yield* Queue.offer(steeredQueue, turn.message.text);
              }),
            interruptTurn: () =>
              Effect.sync(() => {
                interruptCalls += 1;
              }),
            respondToRuntimeRequest: () => Effect.void,
            readThreadSnapshot: () => Effect.die("unused"),
            rollbackThread: () => Effect.die("unused"),
            forkThread: () => Effect.die("unused"),
          };
        }),
    };

    const layerDatabase = SqlitePersistence.layerMemory;
    const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
      { name: `approval-notice-${options.supportsActiveSteering ? "steer" : "queue"}` },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { databaseLayer: layerDatabase, runEffectWorker: true },
    );
    const layerThreadManagement = ThreadManagement.layer.pipe(
      Layer.provide(layerOrchestrator),
      Layer.provide(ServerSettings.layerTest({})),
      Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    );
    const layer = Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
      layerOrchestrator,
      layerThreadManagement,
    );
    return {
      cwd,
      layer,
      steeredTexts,
      startedTexts,
      steeredDeferred,
      steeredQueue,
      getInterruptCalls: () => interruptCalls,
    };
  });
}

describe("Approval decision notice delivery via real ThreadManagementService + OrchestratorV2 (#678)", () => {
  it.live(
    "steers branch dependency Update instructions directly into an active turn as a system notification (never a queued user chat message)",
    () =>
      Effect.gen(function* () {
        const queueRoot = mkTempDir("t3-steer-dep-queue-");
        const harness = yield* makeSteeringHarness({ supportsActiveSteering: true });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const projectId = ProjectId.make("project:steer-dep");
          const threadId = ThreadId.make("thread:steer-dep");

          yield* threads.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-steer-thread"),
            threadId,
            projectId,
            title: "Active branch thread",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: "feat/test",
            worktreePath: harness.cwd,
            createdBy: "user",
            creationSource: "web",
          });

          const turnRunning = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event: OrchestrationV2DomainEvent) =>
                event.type === "provider-turn.updated" &&
                event.threadId === threadId &&
                event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* threads.sendToThread({
            projectId,
            commandId: CommandId.make("send-initial-user-turn"),
            threadId,
            messageId: MessageId.make("message:initial-user"),
            text: "Ship my branch",
            attachments: [],
            mode: "auto",
            createdBy: "user",
            creationSource: "web",
          });
          yield* Fiber.join(turnRunning);

          // Deliver the owner's branch Update decision while Run 1 is still actively running.
          const delivered = yield* deliverDepDecisionNotice({
            threads,
            threadId,
            nativeRequestId: RuntimeRequestId.make("server-approval:dep:example:1"),
            actionTag: "branch_upgrade",
            text: "Ship Queue dependency hold (example:r1): the owner chose Update for the blocked dependencies in this branch.",
            queueRoot,
            matchingJobIds: ["2541"],
            forceDeliver: true,
          });
          expect(delivered).toBe(true);

          const steeredText = yield* Deferred.await(harness.steeredDeferred);
          expect(steeredText).toContain("owner chose Update");
          expect(harness.getInterruptCalls()).toBe(0);

          const snap = yield* projections.getThreadSnapshot(threadId);
          expect(snap.projection.runs.some((r) => r.status === "queued")).toBe(false);
          const userMessageItems = snap.projection.turnItems.filter(
            (item) => item.type === "user_message",
          );
          expect(userMessageItems).toHaveLength(1);
          expect(userMessageItems[0]?.type === "user_message" && userMessageItems[0].text).toBe(
            "Ship my branch",
          );
          const notifications = snap.projection.turnItems.filter(
            (item) => item.type === "notification",
          );
          expect(notifications).toHaveLength(1);
          if (notifications[0]?.type === "notification") {
            expect(notifications[0].source).toEqual({ kind: "system" });
            expect(notifications[0].outcome).toBe("completed");
            expect(notifications[0].summary).toBe("Ship Queue: Update approved for this branch");
          }
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.scoped),
  );

  it.live(
    "queues without interrupting when active steering is unsupported and excludes system notifications from user queued runs, and delivers guard notices as system notifications",
    () =>
      Effect.gen(function* () {
        const queueRoot = mkTempDir("t3-queue-dep-queue-");
        const harness = yield* makeSteeringHarness({ supportsActiveSteering: false });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const projectId = ProjectId.make("project:queue-dep");
          const busyThreadId = ThreadId.make("thread:queue-dep-busy");
          const idleThreadId = ThreadId.make("thread:queue-dep-idle");

          for (const threadId of [busyThreadId, idleThreadId]) {
            yield* threads.dispatch({
              type: "thread.create",
              commandId: CommandId.make(`create-${threadId}`),
              threadId,
              projectId,
              title: "Non-steering thread",
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: "feat/test",
              worktreePath: harness.cwd,
              createdBy: "user",
              creationSource: "web",
            });
          }

          const turnRunning = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event: OrchestrationV2DomainEvent) =>
                event.type === "provider-turn.updated" &&
                event.threadId === busyThreadId &&
                event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* threads.sendToThread({
            projectId,
            commandId: CommandId.make("send-nonsteer-user"),
            threadId: busyThreadId,
            messageId: MessageId.make("message:nonsteer-user"),
            text: "Working on branch",
            attachments: [],
            mode: "auto",
            createdBy: "user",
            creationSource: "web",
          });
          yield* Fiber.join(turnRunning);

          const delivered = yield* deliverDepDecisionNotice({
            threads,
            threadId: busyThreadId,
            nativeRequestId: RuntimeRequestId.make("server-approval:dep:example:2"),
            actionTag: "branch_upgrade",
            text: "Ship Queue dependency hold (example:r2): the owner chose Update.",
            queueRoot,
            matchingJobIds: ["2542"],
            forceDeliver: true,
          });
          expect(delivered).toBe(true);
          expect(harness.getInterruptCalls()).toBe(0);

          const busySnap = yield* projections.getThreadSnapshot(busyThreadId);
          const queuedRuns = busySnap.projection.runs.filter((r) => r.status === "queued");
          expect(queuedRuns).toHaveLength(1);
          const queuedMessage = busySnap.projection.messages.find(
            (m) => m.id === queuedRuns[0]!.userMessageId,
          );
          expect(queuedMessage?.notification?.source).toEqual({ kind: "system" });
          expect(queuedMessage?.notification?.summary).toBe(
            "Ship Queue: Update approved for this branch",
          );

          // Idle thread receiving a GuardThreadNotifier notice gets a system notification turn item, not a user chat bubble.
          const guardDelivered = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event: OrchestrationV2DomainEvent) =>
                event.type === "turn-item.updated" &&
                event.threadId === idleThreadId &&
                event.payload.type === "notification",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          const notifier = yield* makeGuardThreadNotifier({ shipQueueRootOverride: queueRoot });
          notifier!({
            threadId: idleThreadId,
            requestId: "req_guard_sys_1",
            decision: "approved",
            text: "Host guard: the owner approved the protected diff.",
            guard: "git",
          });
          yield* Fiber.join(guardDelivered);

          const idleSnap = yield* projections.getThreadSnapshot(idleThreadId);
          expect(
            idleSnap.projection.turnItems.filter((item) => item.type === "user_message"),
          ).toHaveLength(0);
          const idleNotice = idleSnap.projection.turnItems.find(
            (item) => item.type === "notification",
          );
          expect(idleNotice?.type).toBe("notification");
          if (idleNotice?.type === "notification") {
            expect(idleNotice.source).toEqual({ kind: "system" });
            expect(idleNotice.outcome).toBe("completed");
            expect(idleNotice.summary).toBe("Host guard: Owner approved request");
          }
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.scoped),
  );

  it.live(
    "steers mid-turn ship-queue protected-diff approval and non-forced 24h defer notices into an active turn for live unwatched jobs (#687)",
    () =>
      Effect.gen(function* () {
        const queueRoot = mkTempDir("t3-midturn-687-queue-");
        const harness = yield* makeSteeringHarness({ supportsActiveSteering: true });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const projectId = ProjectId.make("project:midturn-687");
          const threadId = ThreadId.make("thread:midturn-687");
          const nowIso = DateTime.formatIso(yield* DateTime.now);

          const actionJob = createJob(
            queueRoot,
            {
              repo: "example/app",
              primary: harness.cwd,
              worktree: harness.cwd,
              branch: "feat/protected",
              base_branch: "main",
              remote: "origin",
              head_sha: "0123456789abcdef0123456789abcdef01234567",
              title: "Protected diff ship",
              thread_id: threadId,
            },
            "body",
            { now: () => nowIso },
          );
          updateJob(queueRoot, actionJob.id, { state: "waiting", waiting_for: "action" });

          const depJob = createJob(
            queueRoot,
            {
              repo: "example/app",
              primary: harness.cwd,
              worktree: harness.cwd,
              branch: "feat/deps",
              base_branch: "main",
              remote: "origin",
              head_sha: "abcdef0123456789abcdef0123456789abcdef01",
              title: "Deps hold ship",
              thread_id: threadId,
            },
            "body",
            { now: () => nowIso },
          );
          updateJob(queueRoot, depJob.id, { state: "waiting", waiting_for: "dependencies" });

          yield* threads.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-midturn-687"),
            threadId,
            projectId,
            title: "Mid-turn approval test",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: "feat/protected",
            worktreePath: harness.cwd,
            createdBy: "user",
            creationSource: "web",
          });

          const turnRunning = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event: OrchestrationV2DomainEvent) =>
                event.type === "provider-turn.updated" &&
                event.threadId === threadId &&
                event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* threads.sendToThread({
            projectId,
            commandId: CommandId.make("send-midturn-687-user"),
            threadId,
            messageId: MessageId.make("message:midturn-687-user"),
            text: "Ship my protected diff",
            attachments: [],
            mode: "auto",
            createdBy: "user",
            creationSource: "web",
          });
          yield* Fiber.join(turnRunning);

          // 1. Owner approves protected diff while Run 1 is mid-turn (and watch exited 3 -> unwatched).
          const notifier = yield* makeGuardThreadNotifier({ shipQueueRootOverride: queueRoot });
          expect(notifier).toBeDefined();
          notifier!({
            threadId,
            requestId: "req_midturn_687",
            decision: "approved",
            text: `Host guard: the owner approved the protected diff (ship-declaration). The ship-queue job (${actionJob.id}) resumes on its own; watch it with ship-queue watch ${actionJob.id}.`,
            guard: "ship-queue",
            jobId: actionJob.id,
          });
          const guardSteered = yield* Queue.take(harness.steeredQueue);
          expect(guardSteered).toContain(`ship-queue watch ${actionJob.id}`);

          // 2. Owner clicks Defer (24h) (forceDeliver: false) while Run 1 is mid-turn on an unwatched dep hold.
          const depDelivered = yield* deliverDepDecisionNotice({
            threads,
            threadId,
            nativeRequestId: RuntimeRequestId.make("server-approval:dep:midturn-687"),
            actionTag: "reject",
            text: `Ship Queue dependency hold (example:r1): the owner deferred the hold for 24h. Job ${depJob.id} resumes on its own; watch with ship-queue watch ${depJob.id}.`,
            queueRoot,
            matchingJobIds: [depJob.id],
            forceDeliver: false,
          });
          expect(depDelivered).toBe(true);
          const depSteered = yield* Queue.take(harness.steeredQueue);
          expect(depSteered).toContain(`ship-queue watch ${depJob.id}`);
          expect(harness.getInterruptCalls()).toBe(0);

          const snap = yield* projections.getThreadSnapshot(threadId);
          expect(snap.projection.runs.some((r) => r.status === "queued")).toBe(false);
          expect(
            snap.projection.turnItems.filter((item) => item.type === "user_message"),
          ).toHaveLength(1);
          const notifications = snap.projection.turnItems.filter(
            (item) => item.type === "notification",
          );
          expect(notifications).toHaveLength(2);
          expect(
            notifications.every(
              (item) => item.type === "notification" && item.source.kind === "system",
            ),
          ).toBe(true);
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.scoped),
  );
});
