import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as GitWorkflowService from "../../git/GitWorkflowService.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import { buildShipWorktreeDetacherOptions } from "./JobRegistryRuntimeWiring.ts";
import { ShipQueueWorktreeDetacher } from "./ShipQueueWorktreeDetach.ts";
import type { JobSummary } from "./types.ts";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "test-model" };

describe("ShipQueueWorktreeDetacher integration", () => {
  it.live(
    "preserves an active turn when a ship job completes and detaches once the turn finishes",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const cwd = yield* checkpointWorkspace("ship-worktree-detach-active");
          const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          const started: ProviderAdapter.ProviderAdapterTurnInput[] = [];
          const interrupts: ProviderAdapter.ProviderAdapterInterruptInput[] = [];
          let detachedSessions = 0;

          const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
            instanceId,
            driver,
            getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
            planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
            openSession: (input) =>
              Effect.gen(function* () {
                const now = yield* DateTime.now;
                yield* Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    detachedSessions += 1;
                  }),
                );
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
                    capabilities: CodexProviderCapabilities,
                    createdAt: now,
                    updatedAt: now,
                    lastError: null,
                  },
                  events: Stream.fromQueue(events),
                  ensureThread: ({ threadId }) =>
                    Effect.succeed({
                      id: ProviderThreadId.make(`provider-thread:codex:${threadId}`),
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
                      started.push(turn);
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
                  steerTurn: () => Effect.die("unused"),
                  interruptTurn: (interrupt) =>
                    Effect.sync(() => {
                      interrupts.push(interrupt);
                    }),
                  respondToRuntimeRequest: () => Effect.die("unused"),
                  readThreadSnapshot: () => Effect.die("unused"),
                  rollbackThread: () => Effect.die("unused"),
                  forkThread: () => Effect.die("unused"),
                };
              }),
          };

          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            const threadId = ThreadId.make("thread:ship-worktree-detach-active");
            const projectId = ProjectId.make("project:ship-worktree-detach-active");

            const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
              orchestrator.streamDomainEvents.pipe(
                Stream.filter(predicate),
                Stream.take(1),
                Stream.runDrain,
                Effect.forkScoped,
              );

            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make("create-thread"),
              threadId,
              projectId,
              title: "Active ship detach test",
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: "fix/demo",
              worktreePath: cwd,
              createdBy: "user",
              creationSource: "web",
            });

            const turnRunning = yield* watch(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            );

            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("start-turn"),
              threadId,
              messageId: MessageId.make("message:start-turn"),
              text: "Watch the merge and summarize.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            yield* worker.drain();
            yield* Fiber.join(turnRunning);

            const directDetachError = yield* orchestrator
              .dispatch({
                type: "thread.metadata.update",
                commandId: CommandId.make("direct-expected-idle-detach"),
                threadId,
                worktreePath: null,
                branch: null,
                expectedWorktreePath: cwd,
                expectedBranch: "fix/demo",
                expectedIdle: true,
              })
              .pipe(Effect.flip);
            assert.instanceOf(directDetachError, Orchestrator.OrchestratorDispatchError);
            assert.equal(interrupts.length, 0);
            assert.equal(detachedSessions, 0);

            const detacherOptions = yield* buildShipWorktreeDetacherOptions({
              pathExists: () => false,
              isBranchRemoved: async () => true,
            }).pipe(
              Effect.provide(
                Layer.mergeAll(
                  Layer.mock(ThreadManagementService.ThreadManagementService)({
                    getShellSnapshot: orchestrator.getShellSnapshot,
                    getThreadShell: orchestrator.getThreadShell,
                    dispatch: orchestrator.dispatch,
                    streamDomainEvents: orchestrator.streamDomainEvents,
                  }),
                  Layer.mock(ProjectService.ProjectService)({}),
                  Layer.mock(GitWorkflowService.GitWorkflowService)({}),
                ),
              ),
            );
            const detacher = new ShipQueueWorktreeDetacher(detacherOptions);
            yield* Effect.addFinalizer(() => Effect.promise(() => detacher.dispose()));

            const doneJob: JobSummary = {
              id: "ship:751",
              revision: 1,
              source: "ship-queue",
              kind: "ship",
              title: "fix: demo",
              phaseLabel: "Done",
              state: "done",
              binding: {
                threadId,
                repo: "owner/repo",
                branch: "fix/demo",
                worktreePath: cwd,
                host: "devbox",
              },
              timing: { startedAt: "2026-01-01T00:00:00.000Z" },
              cancellable: false,
            };
            yield* Effect.promise(() =>
              detacher.handleUpdate({
                jobs: new Map([[doneJob.id, doneJob]]),
                changedIds: [doneJob.id],
                removedIds: [],
                queueMeta: {},
                queueMetaChanged: false,
              }),
            );
            yield* worker.drain();

            const duringRun = yield* orchestrator.getThreadProjection(threadId);
            assert.equal(duringRun.thread.worktreePath, cwd);
            assert.equal(duringRun.thread.branch, "fix/demo");
            assert.equal(interrupts.length, 0);
            assert.equal(detachedSessions, 0);
            assert.equal(detacher.pendingCount, 1);

            const beforeDoneSequence = yield* orchestrator.getThreadEventSequence(threadId);
            const metadataDetached = yield* orchestrator
              .streamStoredEventsFrom({ threadId, afterSequence: beforeDoneSequence })
              .pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "thread.metadata-updated" &&
                    event.threadId === threadId &&
                    event.payload.worktreePath === null &&
                    event.payload.branch === null,
                ),
                Stream.take(1),
                Stream.runDrain,
                Effect.forkScoped,
              );
            const turn = started[0]!;
            const providerTurnId = ProviderTurnId.make(`provider-turn:${turn.attemptId}`);
            const finishedAt = yield* DateTime.now;
            yield* Queue.offer(events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                id: providerTurnId,
                providerThreadId: turn.providerThread.id,
                nodeId: turn.rootNodeId,
                runAttemptId: turn.attemptId,
                nativeTurnRef: {
                  driver,
                  nativeId: `native:${turn.attemptId}`,
                  strength: "strong",
                },
                ordinal: turn.providerTurnOrdinal,
                status: "completed",
                startedAt: finishedAt,
                completedAt: finishedAt,
              },
            });
            yield* Queue.offer(events, {
              type: "turn_item.updated",
              driver,
              turnItem: {
                id: TurnItemId.make(`item:assistant:${turn.attemptId}`),
                threadId,
                runId: turn.runId,
                nodeId: turn.rootNodeId,
                providerThreadId: turn.providerThread.id,
                providerTurnId,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: turn.runOrdinal * 100 + 1,
                status: "completed",
                title: null,
                startedAt: finishedAt,
                completedAt: finishedAt,
                updatedAt: finishedAt,
                type: "assistant_message",
                messageId: MessageId.make(`message:assistant:${turn.attemptId}`),
                text: "PR merged cleanly.",
                streaming: false,
              },
            });
            yield* Queue.offer(events, {
              type: "turn.terminal",
              driver,
              providerThreadId: turn.providerThread.id,
              providerTurnId,
              runOrdinal: turn.runOrdinal,
              status: "completed",
              failure: null,
              threadDisposition: "reusable",
            });

            yield* Fiber.join(metadataDetached);
            yield* worker.drain();

            const afterRun = yield* orchestrator.getThreadProjection(threadId);
            assert.equal(afterRun.thread.worktreePath, null);
            assert.equal(afterRun.thread.branch, null);
            assert.equal(afterRun.runs[0]?.status, "completed");
            assert.equal(interrupts.length, 0);
            assert.equal(detacher.pendingCount, 0);
            assert.isTrue(
              afterRun.turnItems.some(
                (item) => item.type === "assistant_message" && item.text === "PR merged cleanly.",
              ),
            );
          }).pipe(
            Effect.provide(
              ProviderReplayHarness.layerWithRegistry(
                {
                  name: "ship-worktree-detach-active",
                  runtimePolicyOverride: {
                    cwd,
                    approvalPolicy: "never",
                    sandboxPolicy: {
                      type: "readOnly",
                      access: { type: "fullAccess" },
                      networkAccess: false,
                    },
                  },
                },
                ProviderAdapterRegistry.layerFromAdapters([adapter]),
              ),
            ),
          );
        }),
      ),
  );

  it.live(
    "blocks expectedIdle for active background turn items, ignores inactive provider threads, and wakes on turn-item.updated",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const cwd = yield* checkpointWorkspace("ship-worktree-detach-bg-item");
          const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          const started: ProviderAdapter.ProviderAdapterTurnInput[] = [];

          const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
            instanceId,
            driver,
            getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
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
                    capabilities: CodexProviderCapabilities,
                    createdAt: now,
                    updatedAt: now,
                    lastError: null,
                  },
                  events: Stream.fromQueue(events),
                  ensureThread: ({ threadId }) =>
                    Effect.succeed({
                      id: ProviderThreadId.make(`provider-thread:codex:${threadId}`),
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
                      started.push(turn);
                      const providerTurnId = ProviderTurnId.make(`provider-turn:${turn.attemptId}`);
                      yield* Queue.offer(events, {
                        type: "provider_turn.updated",
                        driver,
                        providerTurn: {
                          id: providerTurnId,
                          providerThreadId: turn.providerThread.id,
                          nodeId: turn.rootNodeId,
                          runAttemptId: turn.attemptId,
                          nativeTurnRef: {
                            driver,
                            nativeId: `native:${turn.attemptId}`,
                            strength: "strong",
                          },
                          ordinal: turn.providerTurnOrdinal,
                          status: "completed",
                          startedAt: now,
                          completedAt: now,
                        },
                      });
                      yield* Queue.offer(events, {
                        type: "turn_item.updated",
                        driver,
                        turnItem: {
                          id: TurnItemId.make(`item:subagent:${turn.attemptId}`),
                          threadId: turn.threadId,
                          runId: turn.runId,
                          nodeId: turn.rootNodeId,
                          providerThreadId: turn.providerThread.id,
                          providerTurnId,
                          nativeItemRef: { driver, nativeId: "native-sub-1", strength: "strong" },
                          parentItemId: null,
                          ordinal: turn.runOrdinal * 100 + 1,
                          status: "running",
                          title: "Background subagent",
                          startedAt: now,
                          completedAt: null,
                          updatedAt: now,
                          type: "subagent",
                          subagentId: NodeId.make(`subagent:${turn.attemptId}`),
                          origin: "provider_native",
                          driver,
                          providerInstanceId: instanceId,
                          childThreadId: null,
                          prompt: "Inspect tests",
                          result: null,
                        },
                      });
                      yield* Queue.offer(events, {
                        type: "turn.terminal",
                        driver,
                        providerThreadId: turn.providerThread.id,
                        providerTurnId,
                        runOrdinal: turn.runOrdinal,
                        status: "completed",
                        failure: null,
                        threadDisposition: "reusable",
                      });
                    }),
                  steerTurn: () => Effect.die("unused"),
                  interruptTurn: () => Effect.void,
                  respondToRuntimeRequest: () => Effect.die("unused"),
                  readThreadSnapshot: () => Effect.die("unused"),
                  rollbackThread: () => Effect.die("unused"),
                  forkThread: () => Effect.die("unused"),
                };
              }),
          };

          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            const sink = yield* EventSink.EventSinkV2;
            const threadId = ThreadId.make("thread:ship-worktree-detach-bg-item");
            const projectId = ProjectId.make("project:ship-worktree-detach-bg-item");

            const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
              orchestrator.streamDomainEvents.pipe(
                Stream.filter(predicate),
                Stream.take(1),
                Stream.runDrain,
                Effect.forkScoped,
              );

            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make("create-bg-thread"),
              threadId,
              projectId,
              title: "Background turn item detach test",
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: "fix/bg-item",
              worktreePath: cwd,
              createdBy: "user",
              creationSource: "web",
            });

            const staleNow = yield* DateTime.now;
            const priorDriver = ProviderDriverKind.make("claude");
            const priorInstanceId = ProviderInstanceId.make("claude");
            yield* sink.write({
              events: [
                {
                  id: EventId.make("evt-stale-historical-pt"),
                  type: "provider-thread.updated",
                  threadId,
                  driver: priorDriver,
                  providerInstanceId: priorInstanceId,
                  occurredAt: staleNow,
                  payload: {
                    id: ProviderThreadId.make("provider-thread:claude:historical-inactive"),
                    driver: priorDriver,
                    providerInstanceId: priorInstanceId,
                    providerSessionId: null,
                    appThreadId: threadId,
                    ownerNodeId: null,
                    nativeThreadRef: {
                      driver: priorDriver,
                      nativeId: "historical",
                      strength: "strong",
                    },
                    nativeConversationHeadRef: null,
                    status: "idle",
                    firstRunOrdinal: null,
                    lastRunOrdinal: null,
                    handoffIds: [],
                    forkedFrom: null,
                    pendingBackgroundTasks: [
                      {
                        taskId: "stale-bg-task",
                        kind: "background_task",
                        awaited: true,
                        description: "Stale task on inactive historical provider thread",
                      },
                    ],
                    createdAt: staleNow,
                    updatedAt: staleNow,
                  },
                },
              ],
            });

            const runCompleted = yield* watch(
              (event) => event.type === "run.updated" && event.payload.status === "completed",
            );
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("start-bg-turn"),
              threadId,
              messageId: MessageId.make("message:start-bg-turn"),
              text: "Launch native subagent.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            yield* worker.drain();
            yield* Fiber.join(runCompleted);

            const beforeDetach = yield* orchestrator.getThreadProjection(threadId);
            assert.equal(beforeDetach.thread.activeProviderThreadId, started[0]!.providerThread.id);
            assert.notEqual(
              beforeDetach.thread.activeProviderThreadId,
              ProviderThreadId.make("provider-thread:claude:historical-inactive"),
            );
            assert.equal(beforeDetach.providerThreads.length, 2);

            const blockedByBgItem = yield* orchestrator
              .dispatch({
                type: "thread.metadata.update",
                commandId: CommandId.make("direct-bg-item-detach"),
                threadId,
                worktreePath: null,
                branch: null,
                expectedWorktreePath: cwd,
                expectedBranch: "fix/bg-item",
                expectedIdle: true,
              })
              .pipe(Effect.flip);
            assert.instanceOf(blockedByBgItem, Orchestrator.OrchestratorDispatchError);

            const detacherOptions = yield* buildShipWorktreeDetacherOptions({
              pathExists: () => false,
              isBranchRemoved: async () => true,
            }).pipe(
              Effect.provide(
                Layer.mergeAll(
                  Layer.mock(ThreadManagementService.ThreadManagementService)({
                    getShellSnapshot: orchestrator.getShellSnapshot,
                    getThreadShell: orchestrator.getThreadShell,
                    dispatch: orchestrator.dispatch,
                    streamDomainEvents: orchestrator.streamDomainEvents,
                  }),
                  Layer.mock(ProjectService.ProjectService)({}),
                  Layer.mock(GitWorkflowService.GitWorkflowService)({}),
                ),
              ),
            );
            const detacher = new ShipQueueWorktreeDetacher(detacherOptions);
            yield* Effect.addFinalizer(() => Effect.promise(() => detacher.dispose()));

            const doneJob: JobSummary = {
              id: "ship:752",
              revision: 1,
              source: "ship-queue",
              kind: "ship",
              title: "fix: bg item",
              phaseLabel: "Done",
              state: "done",
              binding: {
                threadId,
                repo: "owner/repo",
                branch: "fix/bg-item",
                worktreePath: cwd,
                host: "devbox",
              },
              timing: { startedAt: "2026-01-01T00:00:00.000Z" },
              cancellable: false,
            };
            yield* Effect.promise(() =>
              detacher.handleUpdate({
                jobs: new Map([[doneJob.id, doneJob]]),
                changedIds: [doneJob.id],
                removedIds: [],
                queueMeta: {},
                queueMetaChanged: false,
              }),
            );
            assert.equal(detacher.pendingCount, 1);

            const beforeDoneSequence = yield* orchestrator.getThreadEventSequence(threadId);
            const metadataDetached = yield* orchestrator
              .streamStoredEventsFrom({ threadId, afterSequence: beforeDoneSequence })
              .pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "thread.metadata-updated" &&
                    event.threadId === threadId &&
                    event.payload.worktreePath === null &&
                    event.payload.branch === null,
                ),
                Stream.take(1),
                Stream.runDrain,
                Effect.forkScoped,
              );
            const turn = started[0]!;
            const doneAt = yield* DateTime.now;
            yield* sink.write({
              events: [
                {
                  id: EventId.make("evt-bg-item-done"),
                  type: "turn-item.updated",
                  threadId,
                  runId: turn.runId,
                  driver,
                  providerInstanceId: instanceId,
                  occurredAt: doneAt,
                  payload: {
                    id: TurnItemId.make(`item:subagent:${turn.attemptId}`),
                    threadId,
                    runId: turn.runId,
                    nodeId: turn.rootNodeId,
                    providerThreadId: turn.providerThread.id,
                    providerTurnId: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                    nativeItemRef: { driver, nativeId: "native-sub-1", strength: "strong" },
                    parentItemId: null,
                    ordinal: turn.runOrdinal * 100 + 1,
                    status: "completed",
                    title: "Background subagent",
                    startedAt: doneAt,
                    completedAt: doneAt,
                    updatedAt: doneAt,
                    type: "subagent",
                    subagentId: NodeId.make(`subagent:${turn.attemptId}`),
                    origin: "provider_native",
                    driver,
                    providerInstanceId: instanceId,
                    childThreadId: null,
                    prompt: "Inspect tests",
                    result: "All clean.",
                  },
                },
              ],
            });

            yield* Fiber.join(metadataDetached);
            yield* worker.drain();

            const afterDetach = yield* orchestrator.getThreadProjection(threadId);
            assert.equal(afterDetach.thread.worktreePath, null);
            assert.equal(afterDetach.thread.branch, null);
            assert.equal(detacher.pendingCount, 0);
          }).pipe(
            Effect.provide(
              ProviderReplayHarness.layerWithRegistry(
                {
                  name: "ship-worktree-detach-bg-item",
                  runtimePolicyOverride: {
                    cwd,
                    approvalPolicy: "never",
                    sandboxPolicy: {
                      type: "readOnly",
                      access: { type: "fullAccess" },
                      networkAccess: false,
                    },
                  },
                },
                ProviderAdapterRegistry.layerFromAdapters([adapter]),
              ),
            ),
          );
        }),
      ),
  );
});
