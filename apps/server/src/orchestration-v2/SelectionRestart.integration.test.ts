import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  type RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ProviderCapabilities,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import { makeAntigravityAdapter } from "./Adapters/AntigravityAdapter.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import { makeAntigravityAcpRuntime } from "../provider/acp/AntigravityAcpSupport.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const driver = ProviderDriverKind.make("codex");
const providerInstanceId = ProviderInstanceId.make("codex-restart-test");
const initialSelection = {
  instanceId: providerInstanceId,
  model: "restart-model-a",
} satisfies ModelSelection;
const replacementSelection = {
  instanceId: providerInstanceId,
  model: "restart-model-b",
} satisfies ModelSelection;
const seedSelection = {
  instanceId: providerInstanceId,
  model: "seed-model",
} satisfies ModelSelection;
const modelSwitches = (projection: OrchestrationV2ThreadProjection) =>
  projection.turnItems.flatMap((item) =>
    item.type === "user_message" && item.modelSwitch !== undefined ? [item.modelSwitch] : [],
  );
const pooledCapabilities: OrchestrationV2ProviderCapabilities = CodexProviderCapabilities;
const exclusiveCapabilities: OrchestrationV2ProviderCapabilities = {
  ...CodexProviderCapabilities,
  sessions: {
    ...CodexProviderCapabilities.sessions,
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: false,
  },
};

interface ActiveTurn {
  readonly input: ProviderAdapter.ProviderAdapterTurnInput;
  readonly providerTurnId: ProviderTurnId;
}

interface RestartAdapterState {
  readonly activeTurn: ActiveTurn | null;
  readonly opened: ReadonlyArray<{
    readonly model: string | null;
    readonly cwd: string | null;
  }>;
  readonly started: ReadonlyArray<{
    readonly model: string;
    readonly cwd: string | null;
    readonly attemptId: string;
  }>;
  readonly closedSessionCount: number;
  readonly failedReplacementOpen: boolean;
}

function makeRestartAdapter(
  state: Ref.Ref<RestartAdapterState>,
  sessionCapabilities: OrchestrationV2ProviderCapabilities = pooledCapabilities,
  providerInstanceId = initialSelection.instanceId,
): ProviderAdapter.ProviderAdapter["Service"] {
  return {
    instanceId: providerInstanceId,
    driver,
    getCapabilities: () => Effect.succeed(sessionCapabilities),
    planSelectionTransition: ({ current, target }) =>
      Effect.succeed(
        current.model === target.model
          ? ({ type: "apply_on_next_turn" } as const)
          : ({ type: "restart_session" } as const),
      ),
    openSession: (sessionInput) =>
      Effect.gen(function* () {
        const failThisOpen = yield* Ref.modify(state, (current) => {
          const shouldFail =
            sessionInput.modelSelection.model === replacementSelection.model &&
            !current.failedReplacementOpen;
          return [
            shouldFail,
            {
              ...current,
              failedReplacementOpen: current.failedReplacementOpen || shouldFail,
              opened: [
                ...current.opened,
                {
                  model: sessionInput.modelSelection.model,
                  cwd: sessionInput.runtimePolicy.cwd,
                },
              ],
            },
          ] as const;
        });
        if (failThisOpen) {
          return yield* new ProviderAdapter.ProviderAdapterOpenSessionError({
            driver,
            providerSessionId: sessionInput.providerSessionId,
            cause: "simulated replacement open failure",
          });
        }

        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        const now = yield* DateTime.now;
        const providerSession: OrchestrationV2ProviderSession = {
          id: sessionInput.providerSessionId,
          driver,
          providerInstanceId,
          status: "ready",
          cwd: sessionInput.runtimePolicy.cwd ?? "/fallback",
          model: sessionInput.modelSelection.model,
          capabilities: sessionCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        };
        yield* Effect.addFinalizer(() =>
          Ref.update(state, (current) => ({
            ...current,
            closedSessionCount: current.closedSessionCount + 1,
          })),
        );

        const publishTerminal = (active: ActiveTurn, status: "completed" | "interrupted") =>
          Effect.gen(function* () {
            const occurredAt = yield* DateTime.now;
            yield* Queue.offer(events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                id: active.providerTurnId,
                providerThreadId: active.input.providerThread.id,
                nodeId: active.input.rootNodeId,
                runAttemptId: active.input.attemptId,
                nativeTurnRef: {
                  driver,
                  nativeId: `native:${active.providerTurnId}`,
                  strength: "strong",
                },
                ordinal: active.input.providerTurnOrdinal,
                status,
                startedAt: occurredAt,
                completedAt: occurredAt,
              },
            });
            yield* Queue.offer(events, {
              type: "turn.terminal",
              driver,
              providerThreadId: active.input.providerThread.id,
              providerTurnId: active.providerTurnId,
              runOrdinal: active.input.runOrdinal,
              status,
              failure: null,
              threadDisposition: "reusable",
            });
          });

        return {
          instanceId: providerInstanceId,
          driver,
          providerSessionId: sessionInput.providerSessionId,
          providerSession,
          events: Stream.fromQueue(events),
          ensureThread: (threadInput) =>
            Effect.gen(function* () {
              const createdAt = yield* DateTime.now;
              return {
                id: ProviderThreadId.make(`provider-thread:${threadInput.threadId}`),
                driver,
                providerInstanceId,
                providerSessionId: sessionInput.providerSessionId,
                appThreadId: threadInput.threadId,
                ownerNodeId: null,
                nativeThreadRef: {
                  driver,
                  nativeId: `native-thread:${threadInput.threadId}`,
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt,
                updatedAt: createdAt,
              } satisfies OrchestrationV2ProviderThread;
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (input) =>
            Effect.gen(function* () {
              yield* Ref.update(state, (current) => ({
                ...current,
                started: [
                  ...current.started,
                  {
                    model: input.modelSelection.model,
                    cwd: input.runtimePolicy.cwd,
                    attemptId: input.attemptId,
                  },
                ],
              }));
              const active = {
                input,
                providerTurnId: ProviderTurnId.make(`provider-turn:${input.attemptId}`),
              } satisfies ActiveTurn;
              if (input.modelSelection.model === initialSelection.model) {
                const occurredAt = yield* DateTime.now;
                yield* Ref.update(state, (current) => ({ ...current, activeTurn: active }));
                yield* Queue.offer(events, {
                  type: "provider_turn.updated",
                  driver,
                  providerTurn: {
                    id: active.providerTurnId,
                    providerThreadId: input.providerThread.id,
                    nodeId: input.rootNodeId,
                    runAttemptId: input.attemptId,
                    nativeTurnRef: {
                      driver,
                      nativeId: `native:${active.providerTurnId}`,
                      strength: "strong",
                    },
                    ordinal: input.providerTurnOrdinal,
                    status: "running",
                    startedAt: occurredAt,
                    completedAt: null,
                  },
                });
                return;
              }
              yield* publishTerminal(active, "completed");
            }),
          steerTurn: () => Effect.void,
          interruptTurn: () =>
            Effect.gen(function* () {
              const active = (yield* Ref.get(state)).activeTurn;
              if (active !== null) {
                const updatedAt = yield* DateTime.now;
                yield* Queue.offer(events, {
                  type: "provider_thread.updated",
                  driver,
                  providerThread: {
                    ...active.input.providerThread,
                    status: "idle",
                    updatedAt,
                  },
                });
                yield* publishTerminal(active, "interrupted");
                yield* Ref.update(state, (current) => ({ ...current, activeTurn: null }));
              }
            }),
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => Effect.die("unused readThreadSnapshot"),
          rollbackThread: () => Effect.die("unused rollbackThread"),
          forkThread: () => Effect.die("unused forkThread"),
        };
      }),
  };
}

it.live("releases a session that was still opening when its thread was deleted", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("delete-while-connecting");
    const opening = yield* Deferred.make<ProviderSessionId>();
    const finishOpening = yield* Deferred.make<void>();
    const state = yield* Ref.make<RestartAdapterState>({
      activeTurn: null,
      opened: [],
      started: [],
      closedSessionCount: 0,
      failedReplacementOpen: false,
    });
    const adapter = makeRestartAdapter(state);
    const registry = ProviderAdapterRegistry.layerSingle({
      ...adapter,
      openSession: (input) =>
        adapter.openSession(input).pipe(
          Effect.tap(() => Deferred.succeed(opening, input.providerSessionId)),
          Effect.tap(() => Deferred.await(finishOpening)),
        ),
    });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const threadId = ThreadId.make("thread:delete-while-connecting");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:delete-while-connecting:create"),
        threadId,
        projectId: ProjectId.make("project:delete-while-connecting"),
        title: "Delete while connecting",
        modelSelection: initialSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:delete-while-connecting:send"),
        threadId,
        messageId: MessageId.make("message:delete-while-connecting"),
        text: "Review this worktree",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const draining = yield* worker.drain().pipe(Effect.forkScoped);
      const sessionId = yield* Deferred.await(opening);
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("command:delete-while-connecting:delete"),
        threadId,
      });
      assert.isNotNull((yield* orchestrator.getThreadProjection(threadId)).thread.deletedAt);
      yield* Deferred.succeed(finishOpening, undefined);
      yield* Fiber.join(draining);
      assert.isFalse(yield* sessions.isLive(sessionId));
      assert.equal((yield* Ref.get(state)).closedSessionCount, 1);
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry({ name: "delete-while-connecting" }, registry, {
          runEffectWorker: false,
        }),
      ),
    );
  }),
);

it.live("retries a failed selection restart session open before completing", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("selection-restart-lifecycle");
    const threadId = ThreadId.make("thread:selection-restart-lifecycle");
    const state = yield* Ref.make<RestartAdapterState>({
      activeTurn: null,
      opened: [],
      started: [],
      closedSessionCount: 0,
      failedReplacementOpen: false,
    });
    const layerRegistry = ProviderAdapterRegistry.layerSingle(makeRestartAdapter(state));

    const result = yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const eventSink = yield* EventSink.EventSinkV2;

      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:selection-restart:create"),
        threadId,
        projectId: ProjectId.make("project:selection-restart"),
        title: "Selection restart",
        modelSelection: initialSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
      });
      const running = yield* eventSink
        .stream({
          threadId,
          afterSequence: yield* eventSink.latestSequence({ threadId }),
        })
        .pipe(
          Stream.map((stored) => stored.event),
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:selection-restart:first"),
        threadId,
        messageId: MessageId.make("message:selection-restart:first"),
        text: "first",
        attachments: [],
        modelSelection: initialSelection,
        dispatchMode: { type: "start_immediately" },
      });
      yield* Fiber.join(running);
      yield* worker.drain();
      const activeProjection = yield* orchestrator.getThreadProjection(threadId);
      assert.isTrue(activeProjection.providerTurns.some((turn) => turn.status === "running"));
      const activeRunId = activeProjection.runs[0]?.id;
      if (activeRunId === undefined) {
        return yield* Effect.die("active restart test run is missing");
      }

      const completed = yield* eventSink
        .stream({
          threadId,
          afterSequence: yield* eventSink.latestSequence({ threadId }),
        })
        .pipe(
          Stream.map((stored) => stored.event),
          Stream.filter(
            (event) => event.type === "run.updated" && event.payload.status === "completed",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:selection-restart:second"),
        threadId,
        messageId: MessageId.make("message:selection-restart:second"),
        text: "second",
        attachments: [],
        modelSelection: replacementSelection,
        dispatchMode: { type: "restart_active", targetRunId: activeRunId },
      });
      yield* Fiber.join(completed);
      yield* worker.drain();
      return {
        projection: yield* orchestrator.getThreadProjection(threadId),
        captured: yield* Ref.get(state),
      };
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "selection-restart-lifecycle" },
          layerRegistry,
        ),
      ),
    );
    const { projection, captured } = result;

    assert.lengthOf(projection.runs, 1);
    assert.lengthOf(projection.attempts, 2);
    assert.deepEqual(
      projection.attempts.map((attempt) => attempt.status),
      ["superseded", "completed"],
    );
    assert.deepEqual(
      projection.providerTurns.map((turn) => turn.status),
      ["interrupted", "completed"],
    );
    assert.isFalse(
      projection.turnItems.some(
        (item) => item.type === "run_interrupt_request" || item.type === "run_interrupt_result",
      ),
      "selection restart supersede must not project hard-Stop interrupt items",
    );
    assert.equal(projection.runs.at(-1)?.modelSelection.model, replacementSelection.model);
    assert.deepEqual(modelSwitches(projection), [
      { from: initialSelection, to: replacementSelection },
    ]);
    assert.equal(projection.runs.at(-1)?.status, "completed");
    assert.isTrue(captured.failedReplacementOpen);
    assert.equal(captured.closedSessionCount, 0);
    assert.deepEqual(
      captured.opened.map((open) => [open.model, open.cwd]),
      [
        [initialSelection.model, cwd],
        [replacementSelection.model, cwd],
        [replacementSelection.model, cwd],
      ],
    );
    assert.deepEqual(
      captured.started.map((turn) => [turn.model, turn.cwd]),
      [
        [initialSelection.model, cwd],
        [replacementSelection.model, cwd],
      ],
    );
    assert.notEqual(
      projection.providerSessions[0]?.id,
      projection.providerThreads[0]?.providerSessionId,
    );
    assert.equal(
      projection.providerThreads[0]?.providerSessionId,
      projection.providerSessions.find((session) => session.model === replacementSelection.model)
        ?.id,
    );
  }),
);

// regression: #22971 an exclusive session closes on detach; that failed the run and held the queue
it.live.each(["pooled", "exclusive"] as const)(
  "a workspace handoff on a %s session completes its run and starts the queued continuation",
  (mode) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace(`workspace-handoff-${mode}`);
      const handoffCwd = yield* checkpointWorkspace(`workspace-handoff-${mode}-target`);
      const threadId = ThreadId.make(`thread:workspace-handoff:${mode}`);
      const state = yield* Ref.make<RestartAdapterState>({
        activeTurn: null,
        opened: [],
        started: [],
        closedSessionCount: 0,
        failedReplacementOpen: false,
      });
      const base = makeRestartAdapter(
        state,
        mode === "pooled" ? pooledCapabilities : exclusiveCapabilities,
      );
      const handoffToolId = TurnItemId.make(`turn-item:workspace-handoff:${mode}:tool`);
      // A session that closes on detach is never asked to interrupt: Claude's cannot answer.
      // Its turn is inside the handoff's own tool call, which the closed session never ends.
      const adapter: ProviderAdapter.ProviderAdapter["Service"] =
        mode === "pooled"
          ? base
          : {
              ...base,
              openSession: (input) =>
                Effect.gen(function* () {
                  const session = yield* base.openSession(input);
                  const toolEvents = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
                  return {
                    ...session,
                    events: Stream.merge(session.events, Stream.fromQueue(toolEvents)),
                    startTurn: (turn) =>
                      Effect.gen(function* () {
                        yield* session.startTurn(turn);
                        const now = yield* DateTime.now;
                        yield* Queue.offer(toolEvents, {
                          type: "turn_item.updated",
                          driver,
                          turnItem: {
                            id: handoffToolId,
                            type: "dynamic_tool",
                            threadId: turn.threadId,
                            runId: turn.runId,
                            nodeId: turn.rootNodeId,
                            providerThreadId: turn.providerThread.id,
                            providerTurnId: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                            nativeItemRef: null,
                            parentItemId: null,
                            ordinal: 1,
                            status: "running",
                            title: "t3_worktree_handoff",
                            toolName: "t3-code.t3_worktree_handoff",
                            input: {},
                            output: null,
                            startedAt: now,
                            completedAt: null,
                            updatedAt: now,
                          },
                        });
                      }),
                    interruptTurn: () => Effect.die("an exclusive handoff must not interrupt"),
                  };
                }),
            };
      const layerRegistry = ProviderAdapterRegistry.layerSingle(adapter);

      const projection = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const eventSink = yield* EventSink.EventSinkV2;

        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:workspace-handoff:create"),
          threadId,
          projectId: ProjectId.make("project:workspace-handoff"),
          title: "Workspace handoff",
          modelSelection: initialSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        const running = yield* eventSink
          .stream({
            threadId,
            afterSequence: yield* eventSink.latestSequence({ threadId }),
          })
          .pipe(
            Stream.map((stored) => stored.event),
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        const firstDispatch = yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:workspace-handoff:first"),
          threadId,
          messageId: MessageId.make("message:workspace-handoff:first"),
          text: "move to a worktree",
          attachments: [],
          modelSelection: initialSelection,
          dispatchMode: { type: "start_immediately" },
        });
        const firstRunId = firstDispatch.storedEvents.flatMap((entry) =>
          entry.event.type === "run.created" ? [entry.event.payload.id] : [],
        )[0];
        assert.isDefined(firstRunId);
        yield* Fiber.join(running);
        yield* worker.drain();

        const settled = yield* eventSink
          .stream({
            threadId,
            afterSequence: yield* eventSink.latestSequence({ threadId }),
          })
          .pipe(
            Stream.map((stored) => stored.event),
            Stream.filter(
              (event) =>
                event.type === "run.updated" &&
                event.payload.status !== "running" &&
                event.payload.status !== "queued" &&
                event.payload.status !== "starting",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        // The continuation starts from an async run.updated reaction, which drain alone does not await.
        const continuationRunning = yield* eventSink
          .stream({
            threadId,
            afterSequence: yield* eventSink.latestSequence({ threadId }),
          })
          .pipe(
            Stream.map((stored) => stored.event),
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        // What t3_worktree_handoff dispatches while the calling turn is still running.
        const bound = yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("command:workspace-handoff:rebind"),
          threadId,
          branch: "repro-handoff",
          worktreePath: handoffCwd,
          continuation: {
            messageId: MessageId.make("message:workspace-handoff:continuation"),
            resumeRunId: firstRunId!,
          },
        });
        // The detach can settle the run at once, so its follow-up must exist in the same commit.
        assert.deepEqual(
          bound.storedEvents.flatMap(({ event }) =>
            event.type === "run.created" ? [event.payload.status] : [],
          ),
          ["queued"],
        );
        yield* Fiber.join(settled);
        yield* Fiber.join(continuationRunning);
        yield* worker.drain();
        return yield* orchestrator.getThreadProjection(threadId);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: `workspace-handoff-${mode}` },
            layerRegistry,
          ),
        ),
      );

      assert.equal(projection.thread.worktreePath, handoffCwd);
      assert.equal(projection.runs[0]?.status, "completed");
      assert.isNotNull(projection.runs[0]?.checkpointId ?? null);
      assert.isFalse(
        projection.turnItems.some(
          (item) => item.type === "run_interrupt_result" || item.type === "error",
        ),
        "an intentional workspace handoff must not project an interrupt result or a failure",
      );
      if (mode === "exclusive") {
        // regression: #39410 the handoff's tool call stayed running after its session closed.
        assert.equal(
          projection.turnItems.find((item) => item.id === handoffToolId)?.status,
          "completed",
        );
      }
      assert.deepEqual(
        (yield* Ref.get(state)).started.map((turn) => turn.cwd),
        [cwd, handoffCwd],
      );
    }),
);

it.live("Stop during a restart interrupts the turn the restart could not stop", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("selection-restart-stop");
    const threadId = ThreadId.make("thread:selection-restart-stop");
    const state = yield* Ref.make<RestartAdapterState>({
      activeTurn: null,
      opened: [],
      started: [],
      closedSessionCount: 0,
      failedReplacementOpen: false,
    });
    const base = makeRestartAdapter(state);
    // A wedged provider ignores the restart's soft cancel; only Stop ends its turn.
    const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
      ...base,
      openSession: (input) =>
        base.openSession(input).pipe(
          Effect.map((session) => ({
            ...session,
            interruptTurn: (interrupt: ProviderAdapter.ProviderAdapterInterruptInput) =>
              interrupt.requestRuntimeRestart === true
                ? session.interruptTurn(interrupt)
                : Effect.never,
          })),
        ),
    };

    const result = yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const running = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:selection-restart-stop:create"),
        threadId,
        projectId: ProjectId.make("project:selection-restart-stop"),
        title: "Stop during restart",
        modelSelection: initialSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:selection-restart-stop:first"),
        threadId,
        messageId: MessageId.make("message:selection-restart-stop:first"),
        text: "first",
        attachments: [],
        modelSelection: initialSelection,
        dispatchMode: { type: "start_immediately" },
      });
      yield* worker.drain();
      yield* Fiber.join(running);
      const runId = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.id;

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:selection-restart-stop:steer"),
        threadId,
        messageId: MessageId.make("message:selection-restart-stop:steer"),
        text: "Are you still going?",
        attachments: [],
        modelSelection: initialSelection,
        dispatchMode: { type: "restart_active", targetRunId: runId },
      });
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("command:selection-restart-stop:stop"),
        threadId,
        runId,
      });
      yield* worker.drain();
      return {
        projection: yield* orchestrator.getThreadProjection(threadId),
        captured: yield* Ref.get(state),
      };
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "selection-restart-stop" },
          ProviderAdapterRegistry.layerSingle(adapter),
        ),
      ),
    );

    assert.isNull(result.captured.activeTurn);
    assert.lengthOf(result.captured.started, 1);
    assert.equal(result.projection.runs[0]?.status, "interrupted");
    assert.deepEqual(
      result.projection.providerTurns.map((turn) => turn.status),
      ["interrupted"],
    );
  }),
);

it.live(
  "restarts the live session on a model change when a newer stopped session record exists",
  () =>
    Effect.gen(function* () {
      const name = "selection-restart-dead-stopped";
      const cwd = yield* checkpointWorkspace(name);
      const threadId = ThreadId.make(`thread:${name}`);
      const state = yield* Ref.make<RestartAdapterState>({
        activeTurn: null,
        opened: [],
        started: [],
        closedSessionCount: 0,
        failedReplacementOpen: true,
      });
      const layerRegistry = ProviderAdapterRegistry.layerSingle(
        makeRestartAdapter(state, exclusiveCapabilities),
      );

      const result = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const dispatch = (step: string, modelSelection: ModelSelection) =>
          Effect.gen(function* () {
            const terminal = yield* orchestrator.streamDomainEvents.pipe(
              Stream.filter(
                (event) => event.type === "run.updated" && event.payload.status === "completed",
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`${name}:${step}`),
              threadId,
              messageId: MessageId.make(`${name}:${step}`),
              text: step,
              attachments: [],
              modelSelection,
              dispatchMode: { type: "start_immediately" },
            });
            yield* worker.drain();
            yield* Fiber.join(terminal);
            yield* worker.drain();
            return yield* orchestrator.getThreadProjection(threadId);
          });
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${name}:create`),
          threadId,
          projectId: ProjectId.make(`project:${name}`),
          title: name,
          modelSelection: seedSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        const first = yield* dispatch("first", seedSelection);
        const liveSession = first.providerSessions.find(
          (session) => session.status !== "stopped" && session.status !== "error",
        );
        assert.isDefined(liveSession);

        const deadAt = yield* DateTime.now;
        const deadSession: OrchestrationV2ProviderSession = {
          id: ProviderSessionId.make(`session:${name}:dead`),
          driver,
          providerInstanceId,
          status: "ready",
          cwd,
          model: seedSelection.model,
          capabilities: exclusiveCapabilities,
          createdAt: deadAt,
          updatedAt: deadAt,
          lastError: null,
        };
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`event:${name}:dead-attached`),
              type: "provider-session.attached",
              threadId,
              driver,
              providerInstanceId,
              occurredAt: deadAt,
              payload: deadSession,
            },
            {
              id: EventId.make(`event:${name}:dead-updated`),
              type: "provider-session.updated",
              threadId,
              driver,
              providerInstanceId,
              occurredAt: deadAt,
              payload: {
                ...deadSession,
                status: "stopped",
                updatedAt: deadAt,
                lastError: null,
              },
            },
          ],
        });

        const switchCommandId = CommandId.make(`${name}:switch`);
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: switchCommandId,
          threadId,
          modelSelection: replacementSelection,
        });
        yield* worker.drain();
        const storedSwitchEvents = yield* eventSink
          .readByCommandId({ commandId: switchCommandId })
          .pipe(Stream.runCollect);
        const detachedSessionIds = [...storedSwitchEvents].flatMap((stored) =>
          stored.event.type === "provider-session.detached"
            ? [stored.event.payload.providerSessionId]
            : [],
        );

        const second = yield* dispatch("second", replacementSelection);
        return {
          projection: second,
          captured: yield* Ref.get(state),
          liveSessionId: liveSession.id,
          detachedSessionIds,
        };
      }).pipe(Effect.provide(ProviderReplayHarness.layerWithRegistry({ name }, layerRegistry)));

      const { projection, captured } = result;
      assert.lengthOf(projection.runs, 2);
      assert.equal(projection.runs[1]?.modelSelection.model, replacementSelection.model);
      assert.deepEqual(modelSwitches(projection), [
        { from: seedSelection, to: replacementSelection },
      ]);
      assert.deepEqual(result.detachedSessionIds, [result.liveSessionId]);
      assert.equal(captured.closedSessionCount, 1);
      assert.deepEqual(
        captured.opened.map((open) => open.model),
        [seedSelection.model, replacementSelection.model],
      );
      assert.deepEqual(
        captured.started.map((turn) => turn.model),
        [seedSelection.model, replacementSelection.model],
      );
      const servingSession = projection.providerSessions.find(
        (session) =>
          session.id ===
          projection.providerThreads.find(
            (providerThread) => providerThread.id === projection.thread.activeProviderThreadId,
          )?.providerSessionId,
      );
      assert.equal(servingSession?.model, replacementSelection.model);
    }),
);

const accountSwitchModes = [
  "active",
  "idle",
  "selection-command",
  "pooled",
  "separate-home",
  "active-separate-home",
] as const;

it.live.each(accountSwitchModes)(
  "preserves native history only for compatible account switches (%s)",
  (mode) =>
    Effect.gen(function* () {
      const name = `shared-home-${mode}`;
      const active = mode === "active" || mode === "active-separate-home";
      const separateHome = mode === "separate-home" || mode === "active-separate-home";
      const cwd = yield* checkpointWorkspace(name);
      const threadId = ThreadId.make(`thread:${name}`);
      const targetId = ProviderInstanceId.make("codex-shadow-account");
      const state = yield* Ref.make<RestartAdapterState>({
        activeTurn: null,
        opened: [],
        started: [],
        closedSessionCount: 0,
        failedReplacementOpen: true,
      });
      const resumes: Array<{
        instanceId: ProviderInstanceId;
        nativeId: string | null | undefined;
      }> = [];
      const messages: string[] = [];
      const capabilities = mode === "pooled" ? pooledCapabilities : exclusiveCapabilities;
      const adapters = [providerInstanceId, targetId].map((instanceId) => {
        const base = makeRestartAdapter(state, capabilities, instanceId);
        return {
          ...base,
          openSession: (input) =>
            base.openSession(input).pipe(
              Effect.map((session) => ({
                ...session,
                resumeThread: (input) =>
                  Effect.gen(function* () {
                    resumes.push({
                      instanceId,
                      nativeId: input.providerThread.nativeThreadRef?.nativeId,
                    });
                    return yield* session.resumeThread(input);
                  }),
                startTurn: (input) =>
                  Effect.gen(function* () {
                    messages.push(input.message.text);
                    yield* session.startTurn(input);
                  }),
              })),
            ),
        } satisfies ProviderAdapter.ProviderAdapter["Service"];
      });
      const layerRegistry = Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistryV2, {
        get: (instanceId) =>
          Effect.succeed(adapters.find((adapter) => adapter.instanceId === instanceId)!),
        list: () => Effect.succeed([providerInstanceId, targetId]),
        getMetadata: (instanceId) =>
          Effect.succeed({
            driver,
            continuationKey: separateHome ? `codex:home:/${instanceId}` : "codex:home:/shared",
            enabled: true,
            capabilities,
          }),
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const selection = {
          ...initialSelection,
          model: active ? initialSelection.model : "complete",
        };
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`${name}:create`),
          threadId,
          projectId: ProjectId.make(`project:${name}`),
          title: name,
          modelSelection: selection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const dispatch = (step: string, modelSelection: ModelSelection, targetRunId?: RunId) =>
          Effect.gen(function* () {
            const terminal = yield* orchestrator.streamDomainEvents.pipe(
              Stream.filter((event) =>
                active && step === "first"
                  ? event.type === "provider-turn.updated" && event.payload.status === "running"
                  : event.type === "run.updated" && event.payload.status === "completed",
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`${name}:${step}`),
              threadId,
              messageId: MessageId.make(`${name}:${step}`),
              text: step,
              attachments: [],
              modelSelection,
              dispatchMode:
                targetRunId === undefined
                  ? { type: "start_immediately" }
                  : { type: "restart_active", targetRunId },
              createdBy: "user",
              creationSource: "web",
            });
            yield* worker.drain();
            yield* Fiber.join(terminal);
            yield* worker.drain();
            return yield* orchestrator.getThreadProjection(threadId);
          });
        const first = yield* dispatch("first", selection);
        const originalThread = first.providerThreads.find(
          (thread) => thread.id === first.thread.activeProviderThreadId,
        )!;
        const targetSelection = { instanceId: targetId, model: "complete" };
        if (mode === "selection-command") {
          yield* orchestrator.dispatch({
            type: "provider.switch",
            commandId: CommandId.make(`${name}:switch`),
            threadId,
            modelSelection: targetSelection,
          });
          yield* worker.drain();
        }
        const second = yield* dispatch(
          "second",
          targetSelection,
          active ? first.runs[0]!.id : undefined,
        );
        const targetThread = second.providerThreads.find(
          (thread) => thread.id === second.thread.activeProviderThreadId,
        )!;
        if (separateHome) {
          assert.notEqual(targetThread.id, originalThread.id);
          assert.lengthOf(second.contextHandoffs, 1);
          assert.deepEqual(
            second.turnItems.flatMap((item) =>
              item.type === "handoff" ? [item.contextHandoffId] : [],
            ),
            [second.contextHandoffs[0]!.id],
          );
          assert.lengthOf(second.contextTransfers, 1);
          assert.isEmpty(resumes);
          assert.notEqual(messages[1], "second");
          return;
        }
        assert.equal(targetThread.id, originalThread.id);
        assert.deepEqual(targetThread.nativeThreadRef, originalThread.nativeThreadRef);
        assert.equal(targetThread.providerInstanceId, targetId);
        assert.notEqual(targetThread.providerSessionId, originalThread.providerSessionId);
        assert.isEmpty(second.contextHandoffs);
        assert.isEmpty(second.contextTransfers);
        assert.deepEqual(resumes, [
          { instanceId: targetId, nativeId: originalThread.nativeThreadRef?.nativeId },
        ]);
        assert.deepEqual(messages, ["first", "second"]);
        assert.equal((yield* Ref.get(state)).closedSessionCount, mode === "pooled" ? 0 : 1);
        if (mode === "pooled") {
          assert.isFalse(
            second.providerSessions.some(
              (session) => session.id === originalThread.providerSessionId,
            ),
          );
        }
        const third = yield* dispatch("third", { ...selection, model: "complete" });
        const returnedThread = third.providerThreads.find(
          (thread) => thread.id === third.thread.activeProviderThreadId,
        )!;
        assert.equal(returnedThread.id, originalThread.id);
        assert.deepEqual(returnedThread.nativeThreadRef, originalThread.nativeThreadRef);
        assert.equal(returnedThread.providerInstanceId, providerInstanceId);
        assert.isEmpty(third.contextHandoffs);
        assert.deepEqual(messages, ["first", "second", "third"]);
      }).pipe(Effect.provide(ProviderReplayHarness.layerWithRegistry({ name }, layerRegistry)));
    }),
);

it.live.each([
  { name: "antigravity-cwd-handoff-recorded", stripFirstSessionCwd: false },
  { name: "antigravity-cwd-handoff-legacy", stripFirstSessionCwd: true },
])(
  "Antigravity starts a fresh native session with recovered context after a worktree handoff ($name)",
  ({ name, stripFirstSessionCwd }) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace(`${name}-base`);
      const handoffCwd = yield* checkpointWorkspace(`${name}-worktree`);
      const agyInstanceId = ProviderInstanceId.make(`${name}-instance`);
      const agySelection = {
        instanceId: agyInstanceId,
        model: "gemini-test-low",
      } satisfies ModelSelection;
      const threadId = ThreadId.make(`thread:${name}`);
      const requestLogPath = `${handoffCwd}/agy-requests.ndjson`;
      let spawnCount = 0;
      const openedInputs: Array<ProviderAdapter.ProviderAdapterOpenSessionInput> = [];

      const agyBaseLayers = Layer.mergeAll(
        NodeServices.layer,
        IdAllocator.layer,
        TestProviderHost.layer().pipe(
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ).pipe(Layer.provideMerge(NodeCrypto.layer));

      const layerRegistry = Layer.unwrap(
        Effect.gen(function* () {
          const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const path = yield* Path.Path;
          const crypto = yield* SecureRandom.SecureRandom;
          const mockAgentPath = yield* path.fromFileUrl(
            new URL("../../scripts/acp-mock-agent.ts", import.meta.url),
          );
          const baseAdapter = yield* makeAntigravityAdapter({
            instanceId: agyInstanceId,
            selfInvocation: yield* resolveSelfInvocation(),
            makeRuntime: (runtimeInput) => {
              spawnCount += 1;
              const processSessionId = `mock-session-${spawnCount}`;
              return makeAntigravityAcpRuntime({
                ...runtimeInput,
                childProcessSpawner,
                spawn: {
                  command: process.execPath,
                  args: [mockAgentPath],
                  cwd: runtimeInput.cwd,
                  env: {
                    T3_ACP_ANTIGRAVITY: "1",
                    T3_ACP_REQUEST_LOG_PATH: requestLogPath,
                    T3_ACP_SESSION_ID: processSessionId,
                  },
                },
              }).pipe(Effect.provideService(SecureRandom.SecureRandom, crypto));
            },
            withProcess: (_stop, task) => task,
            defaultModel: Effect.undefined,
          });
          let strippedOnce = false;
          const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
            ...baseAdapter,
            openSession: (openInput) => {
              openedInputs.push(openInput);
              return baseAdapter.openSession(openInput).pipe(
                Effect.map((session) =>
                  !stripFirstSessionCwd
                    ? session
                    : {
                        ...session,
                        ensureThread: (ensureInput) =>
                          session.ensureThread(ensureInput).pipe(
                            Effect.map((thread) => {
                              if (strippedOnce) return thread;
                              strippedOnce = true;
                              return {
                                ...thread,
                                nativeMetadata:
                                  thread.nativeMetadata?.itemIdentityVersion === undefined
                                    ? null
                                    : {
                                        itemIdentityVersion:
                                          thread.nativeMetadata.itemIdentityVersion,
                                      },
                              };
                            }),
                          ),
                      },
                ),
              );
            },
          };
          return ProviderAdapterRegistry.layerSingle(adapter);
        }).pipe(Effect.provide(agyBaseLayers)),
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;

        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${name}:create`),
          threadId,
          projectId: ProjectId.make(`project:${name}`),
          title: "Antigravity handoff",
          modelSelection: agySelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });

        const dispatchAndWait = (label: string, text: string) =>
          Effect.gen(function* () {
            const afterSequence = yield* eventSink.latestSequence({ threadId });
            const completed = yield* eventSink.stream({ threadId, afterSequence }).pipe(
              Stream.map((stored) => stored.event),
              Stream.filter(
                (event) =>
                  event.type === "run.updated" &&
                  (event.payload.status === "completed" || event.payload.status === "failed"),
              ),
              Stream.take(1),
              Stream.runHead,
              Effect.forkScoped,
            );
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`${name}:send:${label}`),
              threadId,
              messageId: MessageId.make(`${name}:msg:${label}`),
              text,
              attachments: [],
              modelSelection: agySelection,
              dispatchMode: { type: "start_immediately" },
            });
            const done = yield* Fiber.join(completed);
            yield* worker.drain();
            assert.equal(
              done._tag === "Some" && done.value.type === "run.updated"
                ? done.value.payload.status
                : undefined,
              "completed",
            );
            return yield* orchestrator.getThreadProjection(threadId);
          });

        const first = yield* dispatchAndWait("first", "inspect repository");
        const firstThread = first.providerThreads.find(
          (candidate) => candidate.id === first.thread.activeProviderThreadId,
        )!;
        const firstNativeId = firstThread.nativeThreadRef?.nativeId;
        if (typeof firstNativeId !== "string") {
          assert.fail("expected native session id");
        }
        assert.equal(spawnCount, 1);

        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`${name}:handoff`),
          threadId,
          branch: "feat/handoff",
          worktreePath: handoffCwd,
        });
        yield* worker.drain();

        const second = yield* dispatchAndWait("second", "continue in worktree");
        assert.deepEqual(
          openedInputs.map((entry) => ({
            cwd: entry.runtimePolicy.cwd,
            initialNativeThreadId: entry.initialNativeThreadId,
            initialSessionCwd: entry.initialSessionCwd,
          })),
          [
            { cwd, initialNativeThreadId: undefined, initialSessionCwd: undefined },
            { cwd: handoffCwd, initialNativeThreadId: firstNativeId, initialSessionCwd: cwd },
          ],
        );
        const secondThread = second.providerThreads.find(
          (candidate) => candidate.id === second.thread.activeProviderThreadId,
        )!;
        const secondNativeId = secondThread.nativeThreadRef!.nativeId;
        assert.equal(secondThread.id, firstThread.id);
        assert.notEqual(secondNativeId, firstNativeId);
        assert.equal(secondThread.nativeMetadata?.sessionCwd, handoffCwd);
        assert.equal(spawnCount, 2);
        assert.lengthOf(second.contextHandoffs, 1);
        assert.isTrue(second.turnItems.some((item) => item.type === "handoff"));

        yield* sessions.release({
          providerSessionId: secondThread.providerSessionId!,
          reason: "idle_timeout",
        });

        const third = yield* dispatchAndWait("third", "follow up in same worktree");
        const thirdThread = third.providerThreads.find(
          (candidate) => candidate.id === third.thread.activeProviderThreadId,
        )!;
        assert.equal(thirdThread.nativeThreadRef?.nativeId, secondNativeId);
        assert.equal(thirdThread.nativeMetadata?.sessionCwd, handoffCwd);
        assert.equal(spawnCount, 3);
        assert.lengthOf(third.contextHandoffs, 1);
      }).pipe(Effect.provide(ProviderReplayHarness.layerWithRegistry({ name }, layerRegistry)));

      const requests = yield* FileSystem.FileSystem.use((fs) =>
        fs.readFileString(requestLogPath),
      ).pipe(
        Effect.provide(NodeServices.layer),
        Effect.map((content) =>
          content
            .trim()
            .split("\n")
            .filter((line) => line.length > 0)
            .map(
              (line) =>
                JSON.parse(line) as {
                  readonly method?: string;
                  readonly params?: { readonly sessionId?: string; readonly cwd?: string };
                },
            ),
        ),
      );
      const sessionNewCwds = requests
        .filter((request) => request.method === "session/new")
        .map((request) => request.params?.cwd);
      assert.deepEqual(sessionNewCwds, [cwd, handoffCwd]);
      const resumeRequests = requests.filter(
        (request) => request.method === "session/resume" || request.method === "session/load",
      );
      assert.lengthOf(resumeRequests, 1);
      assert.equal(resumeRequests[0]?.method, "session/resume");
      assert.equal(resumeRequests[0]?.params?.cwd, handoffCwd);
    }),
);
