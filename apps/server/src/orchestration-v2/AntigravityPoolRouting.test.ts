import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as AntigravityPoolRouter from "../provider/AntigravityPoolRouter.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { AntigravityProviderCapabilities } from "../provider/acp/AntigravityConfig.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";

const START_MS = Date.parse("2026-07-01T09:00:00.000Z");
const CHECKED_AT = DateTime.formatIso(DateTime.makeUnsafe(START_MS));
const AGY_DRIVER = ProviderDriverKind.make("antigravity");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const AG1_ID = ProviderInstanceId.make("antigravity");
const AG2_ID = ProviderInstanceId.make("antigravity_2");
const CODEX_ID = ProviderInstanceId.make("codex");
const NEON = "gemini-4-neon";

function makeAgySnapshot(
  instanceId: ProviderInstanceId,
  overrides: Partial<ServerProvider> = {},
): ServerProvider {
  return {
    instanceId,
    driver: AGY_DRIVER,
    displayName: instanceId,
    enabled: true,
    installed: true,
    version: "1.5.30",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: CHECKED_AT,
    models: [
      {
        slug: NEON,
        name: "Gemini 4 Neon",
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
    ],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: CHECKED_AT,
      windows: [
        {
          id: "gemini-5h",
          kind: "session",
          label: "Gemini · 5-hour",
          usedPercent: 20,
          resetsAt: DateTime.formatIso(DateTime.makeUnsafe(START_MS + 2 * 60 * 60_000)),
          windowDurationMins: 300,
        },
      ],
    },
    ...overrides,
  };
}

function makeRegistryLayer(providers: ReadonlyArray<ServerProvider>) {
  return Layer.effect(
    ProviderRegistry.ProviderRegistry,
    Effect.map(ProviderRegistry.ProviderRegistry, (empty) =>
      ProviderRegistry.ProviderRegistry.of({
        ...empty,
        getProviders: Effect.succeed(providers),
        refresh: () => Effect.succeed(providers),
      }),
    ),
  ).pipe(Layer.provide(ProviderRegistry.layerEmpty));
}

describe("Orchestrator and ThreadManagement Antigravity pooling", () => {
  it.effect(
    "does not double-route or double-count load on empty thread.create followed by first message.dispatch",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_MS);
        const cwd = yield* checkpointWorkspace("agy-pool-empty-create");
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const ag1Adapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId: AG1_ID,
          driver: AGY_DRIVER,
          model: NEON,
          cwd,
          capabilities: AntigravityProviderCapabilities,
          turns,
        });
        const ag2Adapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId: AG2_ID,
          driver: AGY_DRIVER,
          model: NEON,
          cwd,
          capabilities: AntigravityProviderCapabilities,
          turns,
        });
        const providers = [makeAgySnapshot(AG1_ID), makeAgySnapshot(AG2_ID)];
        const poolSettings: Partial<ServerSettings> = {
          antigravityAccountPoolingEnabled: true,
          providerInstances: {
            [AG1_ID]: { driver: AGY_DRIVER, enabled: true, config: {} },
            [AG2_ID]: { driver: AGY_DRIVER, enabled: true, config: {} },
          },
        };
        const registryLayer = makeRegistryLayer(providers);
        const settingsLayer = ServerSettingsService.layerTest(poolSettings);
        const poolRouterLayer = AntigravityPoolRouter.layer.pipe(
          Layer.provide(Layer.merge(settingsLayer, registryLayer)),
        );
        const layerTest = ProviderReplayHarness.layerWithRegistry(
          { name: "agy-pool-empty-create" },
          ProviderAdapterRegistry.layerFromAdapters([ag1Adapter, ag2Adapter]),
          { runEffectWorker: false, settings: poolSettings },
        ).pipe(Layer.provideMerge(Layer.mergeAll(registryLayer, poolRouterLayer, settingsLayer)));

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const router = yield* AntigravityPoolRouter.AntigravityPoolRouter;
          const threadId = ThreadId.make("thread:empty-create-pooled");
          const projectId = ProjectId.make("project:empty-create-pooled");

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd-empty-create"),
            threadId,
            projectId,
            title: "Empty pooled thread",
            modelSelection: { instanceId: AG1_ID, model: NEON },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });

          const rankedAfterCreate = yield* router.rankAccounts({ model: NEON });
          assert.deepStrictEqual(
            rankedAfterCreate.map((entry) => entry.activeLoad),
            [0, 0],
          );

          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd-first-send"),
            messageId: MessageId.make("msg-first-send"),
            threadId,
            modelSelection: { instanceId: AG1_ID, model: NEON },
            text: "First message",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });

          const afterSend = yield* orchestrator.getThreadProjection(threadId);
          assert.strictEqual(afterSend.thread.providerInstanceId, AG1_ID);
          const rankedAfterSend = yield* router.rankAccounts({ model: NEON });
          const totalLoad = rankedAfterSend.reduce((sum, entry) => sum + entry.activeLoad, 0);
          assert.strictEqual(totalLoad, 1);
        }).pipe(Effect.provide(layerTest));
      }),
  );

  it.effect(
    "allows project-disabled primary antigravity in ThreadManagementService and routes thread.model-selection.set from codex to healthy antigravity_2",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_MS);
        const cwd = yield* checkpointWorkspace("agy-pool-primary-disabled");
        const projectId = ProjectId.make("project:primary-disabled");
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const codexAdapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId: CODEX_ID,
          driver: CODEX_DRIVER,
          model: "gpt-6.3-astra",
          cwd,
          capabilities: AntigravityProviderCapabilities,
          turns,
        });
        const ag1Adapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId: AG1_ID,
          driver: AGY_DRIVER,
          model: NEON,
          cwd,
          capabilities: AntigravityProviderCapabilities,
          turns,
        });
        const ag2Adapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId: AG2_ID,
          driver: AGY_DRIVER,
          model: NEON,
          cwd,
          capabilities: AntigravityProviderCapabilities,
          turns,
        });
        const providers: ReadonlyArray<ServerProvider> = [
          makeAgySnapshot(AG1_ID, {
            status: "error",
            auth: { status: "unauthenticated" },
            models: [],
          }),
          makeAgySnapshot(AG2_ID),
          {
            ...makeAgySnapshot(CODEX_ID),
            instanceId: CODEX_ID,
            driver: CODEX_DRIVER,
            displayName: "Codex",
            models: [
              {
                slug: "gpt-6.3-astra",
                name: "GPT 6.3 Astra",
                isCustom: false,
                isDefault: true,
                capabilities: null,
              },
            ],
            usageLimits: undefined,
          },
        ];
        const poolSettings: Partial<ServerSettings> = {
          antigravityAccountPoolingEnabled: true,
          providerInstances: {
            [CODEX_ID]: { driver: CODEX_DRIVER, enabled: true, config: {} },
            [AG1_ID]: { driver: AGY_DRIVER, enabled: true, config: {} },
            [AG2_ID]: { driver: AGY_DRIVER, enabled: true, config: {} },
          },
          projectSettingsOverrides: {
            [projectId]: {
              providerInstances: {
                [AG1_ID]: { enabled: false },
              },
            },
          },
        };
        const registryLayer = makeRegistryLayer(providers);
        const settingsLayer = ServerSettingsService.layerTest(poolSettings);
        const poolRouterLayer = AntigravityPoolRouter.layer.pipe(
          Layer.provide(Layer.merge(settingsLayer, registryLayer)),
        );
        const layerTest = ProviderReplayHarness.layerWithRegistry(
          { name: "agy-pool-primary-disabled" },
          ProviderAdapterRegistry.layerFromAdapters([codexAdapter, ag1Adapter, ag2Adapter]),
          { runEffectWorker: false, settings: poolSettings },
        ).pipe(Layer.provideMerge(Layer.mergeAll(registryLayer, poolRouterLayer, settingsLayer)));

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const threadId = ThreadId.make("thread:codex-to-agy-pool");

          yield* threads.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd-create-codex"),
            threadId,
            projectId,
            title: "Codex thread",
            modelSelection: { instanceId: CODEX_ID, model: "gpt-6.3-astra" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });

          yield* threads.dispatch({
            type: "thread.model-selection.set",
            commandId: CommandId.make("cmd-switch-agy"),
            threadId,
            modelSelection: { instanceId: AG1_ID, model: NEON },
          });

          const afterSwitch = yield* orchestrator.getThreadProjection(threadId);
          assert.strictEqual(afterSwitch.thread.providerInstanceId, AG2_ID);

          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            eventSink
              .latestSequence()
              .pipe(
                Effect.flatMap((afterSequence) =>
                  orchestrator
                    .streamDomainEventsFrom(afterSequence)
                    .pipe(
                      Stream.filter(predicate),
                      Stream.take(1),
                      Stream.runDrain,
                      Effect.forkScoped,
                    ),
                ),
              );

          const firstAgyRunning = yield* watch(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.threadId === threadId &&
              event.payload.status === "running",
          );
          yield* threads.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd-send-canonical-agy"),
            messageId: MessageId.make("msg-send-canonical-agy"),
            threadId,
            modelSelection: { instanceId: AG1_ID, model: NEON },
            text: "Continue on Antigravity",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(firstAgyRunning);

          const afterDispatch = yield* orchestrator.getThreadProjection(threadId);
          assert.strictEqual(afterDispatch.thread.providerInstanceId, AG2_ID);
          assert.isNotNull(afterDispatch.thread.activeProviderThreadId);
          assert.strictEqual(afterDispatch.runs.at(-1)?.providerInstanceId, AG2_ID);

          const firstTurn = turns.find((candidate) => candidate.turn.threadId === threadId)!;
          const firstProviderTurn = afterDispatch.providerTurns[0]!;
          const firstCompleted = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.threadId === threadId &&
              event.payload.status === "completed",
          );
          const now = yield* DateTime.now;
          yield* Effect.forEach(
            [
              {
                type: "provider_turn.updated",
                driver: AGY_DRIVER,
                providerTurn: { ...firstProviderTurn, status: "completed", completedAt: now },
              },
              {
                type: "turn.terminal",
                driver: AGY_DRIVER,
                providerThreadId: firstProviderTurn.providerThreadId,
                providerTurnId: firstProviderTurn.id,
                runOrdinal: firstTurn.turn.runOrdinal,
                status: "completed",
                failure: null,
                threadDisposition: "reusable",
              },
            ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
            (event) => Queue.offer(firstTurn.events, event),
            { discard: true },
          );
          yield* Fiber.join(firstCompleted);
          yield* worker.drain();

          const handoffsBeforeFollowUp = (yield* orchestrator.getThreadProjection(threadId))
            .contextHandoffs.length;
          yield* threads.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd-followup-canonical-agy"),
            messageId: MessageId.make("msg-followup-canonical-agy"),
            threadId,
            modelSelection: { instanceId: AG1_ID, model: NEON },
            text: "Follow up on started pooled thread",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          const afterFollowUp = yield* orchestrator.getThreadProjection(threadId);
          assert.strictEqual(afterFollowUp.thread.providerInstanceId, AG2_ID);
          assert.strictEqual(afterFollowUp.runs.at(-1)?.providerInstanceId, AG2_ID);
          assert.strictEqual(afterFollowUp.contextHandoffs.length, handoffsBeforeFollowUp);
        }).pipe(Effect.provide(layerTest));
      }),
  );

  it.effect(
    "binds delegated subagent handoff runs to parent follow-up tasks and skips cancelled subagents",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_MS);
        const cwd = yield* checkpointWorkspace("agy-pool-subagent-handoff");
        const projectId = ProjectId.make("project:subagent-handoff");
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const ag1Adapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId: AG1_ID,
          driver: AGY_DRIVER,
          model: NEON,
          cwd,
          capabilities: AntigravityProviderCapabilities,
          turns,
        });
        const ag2Adapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId: AG2_ID,
          driver: AGY_DRIVER,
          model: NEON,
          cwd,
          capabilities: AntigravityProviderCapabilities,
          turns,
        });
        const ag3Id = ProviderInstanceId.make("antigravity_3");
        const ag3Adapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId: ag3Id,
          driver: AGY_DRIVER,
          model: NEON,
          cwd,
          capabilities: AntigravityProviderCapabilities,
          turns,
        });
        const providers = [
          makeAgySnapshot(AG1_ID, {
            usageLimits: {
              checkedAt: CHECKED_AT,
              windows: [
                {
                  id: "gemini-5h",
                  kind: "session",
                  label: "Gemini · 5-hour",
                  usedPercent: 20,
                  resetsAt: DateTime.formatIso(DateTime.makeUnsafe(START_MS + 4 * 60 * 60_000)),
                  windowDurationMins: 300,
                },
              ],
            },
          }),
          makeAgySnapshot(AG2_ID, {
            usageLimits: {
              checkedAt: CHECKED_AT,
              windows: [
                {
                  id: "gemini-5h",
                  kind: "session",
                  label: "Gemini · 5-hour",
                  usedPercent: 20,
                  resetsAt: DateTime.formatIso(DateTime.makeUnsafe(START_MS + 1 * 60 * 60_000)),
                  windowDurationMins: 300,
                },
              ],
            },
          }),
          makeAgySnapshot(ag3Id, {
            usageLimits: {
              checkedAt: CHECKED_AT,
              windows: [
                {
                  id: "gemini-5h",
                  kind: "session",
                  label: "Gemini · 5-hour",
                  usedPercent: 20,
                  resetsAt: DateTime.formatIso(DateTime.makeUnsafe(START_MS + 6 * 60 * 60_000)),
                  windowDurationMins: 300,
                },
              ],
            },
          }),
        ];
        const poolSettings: Partial<ServerSettings> = {
          antigravityAccountPoolingEnabled: true,
          autoResumeLimitedThreads: false,
          snoozeLimitedThreads: false,
          providerInstances: {
            [AG1_ID]: { driver: AGY_DRIVER, enabled: true, config: {} },
            [AG2_ID]: { driver: AGY_DRIVER, enabled: true, config: {} },
            [ag3Id]: { driver: AGY_DRIVER, enabled: true, config: {} },
          },
        };
        const registryLayer = makeRegistryLayer(providers);
        const settingsLayer = ServerSettingsService.layerTest(poolSettings);
        const poolRouterLayer = AntigravityPoolRouter.layer.pipe(
          Layer.provide(Layer.merge(settingsLayer, registryLayer)),
        );
        const sweeps = new Map<string, Effect.Effect<void>>();
        const base = ProviderReplayHarness.layerWithRegistry(
          { name: "agy-pool-subagent-handoff" },
          ProviderAdapterRegistry.layerFromAdapters([ag1Adapter, ag2Adapter, ag3Adapter]),
          { runEffectWorker: false, settings: poolSettings },
        ).pipe(Layer.provideMerge(Layer.mergeAll(registryLayer, poolRouterLayer, settingsLayer)));
        const layerTest = UsageLimitRecoveryWorker.layer.pipe(
          Layer.provide(
            Layer.merge(
              settingsLayer,
              Layer.succeed(Scheduler.Scheduler, {
                register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
                  Effect.gen(function* () {
                    const context = yield* Effect.context<R>();
                    sweeps.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
                  }),
              }),
            ),
          ),
          Layer.provideMerge(base),
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const parentThreadId = ThreadId.make("thread:parent-subagent-handoff");
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            eventSink
              .latestSequence()
              .pipe(
                Effect.flatMap((afterSequence) =>
                  orchestrator
                    .streamDomainEventsFrom(afterSequence)
                    .pipe(
                      Stream.filter(predicate),
                      Stream.take(1),
                      Stream.runDrain,
                      Effect.forkScoped,
                    ),
                ),
              );

          const parentRunning = yield* watch(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.threadId === parentThreadId &&
              event.payload.status === "running",
          );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd-parent-subagent"),
            threadId: parentThreadId,
            projectId,
            title: "Parent",
            modelSelection: { instanceId: AG1_ID, model: NEON },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            initialMessage: {
              messageId: MessageId.make("msg-parent-subagent"),
              text: "Coordinate work",
              attachments: [],
            },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(parentRunning);
          const parentProj = yield* orchestrator.getThreadProjection(parentThreadId);
          const parentRun = parentProj.runs[0]!;

          const childRunning = yield* watch(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.threadId !== parentThreadId &&
              event.payload.status === "running",
          );
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make("cmd-delegate-child"),
            parentThreadId,
            parentRunId: parentRun.id,
            parentNodeId: parentRun.rootNodeId!,
            title: "Child worker",
            task: "Investigate issue",
            modelSelection: { instanceId: AG2_ID, model: NEON },
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
          });
          yield* worker.drain();
          yield* Fiber.join(childRunning);

          const parentWithChild = yield* orchestrator.getThreadProjection(parentThreadId);
          const childThreadId = parentWithChild.subagents[0]!.childThreadId!;
          const childBeforeFail = yield* orchestrator.getThreadProjection(childThreadId);
          const childProviderTurn = childBeforeFail.providerTurns[0]!;
          const childScriptedTurn = turns.find(
            (candidate) => candidate.turn.threadId === childThreadId,
          )!;
          const childFailed = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.threadId === childThreadId &&
              event.payload.status === "failed",
          );
          const now = yield* DateTime.now;
          yield* Effect.forEach(
            [
              {
                type: "provider_turn.updated",
                driver: AGY_DRIVER,
                providerTurn: { ...childProviderTurn, status: "failed", completedAt: now },
              },
              {
                type: "turn.terminal",
                driver: AGY_DRIVER,
                providerThreadId: childProviderTurn.providerThreadId,
                providerTurnId: childProviderTurn.id,
                runOrdinal: childScriptedTurn.turn.runOrdinal,
                failureItemOrdinal: 1,
                status: "failed",
                failure: {
                  class: "usage_limit",
                  message: "Quota reached on subagent.",
                  code: null,
                  retryable: null,
                  resetAt: DateTime.formatIso(DateTime.add(now, { hours: 1 })),
                },
                threadDisposition: "reusable",
              },
            ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
            (event) => Queue.offer(childScriptedTurn.events, event),
            { discard: true },
          );
          yield* Fiber.join(childFailed);
          yield* worker.drain();

          const sweep = sweeps.get("usage-limit-recovery")!;
          yield* sweep;
          yield* worker.drain();

          const childAfterHandoff = yield* orchestrator.getThreadProjection(childThreadId);
          assert.strictEqual(childAfterHandoff.thread.providerInstanceId, AG1_ID);
          const handoffRun = childAfterHandoff.runs.at(-1)!;
          assert.isDefined(handoffRun.delegatedTaskId);
          const parentAfterHandoff = yield* orchestrator.getThreadProjection(parentThreadId);
          assert.isTrue(
            parentAfterHandoff.subagents.some(
              (task) =>
                task.id === handoffRun.delegatedTaskId && task.childThreadId === childThreadId,
            ),
          );

          const cancelledRunning = yield* watch(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.threadId !== parentThreadId &&
              event.threadId !== childThreadId &&
              event.payload.status === "running",
          );
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make("cmd-delegate-cancelled-child"),
            parentThreadId,
            parentRunId: parentRun.id,
            parentNodeId: parentRun.rootNodeId!,
            title: "Cancelled child",
            task: "Cancel me",
            modelSelection: { instanceId: AG1_ID, model: NEON },
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
          });
          yield* worker.drain();
          yield* Fiber.join(cancelledRunning);

          const threads = yield* ThreadManagement.ThreadManagementService;
          const parentWithCancelled = yield* orchestrator.getThreadProjection(parentThreadId);
          const cancelledTask = parentWithCancelled.subagents.find(
            (task) => task.title === "Cancelled child",
          )!;
          const cancelledChildId = cancelledTask.childThreadId!;
          const cancelledProj = yield* orchestrator.getThreadProjection(cancelledChildId);
          const cancelledProviderTurn = cancelledProj.providerTurns[0]!;
          const cancelledScriptedTurn = turns.find(
            (candidate) => candidate.turn.threadId === cancelledChildId,
          )!;
          const cancelledFailed = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.threadId === cancelledChildId &&
              event.payload.status === "failed",
          );
          yield* Effect.forEach(
            [
              {
                type: "provider_turn.updated",
                driver: AGY_DRIVER,
                providerTurn: { ...cancelledProviderTurn, status: "failed", completedAt: now },
              },
              {
                type: "turn.terminal",
                driver: AGY_DRIVER,
                providerThreadId: cancelledProviderTurn.providerThreadId,
                providerTurnId: cancelledProviderTurn.id,
                runOrdinal: cancelledScriptedTurn.turn.runOrdinal,
                failureItemOrdinal: 1,
                status: "failed",
                failure: {
                  class: "usage_limit",
                  message: "Quota reached before parent cancellation.",
                  code: null,
                  retryable: null,
                  resetAt: DateTime.formatIso(DateTime.add(now, { hours: 1 })),
                },
                threadDisposition: "reusable",
              },
            ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
            (event) => Queue.offer(cancelledScriptedTurn.events, event),
            { discard: true },
          );
          yield* Fiber.join(cancelledFailed);
          yield* worker.drain();
          yield* threads.dispatch({
            type: "delegated_task.completion-delivery.dispose",
            commandId: CommandId.make("cmd-dispose-cancelled-child"),
            parentThreadId,
            taskId: cancelledTask.id,
          });
          yield* threads.cancelDelegatedTask({
            parentThreadId,
            taskId: cancelledTask.id,
            command: {
              type: "thread.stop",
              commandId: CommandId.make("cmd-stop-cancelled-child"),
              threadId: cancelledChildId,
              stopDelegatedTasks: false,
              reason: "Cancelled by parent",
              stoppedBy: { threadId: parentThreadId },
            },
            stopDescendants: () => Effect.void,
          });
          yield* worker.drain();
          const cancelledBeforeSweep = yield* orchestrator.getThreadProjection(cancelledChildId);
          const runsBeforeSweep = cancelledBeforeSweep.runs.length;
          yield* sweep;
          yield* worker.drain();
          const cancelledAfterSweep = yield* orchestrator.getThreadProjection(cancelledChildId);
          assert.strictEqual(cancelledAfterSweep.runs.length, runsBeforeSweep);
        }).pipe(Effect.provide(layerTest));
      }),
  );

  it.effect(
    "hands off an idle pooled Antigravity thread to an account with a materially sooner reset timer",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_MS);
        const cwd = yield* checkpointWorkspace("agy-pool-reset-urgency");
        const projectId = ProjectId.make("project:reset-urgency");
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const ag1Adapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId: AG1_ID,
          driver: AGY_DRIVER,
          model: NEON,
          cwd,
          capabilities: AntigravityProviderCapabilities,
          turns,
        });
        const ag2Adapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId: AG2_ID,
          driver: AGY_DRIVER,
          model: NEON,
          cwd,
          capabilities: AntigravityProviderCapabilities,
          turns,
        });
        let currentProviders: ReadonlyArray<ServerProvider> = [
          makeAgySnapshot(AG1_ID, {
            usageLimits: {
              checkedAt: CHECKED_AT,
              windows: [
                {
                  id: "gemini-5h",
                  kind: "session",
                  label: "Gemini · 5-hour",
                  usedPercent: 20,
                  resetsAt: DateTime.formatIso(DateTime.makeUnsafe(START_MS + 2 * 60 * 60_000)),
                  windowDurationMins: 300,
                },
              ],
            },
          }),
          makeAgySnapshot(AG2_ID, {
            usageLimits: {
              checkedAt: CHECKED_AT,
              windows: [
                {
                  id: "gemini-5h",
                  kind: "session",
                  label: "Gemini · 5-hour",
                  usedPercent: 20,
                  resetsAt: DateTime.formatIso(DateTime.makeUnsafe(START_MS + 2.2 * 60 * 60_000)),
                  windowDurationMins: 300,
                },
              ],
            },
          }),
        ];
        const registryLayer = Layer.effect(
          ProviderRegistry.ProviderRegistry,
          Effect.map(ProviderRegistry.ProviderRegistry, (empty) =>
            ProviderRegistry.ProviderRegistry.of({
              ...empty,
              getProviders: Effect.sync(() => currentProviders),
              refresh: () => Effect.sync(() => currentProviders),
            }),
          ),
        ).pipe(Layer.provide(ProviderRegistry.layerEmpty));
        const poolSettings: Partial<ServerSettings> = {
          antigravityAccountPoolingEnabled: true,
          providerInstances: {
            [AG1_ID]: { driver: AGY_DRIVER, enabled: true, config: {} },
            [AG2_ID]: { driver: AGY_DRIVER, enabled: true, config: {} },
          },
        };
        const settingsLayer = ServerSettingsService.layerTest(poolSettings);
        const poolRouterLayer = AntigravityPoolRouter.layer.pipe(
          Layer.provide(Layer.merge(settingsLayer, registryLayer)),
        );
        const layerTest = ProviderReplayHarness.layerWithRegistry(
          { name: "agy-pool-reset-urgency" },
          ProviderAdapterRegistry.layerFromAdapters([ag1Adapter, ag2Adapter]),
          { runEffectWorker: false, settings: poolSettings },
        ).pipe(Layer.provideMerge(Layer.mergeAll(registryLayer, poolRouterLayer, settingsLayer)));

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const threadId = ThreadId.make("thread:reset-urgency-handoff");
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            eventSink
              .latestSequence()
              .pipe(
                Effect.flatMap((afterSequence) =>
                  orchestrator
                    .streamDomainEventsFrom(afterSequence)
                    .pipe(
                      Stream.filter(predicate),
                      Stream.take(1),
                      Stream.runDrain,
                      Effect.forkScoped,
                    ),
                ),
              );

          const completeCurrentTurn = Effect.gen(function* () {
            const proj = yield* orchestrator.getThreadProjection(threadId);
            const activeTurn = proj.providerTurns.at(-1)!;
            const scripted = turns
              .filter((candidate) => candidate.turn.threadId === threadId)
              .at(-1)!;
            const completed = yield* watch(
              (event) =>
                event.type === "run.updated" &&
                event.threadId === threadId &&
                event.payload.status === "completed",
            );
            const now = yield* DateTime.now;
            yield* Effect.forEach(
              [
                {
                  type: "provider_turn.updated",
                  driver: AGY_DRIVER,
                  providerTurn: { ...activeTurn, status: "completed", completedAt: now },
                },
                {
                  type: "turn.terminal",
                  driver: AGY_DRIVER,
                  providerThreadId: activeTurn.providerThreadId,
                  providerTurnId: activeTurn.id,
                  runOrdinal: scripted.turn.runOrdinal,
                  status: "completed",
                  failure: null,
                  threadDisposition: "reusable",
                },
              ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
              (event) => Queue.offer(scripted.events, event),
              { discard: true },
            );
            yield* Fiber.join(completed);
            yield* worker.drain();
          });

          const firstRunning = yield* watch(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.threadId === threadId &&
              event.payload.status === "running",
          );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd-create-reset-urgency"),
            threadId,
            projectId,
            title: "Reset urgency thread",
            modelSelection: { instanceId: AG1_ID, model: NEON },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd-turn-1"),
            messageId: MessageId.make("msg-turn-1"),
            threadId,
            modelSelection: { instanceId: AG1_ID, model: NEON },
            text: "Start on agy1",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(firstRunning);
          assert.strictEqual(
            (yield* orchestrator.getThreadProjection(threadId)).thread.providerInstanceId,
            AG1_ID,
          );
          yield* completeCurrentTurn;

          // Still inside the 30-min equivalence band -> stays pinned on agy1 with no handoff.
          const secondRunning = yield* watch(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.threadId === threadId &&
              event.payload.status === "running",
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd-turn-2"),
            messageId: MessageId.make("msg-turn-2"),
            threadId,
            text: "Stay on agy1",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(secondRunning);
          const afterEquivalent = yield* orchestrator.getThreadProjection(threadId);
          assert.strictEqual(afterEquivalent.thread.providerInstanceId, AG1_ID);
          assert.strictEqual(afterEquivalent.contextHandoffs.length, 0);
          yield* completeCurrentTurn;

          // Now agy2 resets in 1h (33% left) while agy1 resets in 120h (77% left).
          currentProviders = [
            makeAgySnapshot(AG1_ID, {
              usageLimits: {
                checkedAt: CHECKED_AT,
                windows: [
                  {
                    id: "gemini-5h",
                    kind: "session",
                    label: "Gemini · 5-hour",
                    usedPercent: 23,
                    resetsAt: DateTime.formatIso(DateTime.makeUnsafe(START_MS + 120 * 60 * 60_000)),
                    windowDurationMins: 300,
                  },
                ],
              },
            }),
            makeAgySnapshot(AG2_ID, {
              usageLimits: {
                checkedAt: CHECKED_AT,
                windows: [
                  {
                    id: "gemini-5h",
                    kind: "session",
                    label: "Gemini · 5-hour",
                    usedPercent: 67,
                    resetsAt: DateTime.formatIso(DateTime.makeUnsafe(START_MS + 60 * 60_000)),
                    windowDurationMins: 300,
                  },
                ],
              },
            }),
          ];

          // Changing model selection on an idle started thread keeps the active account sticky
          // (no premature teardown before a message is sent).
          yield* orchestrator.dispatch({
            type: "thread.model-selection.set",
            commandId: CommandId.make("cmd-model-set-stays-sticky"),
            threadId,
            modelSelection: { instanceId: AG1_ID, model: NEON },
          });
          assert.strictEqual(
            (yield* orchestrator.getThreadProjection(threadId)).thread.providerInstanceId,
            AG1_ID,
          );

          // Answering a non-scheduled async user_input question stays on the asking account.
          const beforeQuestion = yield* orchestrator.getThreadProjection(threadId);
          const lastRun = beforeQuestion.runs.at(-1)!;
          const askingThreadId = beforeQuestion.thread.activeProviderThreadId!;
          const requestId = RuntimeRequestId.make("request:async-question-reset-urgency");
          const questionNow = yield* DateTime.now;
          yield* eventSink.write({
            commandId: CommandId.make("cmd-record-async-question"),
            events: [
              {
                id: EventId.make("event:async-question-req"),
                type: "runtime-request.updated",
                threadId,
                runId: lastRun.id,
                occurredAt: questionNow,
                payload: {
                  id: requestId,
                  nodeId: lastRun.rootNodeId!,
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind: "user_input",
                  status: "pending",
                  responseCapability: { type: "message" },
                  createdAt: questionNow,
                  resolvedAt: null,
                },
              },
              {
                id: EventId.make("event:async-question-item"),
                type: "turn-item.updated",
                threadId,
                runId: lastRun.id,
                occurredAt: questionNow,
                payload: {
                  id: TurnItemId.make("item:async-question-req"),
                  threadId,
                  runId: lastRun.id,
                  nodeId: lastRun.rootNodeId!,
                  providerThreadId: askingThreadId,
                  providerTurnId: null,
                  parentItemId: null,
                  nativeItemRef: null,
                  ordinal: 999,
                  type: "user_input_request",
                  status: "pending",
                  title: null,
                  startedAt: questionNow,
                  completedAt: null,
                  updatedAt: questionNow,
                  requestId,
                  questions: [{ id: "q1", header: "Proceed", question: "Continue?", options: [] }],
                },
              },
            ],
          });
          const answerRunning = yield* watch(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.threadId === threadId &&
              event.payload.status === "running",
          );
          yield* orchestrator.dispatch({
            type: "runtime-request.respond",
            commandId: CommandId.make("cmd-answer-async-question"),
            threadId,
            requestId,
            answers: { q1: "Yes" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(answerRunning);
          const afterAnswer = yield* orchestrator.getThreadProjection(threadId);
          assert.strictEqual(afterAnswer.thread.providerInstanceId, AG1_ID);
          assert.strictEqual(afterAnswer.runs.at(-1)?.providerInstanceId, AG1_ID);
          assert.strictEqual(afterAnswer.contextHandoffs.length, 0);
          yield* completeCurrentTurn;

          // Manual /compact stays on the active account without triggering a reset-urgency handoff.
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd-manual-compact"),
            messageId: MessageId.make("msg-manual-compact"),
            threadId,
            text: "/compact",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          const afterCompact = yield* orchestrator.getThreadProjection(threadId);
          assert.strictEqual(afterCompact.thread.providerInstanceId, AG1_ID);
          assert.strictEqual(afterCompact.runs.at(-1)?.providerInstanceId, AG1_ID);
          assert.strictEqual(afterCompact.contextHandoffs.length, 0);
          if (afterCompact.providerTurns.some((turn) => turn.status === "running")) {
            yield* completeCurrentTurn;
          }

          const thirdRunning = yield* watch(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.threadId === threadId &&
              event.payload.status === "running",
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd-turn-3"),
            messageId: MessageId.make("msg-turn-3"),
            threadId,
            text: "Follow up after agy2 has earlier reset",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(thirdRunning);

          const afterUrgencySwitch = yield* orchestrator.getThreadProjection(threadId);
          assert.strictEqual(afterUrgencySwitch.thread.providerInstanceId, AG2_ID);
          assert.strictEqual(afterUrgencySwitch.runs.at(-1)?.providerInstanceId, AG2_ID);
          assert.isAbove(afterUrgencySwitch.contextHandoffs.length, 0);
        }).pipe(Effect.provide(layerTest));
      }),
  );
});
