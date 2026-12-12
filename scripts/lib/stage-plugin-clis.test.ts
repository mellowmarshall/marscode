// oxlint-disable effecttsgo/node-builtin-import -- Verifies staged plugin CLI payloads and deterministic digests on disk.
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { stagePluginClis } from "./stage-plugin-clis.ts";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "..", "..");

it.layer(NodeServices.layer)("stagePluginClis", (it) => {
  it.effect("stages all bundled plugin CLIs with deterministic per-plugin digests", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-stage-plugin-clis-" });
      const firstDir = NodePath.join(root, "first");
      const secondDir = NodePath.join(root, "second");

      const first = yield* stagePluginClis({
        repoRoot: REPO_ROOT,
        destinationDir: firstDir,
        skipBuild: true,
      });
      const second = yield* stagePluginClis({
        repoRoot: REPO_ROOT,
        destinationDir: secondDir,
        skipBuild: true,
      });

      assert.equal(first.schema, 1);
      assert.deepEqual(second, first);
      for (const pluginId of ["shipQueue", "playbook", "hostGuards"] as const) {
        assert.match(first.plugins[pluginId].digest, /^[0-9a-f]{64}$/);
      }

      const expectedPaths = [
        "manifest.json",
        "ship-queue/dist/bin.mjs",
        "playbook/dist/bin.mjs",
        "playbook/dist/pb_design_scan.mjs",
        "runlog/dist/bin.mjs",
        "fleet/dist/bin.mjs",
        "surface/dist/bin.mjs",
        "surface/templates",
        "marscode-guard/dist/bin.mjs",
        "marscode-guard/hg_t3_grant_bridge.py",
        "host-guards/dist/bin.mjs",
        "host-guards/host-guards.example.json",
        "host-guards/scripts/install.sh",
        "host-guards/scripts/install-real-bins.sh",
        "host-guards/shims/git-shim.sh",
        "host-guards/shims/node-shim.sh",
      ];
      for (const rel of expectedPaths) {
        assert.isTrue(
          yield* fs.exists(NodePath.join(firstDir, rel)),
          `expected staged asset ${rel}`,
        );
      }
      const templates = yield* fs.readDirectory(NodePath.join(firstDir, "surface/templates"));
      assert.isAbove(templates.length, 0);
    }),
  );
});
