// oxlint-disable effecttsgo/node-builtin-import -- Build staging hashes files directly with Node crypto.
import * as NodeCrypto from "node:crypto";

import {
  MANAGED_CLI_PLUGIN_IDS,
  type ManagedCliPluginId,
  type PluginCliManifest,
} from "@t3tools/contracts/plugins";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

interface StagedExtraFile {
  readonly from: string;
  readonly to: string;
  readonly mode?: number;
}

interface StagedPluginCliSpec {
  readonly pluginId: ManagedCliPluginId;
  readonly id: string;
  readonly pkgName: string;
  readonly pkgRel: string;
  readonly extraFiles?: ReadonlyArray<StagedExtraFile>;
  readonly extraDirs?: ReadonlyArray<{ readonly from: string; readonly to: string }>;
  readonly executableDirs?: ReadonlyArray<string>;
}

const STAGED_PLUGIN_CLI_SPECS: ReadonlyArray<StagedPluginCliSpec> = [
  {
    pluginId: "shipQueue",
    id: "ship-queue",
    pkgName: "@t3tools/ship-queue",
    pkgRel: "packages/ship-queue",
  },
  {
    pluginId: "playbook",
    id: "playbook",
    pkgName: "@t3tools/playbook",
    pkgRel: "packages/playbook",
    extraFiles: [{ from: "dist/pb_design_scan.mjs", to: "dist/pb_design_scan.mjs", mode: 0o644 }],
  },
  {
    pluginId: "playbook",
    id: "runlog",
    pkgName: "@t3tools/runlog",
    pkgRel: "packages/runlog",
  },
  {
    pluginId: "playbook",
    id: "fleet",
    pkgName: "@t3tools/fleet",
    pkgRel: "packages/fleet",
  },
  {
    pluginId: "playbook",
    id: "surface",
    pkgName: "@t3tools/surface",
    pkgRel: "packages/surface",
    extraDirs: [{ from: "templates", to: "templates" }],
  },
  {
    pluginId: "hostGuards",
    id: "marscode-guard",
    pkgName: "@t3tools/guard-protocol",
    pkgRel: "packages/guard-protocol",
    extraFiles: [
      { from: "scripts/hg_t3_grant_bridge.py", to: "hg_t3_grant_bridge.py", mode: 0o644 },
    ],
  },
  {
    pluginId: "hostGuards",
    id: "host-guards",
    pkgName: "@t3tools/host-guards",
    pkgRel: "packages/host-guards",
    extraFiles: [
      { from: "host-guards.example.json", to: "host-guards.example.json", mode: 0o644 },
      { from: "scripts/install.sh", to: "scripts/install.sh", mode: 0o755 },
      { from: "scripts/install-real-bins.sh", to: "scripts/install-real-bins.sh", mode: 0o644 },
    ],
    extraDirs: [{ from: "shims", to: "shims" }],
    executableDirs: ["shims"],
  },
];

const encodePrettyJson = Schema.encodeEffect(fromJsonStringPretty(Schema.Unknown));

export class PluginCliBuildError extends Schema.TaggedError<PluginCliBuildError>()(
  "PluginCliBuildError",
  {
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `Failed to stage bundled plugin CLIs: ${this.detail}`;
  }
}

const collectRelativeFiles = Effect.fn("stagePluginClis.collectRelativeFiles")(function* (
  rootDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries = yield* fs.readDirectory(rootDir, { recursive: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(rootDir, entry);
    const stat = yield* fs.stat(full);
    if (stat.type === "File") {
      files.push(entry.replaceAll("\\", "/"));
    }
  }
  return files.toSorted();
});

const hashPluginPayload = Effect.fn("stagePluginClis.hashPluginPayload")(function* (
  destinationDir: string,
  specs: ReadonlyArray<StagedPluginCliSpec>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hash = NodeCrypto.createHash("sha256");
  for (const spec of [...specs].toSorted((a, b) => a.id.localeCompare(b.id))) {
    const specRoot = path.join(destinationDir, spec.id);
    const files = yield* collectRelativeFiles(specRoot);
    for (const rel of files) {
      hash.update(`${spec.id}/${rel}\0`);
      hash.update(yield* fs.readFile(path.join(specRoot, rel)));
      hash.update("\0");
    }
  }
  return hash.digest("hex");
});

const allBundlesPresent = Effect.fn("stagePluginClis.allBundlesPresent")(function* (
  repoRoot: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const spec of STAGED_PLUGIN_CLI_SPECS) {
    const bundle = path.join(repoRoot, spec.pkgRel, "dist", "bin.mjs");
    if (!(yield* fs.exists(bundle))) return false;
    for (const extra of spec.extraFiles ?? []) {
      if (!(yield* fs.exists(path.join(repoRoot, spec.pkgRel, extra.from)))) return false;
    }
  }
  return true;
});

const buildPluginCliBundles = Effect.fn("stagePluginClis.buildBundles")(function* (input: {
  readonly repoRoot: string;
  readonly verbose: boolean;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const filters = STAGED_PLUGIN_CLI_SPECS.flatMap((spec) => ["--filter", spec.pkgName]);
  const spawnCommand = yield* resolveSpawnCommand("vp", ["run", ...filters, "build:bundle"]);
  const exitCode = yield* Effect.scoped(
    spawner
      .spawn(
        ChildProcess.make(spawnCommand.command, spawnCommand.args, {
          cwd: input.repoRoot,
          shell: spawnCommand.shell,
          env: { VP_GIT_HOOKS: "0" },
          extendEnv: true,
          stdout: input.verbose ? "inherit" : "ignore",
          stderr: "inherit",
        }),
      )
      .pipe(Effect.flatMap((child) => child.exitCode)),
  );
  if (Number(exitCode) !== 0) {
    return yield* new PluginCliBuildError({
      detail: `vp run build:bundle exited with code ${String(exitCode)}`,
    });
  }
});

export const stagePluginClis = Effect.fn("stagePluginClis")(function* (input: {
  readonly repoRoot: string;
  readonly destinationDir: string;
  readonly skipBuild?: boolean;
  readonly verbose?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const canSkip = input.skipBuild === true && (yield* allBundlesPresent(input.repoRoot));
  if (!canSkip) {
    yield* Effect.log("[plugin-clis] Building bundled plugin CLI payloads...");
    yield* buildPluginCliBundles({
      repoRoot: input.repoRoot,
      verbose: input.verbose === true,
    });
  }

  yield* fs.remove(input.destinationDir, { recursive: true, force: true }).pipe(Effect.ignore);
  yield* fs.makeDirectory(input.destinationDir, { recursive: true });

  for (const spec of STAGED_PLUGIN_CLI_SPECS) {
    const pkgDir = path.join(input.repoRoot, spec.pkgRel);
    const bundleSrc = path.join(pkgDir, "dist", "bin.mjs");
    if (!(yield* fs.exists(bundleSrc))) {
      return yield* new PluginCliBuildError({
        detail: `missing built bundle ${bundleSrc}`,
      });
    }
    const targetRoot = path.join(input.destinationDir, spec.id);
    const targetBundle = path.join(targetRoot, "dist", "bin.mjs");
    yield* fs.makeDirectory(path.dirname(targetBundle), { recursive: true });
    yield* fs.copyFile(bundleSrc, targetBundle);
    yield* fs.chmod(targetBundle, 0o755);

    for (const extra of spec.extraFiles ?? []) {
      const src = path.join(pkgDir, extra.from);
      if (!(yield* fs.exists(src))) {
        return yield* new PluginCliBuildError({
          detail: `missing required plugin CLI asset ${src}`,
        });
      }
      const dst = path.join(targetRoot, extra.to);
      yield* fs.makeDirectory(path.dirname(dst), { recursive: true });
      yield* fs.copyFile(src, dst);
      if (extra.mode !== undefined) {
        yield* fs.chmod(dst, extra.mode);
      }
    }

    for (const extraDir of spec.extraDirs ?? []) {
      const srcDir = path.join(pkgDir, extraDir.from);
      if (!(yield* fs.exists(srcDir))) {
        return yield* new PluginCliBuildError({
          detail: `missing required plugin CLI directory ${srcDir}`,
        });
      }
      const dstDir = path.join(targetRoot, extraDir.to);
      yield* fs.copy(srcDir, dstDir);
    }

    for (const execDir of spec.executableDirs ?? []) {
      const dirPath = path.join(targetRoot, execDir);
      const entries = yield* fs.readDirectory(dirPath);
      for (const entry of entries) {
        if (entry.endsWith(".sh")) {
          yield* fs.chmod(path.join(dirPath, entry), 0o755);
        }
      }
    }
  }

  const plugins: Record<ManagedCliPluginId, { readonly digest: string }> = {
    shipQueue: { digest: "" },
    playbook: { digest: "" },
    hostGuards: { digest: "" },
  };
  for (const pluginId of MANAGED_CLI_PLUGIN_IDS) {
    const specs = STAGED_PLUGIN_CLI_SPECS.filter((s) => s.pluginId === pluginId);
    plugins[pluginId] = {
      digest: yield* hashPluginPayload(input.destinationDir, specs),
    };
  }

  const manifest: PluginCliManifest = {
    schema: 1,
    plugins,
  };
  yield* fs.writeFileString(
    path.join(input.destinationDir, "manifest.json"),
    `${yield* encodePrettyJson(manifest)}\n`,
  );
  yield* Effect.log(`[plugin-clis] Staged ${String(STAGED_PLUGIN_CLI_SPECS.length)} plugin CLIs.`);
  return manifest;
});
