import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as AntigravityPoolRouter from "../provider/AntigravityPoolRouter.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { AntigravityProviderCapabilities } from "../provider/acp/AntigravityConfig.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

describe("OrchestratorMcpService Antigravity pooling", () => {
  it.effect(
    "collapses pooled Antigravity in capabilities and routes delegate_task to the soonest-resetting account",
    () =>
      Effect.gen(function* () {
        const startMs = Date.parse("2026-07-01T09:00:00.000Z");
        yield* TestClock.setTime(startMs);
        const driver = ProviderDriverKind.make("antigravity");
        const ag1Id = ProviderInstanceId.make("antigravity");
        const ag2Id = ProviderInstanceId.make("antigravity_2");
        const model = "gemini-4-neon";
        const cwd = yield* checkpointWorkspace("agy-pool-mcp");
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const ag1Adapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId: ag1Id,
          driver,
          model,
          cwd,
          capabilities: AntigravityProviderCapabilities,
          turns,
        });
        const ag2Adapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId: ag2Id,
          driver,
          model,
          cwd,
          capabilities: AntigravityProviderCapabilities,
          turns,
        });
        const checkedAt = DateTime.formatIso(DateTime.makeUnsafe(startMs));
        const providerSnapshots = [
          {
            instanceId: ag1Id,
            driver,
            displayName: "Agy 1",
            enabled: true,
            installed: true,
            version: "1.5.30",
            status: "ready" as const,
            auth: { status: "authenticated" as const },
            checkedAt,
            models: [
              {
                slug: model,
                name: "Gemini 4 Neon",
                isCustom: false,
                isDefault: true,
                capabilities: null,
              },
            ],
            slashCommands: [],
            skills: [],
            usageLimits: {
              checkedAt,
              windows: [
                {
                  id: "gemini-5h",
                  kind: "session" as const,
                  label: "Gemini · 5-hour",
                  usedPercent: 20,
                  resetsAt: DateTime.formatIso(DateTime.makeUnsafe(startMs + 4 * 60 * 60_000)),
                  windowDurationMins: 300,
                },
              ],
            },
          },
          {
            instanceId: ag2Id,
            driver,
            displayName: "Agy 2",
            enabled: true,
            installed: true,
            version: "1.5.30",
            status: "ready" as const,
            auth: { status: "authenticated" as const },
            checkedAt,
            models: [
              {
                slug: model,
                name: "Gemini 4 Neon",
                isCustom: false,
                isDefault: true,
                capabilities: null,
              },
              {
                slug: "gemini-4-carbon",
                name: "Gemini 4 Carbon",
                isCustom: false,
                capabilities: null,
              },
            ],
            slashCommands: [],
            skills: [],
            usageLimits: {
              checkedAt,
              windows: [
                {
                  id: "gemini-5h",
                  kind: "session" as const,
                  label: "Gemini · 5-hour",
                  usedPercent: 30,
                  resetsAt: DateTime.formatIso(DateTime.makeUnsafe(startMs + 1 * 60 * 60_000)),
                  windowDurationMins: 300,
                },
              ],
            },
          },
        ];
        const poolSettings = {
          antigravityAccountPoolingEnabled: true,
          providerInstances: {
            [ag1Id]: { driver, enabled: true, config: {} },
            [ag2Id]: { driver, enabled: true, config: {} },
          },
        };
        const registryLayer = Layer.effect(
          ProviderRegistry.ProviderRegistry,
          Effect.map(ProviderRegistry.ProviderRegistry, (empty) =>
            ProviderRegistry.ProviderRegistry.of({
              ...empty,
              getProviders: Effect.succeed(providerSnapshots),
              refresh: () => Effect.succeed(providerSnapshots),
              refreshInstance: () => Effect.succeed(providerSnapshots),
              refreshWorkspaceSnapshot: () => Effect.succeed(providerSnapshots),
            }),
          ),
        ).pipe(Layer.provide(ProviderRegistry.layerEmpty));
        const settingsLayer = ServerSettings.layerTest(poolSettings);
        const poolRouterLayer = AntigravityPoolRouter.layer.pipe(
          Layer.provide(Layer.merge(settingsLayer, registryLayer)),
        );
        const base = McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-agy-pool-mcp-",
          name: "agy-pool-mcp",
          adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([ag1Adapter, ag2Adapter]),
          providerRegistry: registryLayer,
          settings: poolSettings,
          environmentDescriptor: descriptorOf(
            EnvironmentId.make("environment:agy-pool-mcp"),
            "Agy Pool MCP",
          ),
        }).pipe(Layer.provideMerge(poolRouterLayer));
        const layerTest = OrchestratorMcpService.layer.pipe(Layer.provideMerge(base));

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const parentThreadId = ThreadId.make("thread:agy-pool-mcp-parent");
          const projectId = ProjectId.make("project:agy-pool-mcp");
          const watchRunning = () =>
            eventSink.latestSequence().pipe(
              Effect.flatMap((afterSequence) =>
                orchestrator.streamDomainEventsFrom(afterSequence).pipe(
                  Stream.filter(
                    (event) =>
                      event.type === "provider-turn.updated" && event.payload.status === "running",
                  ),
                  Stream.take(1),
                  Stream.runDrain,
                  Effect.forkScoped,
                ),
              ),
            );

          const parentRunning = yield* watchRunning();
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-mcp-parent"),
            threadId: parentThreadId,
            projectId,
            title: "Parent",
            modelSelection: { instanceId: ag1Id, model },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            initialMessage: {
              messageId: MessageId.make("msg-parent"),
              text: "Start parent",
              attachments: [],
            },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(parentRunning);
          const parentProjection = yield* orchestrator.getThreadProjection(parentThreadId);
          const scope: McpInvocationScope = {
            environmentId: EnvironmentId.make("environment:agy-pool-mcp"),
            requestNamespace: "provider-session:agy-pool-mcp",
            thread: {
              threadId: parentThreadId,
              providerSessionId: "provider-session:agy-pool-mcp",
              providerInstanceId: parentProjection.thread.providerInstanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          };

          const caps = yield* service.capabilities(scope, {});
          const agyCaps = caps.providers.filter((p) => p.driverKind === "antigravity");
          assert.lengthOf(agyCaps, 1);
          assert.strictEqual(agyCaps[0]?.providerInstanceId, ag1Id);
          assert.strictEqual(agyCaps[0]?.displayName, "Antigravity");
          assert.deepEqual(
            agyCaps[0]?.models.map((m) => m.id),
            ["gemini-4-neon", "gemini-4-carbon"],
          );

          const childRunning = yield* watchRunning();
          const delegated = yield* service.delegateTask(scope, {
            task: "Review the diff",
            role: "review",
            target: { providerInstanceId: ag1Id, model },
            mode: "async",
            clientRequestId: "delegate-pooled-agy",
          });
          yield* worker.drain();
          yield* Fiber.join(childRunning);

          assert.isDefined(delegated.childThreadId);
          const childProjection = yield* orchestrator.getThreadProjection(delegated.childThreadId!);
          assert.strictEqual(childProjection.thread.providerInstanceId, ag2Id);
        }).pipe(Effect.provide(layerTest));
      }),
  );

  it.effect(
    "routes partial-model delegate_task, inherits parent model/options across pooled accounts, and avoids double-routing create_threads",
    () =>
      Effect.gen(function* () {
        const startMs = Date.parse("2026-07-01T09:00:00.000Z");
        yield* TestClock.setTime(startMs);
        const driver = ProviderDriverKind.make("antigravity");
        const ag1Id = ProviderInstanceId.make("antigravity");
        const ag2Id = ProviderInstanceId.make("antigravity_2");
        const neon = "gemini-4-neon";
        const carbon = "gemini-4-carbon";
        const cwd = yield* checkpointWorkspace("agy-pool-mcp-inherit");
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const ag1Adapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId: ag1Id,
          driver,
          model: neon,
          cwd,
          capabilities: AntigravityProviderCapabilities,
          turns,
        });
        const ag2Adapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId: ag2Id,
          driver,
          model: carbon,
          cwd,
          capabilities: AntigravityProviderCapabilities,
          turns,
        });
        const checkedAt = DateTime.formatIso(DateTime.makeUnsafe(startMs));
        const thoughtOption = {
          id: "thought_level",
          label: "Thinking",
          type: "select" as const,
          role: "reasoning" as const,
          defaultValue: "medium",
          options: [
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
          ],
        };
        const providerSnapshots = [
          {
            instanceId: ag1Id,
            driver,
            displayName: "Agy 1",
            enabled: true,
            installed: true,
            version: "1.5.30",
            status: "ready" as const,
            auth: { status: "authenticated" as const },
            checkedAt,
            models: [
              {
                slug: neon,
                name: "Gemini 4 Neon",
                isCustom: false,
                isDefault: true,
                capabilities: { optionDescriptors: [thoughtOption] },
              },
            ],
            slashCommands: [],
            skills: [],
            usageLimits: {
              checkedAt,
              windows: [
                {
                  id: "gemini-5h",
                  kind: "session" as const,
                  label: "Gemini · 5-hour",
                  usedPercent: 20,
                  resetsAt: DateTime.formatIso(DateTime.makeUnsafe(startMs + 1 * 60 * 60_000)),
                  windowDurationMins: 300,
                },
              ],
            },
          },
          {
            instanceId: ag2Id,
            driver,
            displayName: "Agy 2",
            enabled: true,
            installed: true,
            version: "1.5.30",
            status: "ready" as const,
            auth: { status: "authenticated" as const },
            checkedAt,
            models: [
              {
                slug: neon,
                name: "Gemini 4 Neon",
                isCustom: false,
                isDefault: true,
                capabilities: { optionDescriptors: [thoughtOption] },
              },
              {
                slug: carbon,
                name: "Gemini 4 Carbon",
                isCustom: false,
                capabilities: { optionDescriptors: [thoughtOption] },
              },
            ],
            slashCommands: [],
            skills: [],
            usageLimits: {
              checkedAt,
              windows: [
                {
                  id: "gemini-5h",
                  kind: "session" as const,
                  label: "Gemini · 5-hour",
                  usedPercent: 20,
                  resetsAt: DateTime.formatIso(DateTime.makeUnsafe(startMs + 1 * 60 * 60_000)),
                  windowDurationMins: 300,
                },
                {
                  id: "gemini-carbon-5h",
                  kind: "session" as const,
                  label: "Carbon · 5-hour",
                  usedPercent: 10,
                  resetsAt: DateTime.formatIso(DateTime.makeUnsafe(startMs + 2 * 60 * 60_000)),
                  windowDurationMins: 300,
                },
              ],
            },
          },
        ];
        const poolSettings = {
          antigravityAccountPoolingEnabled: true,
          providerInstances: {
            [ag1Id]: { driver, enabled: true, config: {} },
            [ag2Id]: { driver, enabled: true, config: {} },
          },
        };
        const registryLayer = Layer.effect(
          ProviderRegistry.ProviderRegistry,
          Effect.map(ProviderRegistry.ProviderRegistry, (empty) =>
            ProviderRegistry.ProviderRegistry.of({
              ...empty,
              getProviders: Effect.succeed(providerSnapshots),
              refresh: () => Effect.succeed(providerSnapshots),
              refreshInstance: () => Effect.succeed(providerSnapshots),
              refreshWorkspaceSnapshot: () => Effect.succeed(providerSnapshots),
            }),
          ),
        ).pipe(Layer.provide(ProviderRegistry.layerEmpty));
        const settingsLayer = ServerSettings.layerTest(poolSettings);
        const poolRouterLayer = AntigravityPoolRouter.layer.pipe(
          Layer.provide(Layer.merge(settingsLayer, registryLayer)),
        );
        const base = McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-agy-pool-mcp-inherit-",
          name: "agy-pool-mcp-inherit",
          adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([ag1Adapter, ag2Adapter]),
          providerRegistry: registryLayer,
          settings: poolSettings,
          environmentDescriptor: descriptorOf(
            EnvironmentId.make("environment:agy-pool-mcp-inherit"),
            "Agy Pool Inherit",
          ),
        }).pipe(Layer.provideMerge(poolRouterLayer));
        const layerTest = OrchestratorMcpService.layer.pipe(Layer.provideMerge(base));

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const router = yield* AntigravityPoolRouter.AntigravityPoolRouter;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const parentThreadId = ThreadId.make("thread:agy-pool-inherit-parent");
          const projectId = ProjectId.make("project:agy-pool-inherit");
          const watchRunning = () =>
            eventSink.latestSequence().pipe(
              Effect.flatMap((afterSequence) =>
                orchestrator.streamDomainEventsFrom(afterSequence).pipe(
                  Stream.filter(
                    (event) =>
                      event.type === "provider-turn.updated" && event.payload.status === "running",
                  ),
                  Stream.take(1),
                  Stream.runDrain,
                  Effect.forkScoped,
                ),
              ),
            );

          const parentRunning = yield* watchRunning();
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-inherit-parent"),
            threadId: parentThreadId,
            projectId,
            title: "Parent",
            modelSelection: {
              instanceId: ag1Id,
              model: neon,
              options: [{ id: "thought_level", value: "high" }],
            },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            initialMessage: {
              messageId: MessageId.make("msg-inherit-parent"),
              text: "Start parent",
              attachments: [],
            },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(parentRunning);
          const parentProjection = yield* orchestrator.getThreadProjection(parentThreadId);
          assert.strictEqual(parentProjection.thread.providerInstanceId, ag1Id);

          const scope: McpInvocationScope = {
            environmentId: EnvironmentId.make("environment:agy-pool-mcp-inherit"),
            requestNamespace: "provider-session:agy-pool-inherit",
            thread: {
              threadId: parentThreadId,
              providerSessionId: "provider-session:agy-pool-inherit",
              providerInstanceId: parentProjection.thread.providerInstanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          };

          const partialChildRunning = yield* watchRunning();
          const partialDelegated = yield* service.delegateTask(scope, {
            task: "Run on carbon-only account",
            role: "review",
            target: { providerInstanceId: ag1Id, model: carbon },
            mode: "async",
            clientRequestId: "delegate-partial-model",
          });
          yield* worker.drain();
          yield* Fiber.join(partialChildRunning);
          const partialChild = yield* orchestrator.getThreadProjection(
            partialDelegated.childThreadId!,
          );
          assert.strictEqual(partialChild.thread.providerInstanceId, ag2Id);
          assert.strictEqual(partialChild.thread.modelSelection.model, carbon);

          const inheritedChildRunning = yield* watchRunning();
          const inheritedDelegated = yield* service.delegateTask(scope, {
            task: "Inherit parent neon + high thought level across pool",
            role: "review",
            mode: "async",
            clientRequestId: "delegate-inherit-pooled",
          });
          yield* worker.drain();
          yield* Fiber.join(inheritedChildRunning);
          const inheritedChild = yield* orchestrator.getThreadProjection(
            inheritedDelegated.childThreadId!,
          );
          assert.strictEqual(inheritedChild.thread.modelSelection.model, neon);
          assert.deepEqual(inheritedChild.thread.modelSelection.options, [
            { id: "thought_level", value: "high" },
          ]);

          const rankedBeforeBatch = yield* router.rankAccounts({ model: neon });
          const topBeforeBatch = rankedBeforeBatch[0]!.provider.instanceId;
          const loadBefore = Object.fromEntries(
            rankedBeforeBatch.map((entry) => [entry.provider.instanceId, entry.activeLoad]),
          );
          const created = yield* service.createThreads(scope, {
            clientRequestId: "batch-no-double-route",
            threads: [
              {
                title: "Batch pooled thread",
                target: { providerInstanceId: ag1Id, model: neon },
                prompt: "Hello batch",
              },
            ],
          });
          const batchThread = yield* orchestrator.getThreadProjection(created.threads[0]!.threadId);
          assert.strictEqual(batchThread.thread.providerInstanceId, topBeforeBatch);
          const rankedAfterBatch = yield* router.rankAccounts({ model: neon });
          const totalLoadDelta = rankedAfterBatch.reduce(
            (sum, entry) => sum + (entry.activeLoad - (loadBefore[entry.provider.instanceId] ?? 0)),
            0,
          );
          assert.strictEqual(totalLoadDelta, 1);
        }).pipe(Effect.provide(layerTest));
      }),
  );
});
