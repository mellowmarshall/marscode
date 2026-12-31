import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ModelManifest from "./ModelManifest.ts";

const REMOTE_MANIFEST: ModelManifest.ModelManifestData = {
  version: 1,
  updatedAt: "2099-01-01T00:00:00Z",
  currentModels: {
    codex: ["remote-model"],
    claudeAgent: ["remote-agent-model"],
  },
};

describe("ModelManifest service", () => {
  it.effect(
    "serves the bundled manifest without fetching remote URLs or reading disk cache",
    () => {
      let fetchCount = 0;
      const httpClient = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          fetchCount += 1;
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, Response.json(REMOTE_MANIFEST)),
          );
        }),
      );

      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        yield* fs.writeFileString(
          path.join(config.stateDir, "model-manifest.json"),
          JSON.stringify({ fetchedAtMs: 0, manifest: REMOTE_MANIFEST }),
        );

        const service = yield* ModelManifest.make;
        assert.deepStrictEqual(yield* service.current, ModelManifest.BUNDLED_MODEL_MANIFEST);
        assert.deepStrictEqual(yield* service.refresh, ModelManifest.BUNDLED_MODEL_MANIFEST);
        assert.deepStrictEqual(yield* service.forceRefresh, ModelManifest.BUNDLED_MODEL_MANIFEST);
        assert.deepStrictEqual(
          yield* service.refreshOnDemand,
          ModelManifest.BUNDLED_MODEL_MANIFEST,
        );
        yield* service.refreshInBackground;
        assert.strictEqual(fetchCount, 0);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          ServerConfig.layerTest(process.cwd(), {
            prefix: "model-manifest-bundled-only-test",
          }).pipe(
            Layer.provideMerge(NodeServices.layer),
            Layer.provideMerge(ServerSettings.layerTest({ enableProviderUpdateChecks: true })),
            Layer.provideMerge(httpClient),
          ),
        ),
      );
    },
  );

  it.effect(
    "provides the bundled manifest via layer without network or filesystem dependencies",
    () =>
      Effect.gen(function* () {
        const service = yield* ModelManifest.ModelManifest;
        assert.deepStrictEqual(yield* service.current, ModelManifest.BUNDLED_MODEL_MANIFEST);
        assert.deepStrictEqual(yield* service.refresh, ModelManifest.BUNDLED_MODEL_MANIFEST);
      }).pipe(Effect.provide(ModelManifest.layer)),
  );
});
