import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER,
} from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfigMap,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type { ManagedServerProvider } from "@t3tools/provider-core/server/snapshot";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";

import * as Calls from "../../testkit/story/Calls.ts";
import * as StubAdapter from "../../testkit/story/StubAdapter.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TextGeneration from "./TextGeneration.ts";
import * as TextGenerators from "./TextGenerators.ts";

const makeStaticSnapshot = (snapshot: ServerProvider): ManagedServerProvider => ({
  resolveMaintenance: () =>
    Effect.succeed({ provider: snapshot.driver, packageName: null, update: null }),
  getSnapshot: Effect.succeed(snapshot),
  refresh: Effect.succeed(snapshot),
  streamChanges: Stream.empty,
  applyUsageLimits: () => Effect.void,
});

const makeTestOrchestrationAdapter = (instanceId: ProviderInstanceId, driver: ProviderDriverKind) =>
  StubAdapter.make({
    key: instanceId,
    config: { driver },
    calls: Calls.make(Quiescence.makeController().tracker),
    turns: new Map(),
  });

const makeRecordingTextGeneration = (
  calls: ModelSelection[],
  replyJson: string,
  options: { readonly investigatesCheckout?: boolean } = {},
) => {
  const runner: TextGenerationOperations.Runner = (request) =>
    Effect.sync(() => {
      calls.push(request.modelSelection);
    }).pipe(Effect.andThen(TextGenerationOperations.decodeJsonReply(request, "Test", replyJson)));
  return TextGenerationOperations.fromRunner(
    "Test",
    options.investigatesCheckout === false
      ? TextGenerationOperations.withoutInvestigation("Test", runner)
      : runner,
  );
};

const layerProviderInstanceRegistry = (instances: ReadonlyArray<ProviderInstance>) =>
  Layer.effect(
    ProviderInstanceRegistry.ProviderInstanceRegistry,
    Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (empty) =>
      ProviderInstanceRegistry.ProviderInstanceRegistry.of({
        ...empty,
        listInstances: Effect.succeed(instances),
        getInstance: (id) =>
          Effect.succeed(instances.find((instance) => instance.instanceId === id)),
      }),
    ),
  ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty));

const layerEmptySourceControlRegistry = Layer.effect(
  SourceControlProviderRegistry.SourceControlProviderRegistry,
  SourceControlProviderRegistry.makeWithProviders([]),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer)),
      TestSourceControlHost.layer(),
      ServerConfig.layerTest(process.cwd(), { prefix: "t3code-text-generation-test-" }),
    ),
  ),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const PREFLIGHT_PRIMARY_STATES = [
  "ready",
  "pending",
  "exhausted",
  "not installed",
  "disabled",
  "disabled, thread default model cannot generate text",
  "disabled, fallback disabled for project",
] as const;

it.effect.each(PREFLIGHT_PRIMARY_STATES)("text generation preflight: %s", (primaryState) =>
  Effect.gen(function* () {
    const primary = ProviderInstanceId.make("codex");
    const fallback = ProviderInstanceId.make("claude_work");
    const projectId = ProjectId.make("project-a");
    const selection = {
      instanceId: primary,
      model: "chat-model",
      options: [{ id: "effort", value: "high" }],
    };
    const threadDefault = {
      instanceId: fallback,
      model: "z-ai/glm-5.3-flash",
      options: [{ id: "thinking", value: false }],
    };
    const calls: ModelSelection[] = [];
    const instances: ProviderInstance[] = [primary, fallback].map((instanceId) => {
      const driver = ProviderDriverKind.make(instanceId === primary ? "codex" : "claudeAgent");
      const snapshot: ServerProvider = {
        instanceId,
        driver,
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        version: null,
        checkedAt: "1970-01-01T00:00:00Z",
        models: [],
        slashCommands: [],
        skills: [],
        ...(primaryState === "pending" && instanceId === primary
          ? { installed: false, status: "warning", auth: { status: "unknown" } }
          : {}),
        ...(primaryState === "not installed" && instanceId === primary
          ? { installed: false, status: "error", auth: { status: "unknown" } }
          : {}),
        ...(primaryState === "disabled, thread default model cannot generate text" &&
        instanceId === fallback
          ? {
              models: [
                {
                  slug: threadDefault.model,
                  name: threadDefault.model,
                  isCustom: true,
                  supportsTextGeneration: false,
                  capabilities: null,
                },
              ],
            }
          : {}),
        ...(primaryState.startsWith("disabled") && instanceId === primary
          ? { enabled: false, status: "disabled" }
          : {}),
        ...(primaryState === "exhausted" && instanceId === primary
          ? {
              usageLimits: {
                checkedAt: "1970-01-01T00:00:00Z",
                windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 100 }],
              },
            }
          : {}),
      };
      return {
        instanceId,
        driverKind: driver,
        continuationIdentity: { driverKind: driver, continuationKey: instanceId },
        displayName: undefined,
        enabled: true,
        snapshot: makeStaticSnapshot(snapshot),
        orchestrationAdapter: makeTestOrchestrationAdapter(instanceId, driver),
        textGeneration: makeRecordingTextGeneration(
          calls,
          JSON.stringify({ title: "Generated title" }),
        ),
      };
    });
    const settingsLayer = ServerSettings.layerTest({
      providerInstances: {
        [fallback]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          config: { customModels: [threadDefault.model] },
        },
      },
      defaultModelSelection: threadDefault,
      ...(primaryState === "disabled, fallback disabled for project"
        ? {
            projectSettingsOverrides: {
              [projectId]: { providerInstances: { [fallback]: { enabled: false } } },
            },
          }
        : {}),
    });
    const service = yield* TextGeneration.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          layerProviderInstanceRegistry(instances),
          TextGenerators.layer.pipe(
            Layer.provide(
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make(() => Effect.die("unexpected http request")),
              ),
            ),
            Layer.provide(NodeServices.layer),
            Layer.provide(NodeCrypto.layer),
          ),
          layerEmptySourceControlRegistry,
          ProviderInstallationGate.layer,
        ).pipe(Layer.provideMerge(settingsLayer)),
      ),
    );
    const generated = yield* service
      .generateThreadTitle({
        cwd: "/tmp",
        message: "hello",
        linkedContext: "",
        modelSelection:
          primaryState === "disabled, thread default model cannot generate text"
            ? threadDefault
            : selection,
        projectId,
      })
      .pipe(Effect.exit);
    if (primaryState === "disabled, fallback disabled for project") {
      expect(Exit.isFailure(generated)).toBe(true);
      expect(calls).toEqual([]);
      return;
    }
    expect(generated).toEqual(Exit.succeed({ title: "Generated title" }));
    expect(calls).toEqual([
      primaryState === "ready" || primaryState === "pending"
        ? selection
        : primaryState === "disabled, thread default model cannot generate text"
          ? {
              instanceId: fallback,
              model:
                DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[ProviderDriverKind.make("claudeAgent")],
            }
          : threadDefault,
    ]);
  }),
);

it.effect.each(["openrouter", "opencode"] as const)(
  "a review guide aimed at %s falls back to an agent that can read the checkout",
  (writer) =>
    Effect.gen(function* () {
      const claude = ProviderInstanceId.make("claudeAgent");
      const driver = ProviderDriverKind.make("claudeAgent");
      const calls: ModelSelection[] = [];
      const claudeSnapshot: ServerProvider = {
        instanceId: claude,
        driver,
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        version: null,
        checkedAt: "1970-01-01T00:00:00Z",
        models: [],
        slashCommands: [],
        skills: [],
      };
      const instance = {
        instanceId: claude,
        driverKind: driver,
        continuationIdentity: { driverKind: driver, continuationKey: claude },
        displayName: undefined,
        enabled: true,
        snapshot: makeStaticSnapshot(claudeSnapshot),
        orchestrationAdapter: makeTestOrchestrationAdapter(claude, driver),
        investigatesCheckout: true,
        textGeneration: makeRecordingTextGeneration(calls, JSON.stringify({ stops: [] })),
      } satisfies ProviderInstance;
      const writerId = ProviderInstanceId.make(writer);
      const openCodeDriver = ProviderDriverKind.make("opencode");
      const openCode = {
        ...instance,
        instanceId: writerId,
        driverKind: openCodeDriver,
        continuationIdentity: { driverKind: openCodeDriver, continuationKey: writerId },
        snapshot: makeStaticSnapshot({
          ...claudeSnapshot,
          instanceId: writerId,
          driver: openCodeDriver,
          supportsTextGeneration: true,
        }),
        orchestrationAdapter: makeTestOrchestrationAdapter(writerId, openCodeDriver),
        investigatesCheckout: false,
        textGeneration: makeRecordingTextGeneration(calls, JSON.stringify({ stops: [] }), {
          investigatesCheckout: false,
        }),
      } satisfies ProviderInstance;
      const serviceWith = (instances: ReadonlyArray<ProviderInstance>) =>
        TextGeneration.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              layerProviderInstanceRegistry(instances),
              TextGenerators.layer.pipe(
                Layer.provide(
                  Layer.succeed(
                    HttpClient.HttpClient,
                    HttpClient.make(() => Effect.die("a text generator cannot investigate")),
                  ),
                ),
                Layer.provide(NodeServices.layer),
                Layer.provide(NodeCrypto.layer),
              ),
              layerEmptySourceControlRegistry,
              ProviderInstallationGate.layer,
            ).pipe(
              Layer.provideMerge(
                ServerSettings.layerTest({
                  textGenerators: {
                    [ProviderInstanceId.make("openrouter")]: {
                      kind: "openaiCompatible",
                      baseUrl: "https://openrouter.test/v1",
                      apiKey: "test-key",
                      enabled: true,
                    },
                  },
                }),
              ),
            ),
          ),
        );
      const input = {
        cwd: "/tmp",
        projectCwd: "/tmp",
        number: 1,
        title: "Change",
        description: "",
        baseBranch: "main",
        baseCommit: "abc",
        settledReview: "",
        modelSelection: { instanceId: writerId, model: "some/model" },
      };
      const writers = writer === "opencode" ? [openCode] : [];
      yield* (yield* serviceWith([...writers, instance])).generateReviewGuide(input);
      expect(calls.map((selection) => selection.instanceId)).toEqual([claude]);

      // With no agent ready, it says what is missing instead of calling the selected writer.
      const failure = yield* Effect.flip((yield* serviceWith(writers)).generateReviewGuide(input));
      expect(failure.detail).toMatch(
        /^Review guides need a coding agent that can read the checkout/,
      );
    }),
);

const ChallengeSchema = Schema.Struct({
  acceptable: Schema.Boolean,
  summary: Schema.String,
  diagnosis: Schema.String,
  bypass_detected: Schema.Boolean,
  playbook_friction: Schema.Boolean,
  rejected_rises: Schema.Array(Schema.Unknown),
  rises_accepted: Schema.Boolean,
  defects: Schema.Array(Schema.Unknown),
  analysis: Schema.String,
  recommendation: Schema.String,
});

const CHALLENGE_REPLY = {
  acceptable: true,
  summary: "Checked cleanly",
  diagnosis: "ok",
  bypass_detected: false,
  playbook_friction: false,
  rejected_rises: [],
  rises_accepted: false,
  defects: [],
  analysis: "",
  recommendation: "Accept.",
};

function makeChallengeInstance(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: "cursor" | "antigravity";
  readonly model: string;
  readonly enabled?: boolean;
  readonly status?: ServerProvider["status"];
  readonly textGeneration: ProviderInstance["textGeneration"];
}): ProviderInstance {
  const driver = ProviderDriverKind.make(input.driver);
  const snapshot: ServerProvider = {
    instanceId: input.instanceId,
    driver,
    enabled: input.enabled ?? true,
    installed: true,
    version: "1.0.0",
    status: input.status ?? "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-27T12:00:00.000Z",
    models: [
      {
        slug: input.model,
        name: input.model,
        isCustom: false,
        capabilities: null,
        supportsTextGeneration: true,
      },
    ],
    slashCommands: [],
    skills: [],
  };
  return {
    instanceId: snapshot.instanceId,
    driverKind: driver,
    continuationIdentity: { driverKind: driver, continuationKey: snapshot.instanceId },
    displayName: undefined,
    enabled: input.enabled ?? true,
    snapshot: makeStaticSnapshot(snapshot),
    orchestrationAdapter: makeTestOrchestrationAdapter(snapshot.instanceId, driver),
    textGeneration: input.textGeneration,
  };
}

function makeChallengeLayer(input: {
  readonly instances: ReadonlyArray<ProviderInstance>;
  readonly providerInstances: ProviderInstanceConfigMap;
  readonly defaultModelSelection?: ModelSelection;
}) {
  const settingsLayer = ServerSettings.layerTest({
    providerInstances: input.providerInstances,
    ...(input.defaultModelSelection ? { defaultModelSelection: input.defaultModelSelection } : {}),
  });
  const textGeneratorsLayer = TextGenerators.layer.pipe(
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("unused http")),
      ),
    ),
    Layer.provide(NodeServices.layer),
    Layer.provide(NodeCrypto.layer),
  );
  return Layer.effect(TextGeneration.TextGeneration, TextGeneration.make).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerProviderInstanceRegistry(input.instances),
        textGeneratorsLayer,
        layerEmptySourceControlRegistry,
        ProviderInstallationGate.layer,
      ).pipe(Layer.provideMerge(settingsLayer)),
    ),
  );
}

it.effect(
  "runs playbook challenge directly on Antigravity and falls back from Cursor to Antigravity",
  () =>
    Effect.gen(function* () {
      const CURSOR_ID = ProviderInstanceId.make("cursor");
      const ANTIGRAVITY_ID = ProviderInstanceId.make("antigravity");
      const calls: Array<{ readonly driver: string; readonly op: string; readonly model: string }> =
        [];

      const cursorTextGen = TextGenerationOperations.fromRunner(
        "CursorTextGeneration",
        TextGenerationOperations.withoutInvestigation("Cursor", (req) => {
          calls.push({ driver: "cursor", op: req.operation, model: req.modelSelection.model });
          return TextGenerationOperations.decodeJsonReply(
            req,
            "Cursor",
            '{"title":"Cursor title"}',
          );
        }),
      );

      const antigravityTextGen = TextGenerationOperations.fromRunner(
        "AntigravityTextGeneration",
        (req) => {
          calls.push({
            driver: "antigravity",
            op: req.operation,
            model: req.modelSelection.model,
          });
          return TextGenerationOperations.decodeJsonReply(
            req,
            "Antigravity",
            JSON.stringify(
              req.operation === "generatePlaybookChallenge"
                ? CHALLENGE_REPLY
                : { title: "Antigravity title" },
            ),
          );
        },
      );

      const layer = makeChallengeLayer({
        instances: [
          makeChallengeInstance({
            instanceId: CURSOR_ID,
            driver: "cursor",
            model: "composer-2.5",
            textGeneration: cursorTextGen,
          }),
          makeChallengeInstance({
            instanceId: ANTIGRAVITY_ID,
            driver: "antigravity",
            model: ANTIGRAVITY_DEFAULT_MODEL,
            textGeneration: antigravityTextGen,
          }),
        ],
        providerInstances: {
          [CURSOR_ID]: { driver: ProviderDriverKind.make("cursor"), enabled: true },
          [ANTIGRAVITY_ID]: { driver: ProviderDriverKind.make("antigravity"), enabled: true },
        },
      });

      const service = yield* TextGeneration.TextGeneration.pipe(Effect.provide(layer));
      const direct = yield* service.generatePlaybookChallenge({
        cwd: "/tmp/repo",
        prompt: "Check the diff",
        outputSchema: ChallengeSchema,
        modelSelection: { instanceId: ANTIGRAVITY_ID, model: ANTIGRAVITY_DEFAULT_MODEL },
      });
      expect(direct.acceptable).toBe(true);
      expect(direct.summary).toBe("Checked cleanly");

      const fallback = yield* service.generatePlaybookChallenge({
        cwd: "/tmp/repo",
        prompt: "Check the diff",
        outputSchema: ChallengeSchema,
        modelSelection: { instanceId: CURSOR_ID, model: "composer-2.5" },
      });
      expect(fallback.acceptable).toBe(true);
      expect(calls).toEqual([
        {
          driver: "antigravity",
          op: "generatePlaybookChallenge",
          model: ANTIGRAVITY_DEFAULT_MODEL,
        },
        {
          driver: "antigravity",
          op: "generatePlaybookChallenge",
          model: ANTIGRAVITY_DEFAULT_MODEL,
        },
      ]);
    }),
);

it.effect(
  "reports Antigravity alongside Codex and Claude when no investigation agent is available",
  () =>
    Effect.gen(function* () {
      const CURSOR_ID = ProviderInstanceId.make("cursor");
      const layer = makeChallengeLayer({
        instances: [
          makeChallengeInstance({
            instanceId: CURSOR_ID,
            driver: "cursor",
            model: "composer-2.5",
            textGeneration: TextGenerationOperations.fromRunner(
              "CursorTextGeneration",
              TextGenerationOperations.withoutInvestigation("Cursor", (req) =>
                TextGenerationOperations.decodeJsonReply(req, "Cursor", '{"title":"Cursor title"}'),
              ),
            ),
          }),
        ],
        providerInstances: {
          [CURSOR_ID]: { driver: ProviderDriverKind.make("cursor"), enabled: true },
        },
      });

      const service = yield* TextGeneration.TextGeneration.pipe(Effect.provide(layer));
      const err = yield* service
        .generatePlaybookChallenge({
          cwd: "/tmp/repo",
          prompt: "Check the diff",
          outputSchema: ChallengeSchema,
          modelSelection: { instanceId: CURSOR_ID, model: "composer-2.5" },
        })
        .pipe(Effect.flip);
      expect(err._tag).toBe("TextGenerationError");
      expect(err.detail).toContain("Codex, Claude, or Antigravity");
    }),
);

it.effect(
  "refuses silent provider fallback during playbook challenge when disableFallback is set",
  () =>
    Effect.gen(function* () {
      const ANTIGRAVITY_ID = ProviderInstanceId.make("antigravity");
      const ANTIGRAVITY_2_ID = ProviderInstanceId.make("antigravity_2");
      const calls: string[] = [];
      const layer = makeChallengeLayer({
        instances: [
          makeChallengeInstance({
            instanceId: ANTIGRAVITY_ID,
            driver: "antigravity",
            model: ANTIGRAVITY_DEFAULT_MODEL,
            enabled: false,
            textGeneration: TextGenerationOperations.fromRunner("AntigravityTextGen", (req) => {
              calls.push("antigravity");
              return TextGenerationOperations.decodeJsonReply(
                req,
                "Antigravity",
                JSON.stringify(CHALLENGE_REPLY),
              );
            }),
          }),
          makeChallengeInstance({
            instanceId: ANTIGRAVITY_2_ID,
            driver: "antigravity",
            model: ANTIGRAVITY_DEFAULT_MODEL,
            textGeneration: TextGenerationOperations.fromRunner("Antigravity2TextGen", (req) => {
              calls.push("antigravity_2");
              return TextGenerationOperations.decodeJsonReply(
                req,
                "Antigravity",
                JSON.stringify(CHALLENGE_REPLY),
              );
            }),
          }),
        ],
        providerInstances: {
          [ANTIGRAVITY_ID]: { driver: ProviderDriverKind.make("antigravity"), enabled: false },
          [ANTIGRAVITY_2_ID]: { driver: ProviderDriverKind.make("antigravity"), enabled: true },
        },
      });
      const service = yield* TextGeneration.TextGeneration.pipe(Effect.provide(layer));
      const err = yield* service
        .generatePlaybookChallenge({
          cwd: "/tmp/repo",
          prompt: "Check the diff",
          outputSchema: ChallengeSchema,
          modelSelection: { instanceId: ANTIGRAVITY_ID, model: ANTIGRAVITY_DEFAULT_MODEL },
          disableFallback: true,
        })
        .pipe(Effect.flip);
      expect(err._tag).toBe("TextGenerationError");
      expect(calls).toEqual([]);
    }),
);

it.effect("a provider update does not hold a branch name past its timeout", () =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("codex");
    const driver = ProviderDriverKind.make("codex");
    const calls: ModelSelection[] = [];
    const instance = {
      instanceId,
      driverKind: driver,
      continuationIdentity: { driverKind: driver, continuationKey: instanceId },
      displayName: undefined,
      enabled: true,
      snapshot: makeStaticSnapshot({
        instanceId,
        driver,
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        version: null,
        checkedAt: "1970-01-01T00:00:00Z",
        models: [],
        slashCommands: [],
        skills: [],
      }),
      orchestrationAdapter: makeTestOrchestrationAdapter(instanceId, driver),
      textGeneration: makeRecordingTextGeneration(calls, JSON.stringify({ branch: "named" })),
    } satisfies ProviderInstance;
    const gate = ProviderInstallationGate.make({
      isInstalling: () => Effect.succeed(false),
      hold: () => Effect.void,
    });
    const service = yield* TextGeneration.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          layerProviderInstanceRegistry([instance]),
          TextGenerators.layer.pipe(
            Layer.provide(
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make(() => Effect.die("unexpected http request")),
              ),
            ),
            Layer.provide(NodeServices.layer),
            Layer.provide(NodeCrypto.layer),
          ),
          layerEmptySourceControlRegistry,
          Layer.succeed(ProviderInstallationGate.ProviderInstallationGate, gate),
        ).pipe(Layer.provideMerge(ServerSettings.layerTest({}))),
      ),
    );
    const installing = yield* Deferred.make<void>();
    const update = yield* gate
      .update(
        [instanceId],
        Deferred.succeed(installing, undefined).pipe(Effect.andThen(Effect.never)),
      )
      .pipe(Effect.forkChild);
    yield* Deferred.await(installing);
    const generate = service.generateBranchName({
      cwd: "/tmp",
      message: "hello",
      modelSelection: { instanceId, model: "chat-model" },
      responseTimeout: "20 seconds",
    });

    const blocked = yield* generate.pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust("20 seconds");
    expect((yield* Fiber.join(blocked)).detail).toBe("Timed out after 20 seconds.");
    expect(calls).toEqual([]);

    yield* Fiber.interrupt(update);
    expect((yield* generate).branch).toContain("named");
  }),
);
