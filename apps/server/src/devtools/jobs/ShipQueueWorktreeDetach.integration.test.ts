import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as GitWorkflowService from "../../git/GitWorkflowService.ts";
import { CodexProviderCapabilitiesV2 } from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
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
          const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
          const started: ProviderAdapter.ProviderAdapterV2TurnInput[] = [];
          const interrupts: ProviderAdapter.ProviderAdapterV2InterruptInput[] = [];
          let detachedSessions = 0;

          const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
            instanceId,
            driver,
            getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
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
                    capabilities: CodexProviderCapabilitiesV2,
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

            const metadataDetached = yield* watch(
              (event) =>
                event.type === "thread.metadata-updated" &&
                event.threadId === threadId &&
                event.payload.worktreePath === null &&
                event.payload.branch === null,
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
});
