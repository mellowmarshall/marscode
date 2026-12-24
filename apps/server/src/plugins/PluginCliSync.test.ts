// oxlint-disable effecttsgo/node-builtin-import -- Integration tests install and execute real bundled plugin CLIs inside temp directories.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { stagePluginClis } from "../../../../scripts/lib/stage-plugin-clis.ts";
import * as ServerSettingsSvc from "../serverSettings.ts";
import {
  DESIGN_SCAN_FILE,
  MARSCODE_JS_MARKER,
  isMarsCodeGuardShim,
  isMarsCodeGuardWrapper,
  isMarsCodeHostGuardWrapper,
  isMarsCodeNodeWrapper,
  nodeCliBundlePath,
  resolvePluginCliPaths,
} from "./PluginCliCatalog.ts";
import {
  installHostGuardsPluginClis,
  isHostGuardsPluginPresentOnDisk,
} from "./PluginCliGuardOps.ts";
import { installNodePluginClis } from "./PluginCliNodeOps.ts";
import { reconcilePluginClis, startPluginCliSync } from "./PluginCliSync.ts";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../../../..");
const TEST_PLATFORM: NodeJS.Platform = "linux";

const ALL_ENABLED: ServerSettings["plugins"] = {
  cerno: { ...DEFAULT_SERVER_SETTINGS.plugins.cerno, enabled: true },
  playbook: { enabled: true },
  shipQueue: { enabled: true },
  hostGuards: { enabled: true },
  mrp: { ...DEFAULT_SERVER_SETTINGS.plugins.mrp, enabled: true },
};

const ALL_DISABLED: ServerSettings["plugins"] = {
  cerno: { ...DEFAULT_SERVER_SETTINGS.plugins.cerno, enabled: false },
  playbook: { enabled: false },
  shipQueue: { enabled: false },
  hostGuards: { enabled: false },
  mrp: { ...DEFAULT_SERVER_SETTINGS.plugins.mrp, enabled: false },
};

function makeTempSandbox(name: string): {
  readonly root: string;
  readonly homeDir: string;
  readonly prefix: string;
  readonly queueRoot: string;
  readonly env: Readonly<Record<string, string | undefined>>;
} {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), `t3-plugin-cli-${name}-`));
  const homeDir = NodePath.join(root, "home");
  const prefix = NodePath.join(homeDir, ".local");
  const queueRoot = NodePath.join(root, "ship-queue-root");
  NodeFS.mkdirSync(homeDir, { recursive: true });
  return {
    root,
    homeDir,
    prefix,
    queueRoot,
    env: {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: homeDir,
      SHIP_QUEUE_ROOT: queueRoot,
    },
  };
}

function sha256File(filePath: string): string {
  return NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(filePath)).digest("hex");
}

function runBin(
  binPath: string,
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
): NodeChildProcess.SpawnSyncReturns<string> {
  return NodeChildProcess.spawnSync(binPath, [...args], {
    env: env as NodeJS.ProcessEnv,
    encoding: "utf8",
    timeout: 15_000,
  });
}

describe("PluginCliSync", () => {
  let stageRoot = "";
  let stagedPluginClisDir = "";
  const sandboxes: string[] = [];

  beforeAll(async () => {
    stageRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-plugin-clis-fixture-"));
    stagedPluginClisDir = NodePath.join(stageRoot, "plugin-clis");
    // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- beforeAll prepares the shared real CLI bundle fixture once for the suite.
    await Effect.runPromise(
      stagePluginClis({
        repoRoot: REPO_ROOT,
        destinationDir: stagedPluginClisDir,
        skipBuild: true,
      }).pipe(Effect.provide(NodeServices.layer)),
    );
  });

  afterAll(() => {
    for (const dir of [...sandboxes, stageRoot]) {
      if (dir) NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("installs all enabled plugin CLIs, stages ship-queue worker version, and is idempotent", async () => {
    const sb = makeTempSandbox("fresh");
    sandboxes.push(sb.root);
    const paths = resolvePluginCliPaths(sb.prefix);

    const first = await reconcilePluginClis({
      pluginClisDir: stagedPluginClisDir,
      plugins: ALL_ENABLED,
      platform: TEST_PLATFORM,
      homeDir: sb.homeDir,
      prefix: sb.prefix,
      env: sb.env,
    });

    expect(first.failed).toEqual([]);
    expect(first.installed).toEqual(["shipQueue", "playbook", "hostGuards"]);
    expect(first.removed).toEqual([]);

    for (const bin of ["ship-queue", "playbook", "runlog", "fleet", "surface", "marscode-guard"]) {
      const binPath = NodePath.join(paths.binDir, bin);
      const res = runBin(binPath, ["--help"], sb.env);
      expect(res.status, `${bin} --help stderr: ${res.stderr}`).toBe(0);
    }

    const hostGuardCheck = runBin(
      NodePath.join(paths.binDir, "marscode-host-guard"),
      ["self-check"],
      sb.env,
    );
    expect(hostGuardCheck.status, hostGuardCheck.stderr).toBe(0);

    const shipQueueBin = NodePath.join(paths.binDir, "ship-queue");
    const wrapperStat = NodeFS.lstatSync(shipQueueBin);
    expect(wrapperStat.isFile()).toBe(true);
    expect(wrapperStat.mode & 0o022).toBe(0);
    const wrapperText = NodeFS.readFileSync(shipQueueBin, "utf8");
    expect(wrapperText).toMatch(/^node_bin='\/[^']+'$/m);
    expect(wrapperText).toMatch(/^exec "\$node_bin" '\/[^']+\/ship-queue\/dist\/bin\.mjs' "\$@"$/m);

    const pointerRaw = NodeFS.readFileSync(
      NodePath.join(sb.queueRoot, "versions", "current.json"),
      "utf8",
    );
    const pointer = JSON.parse(pointerRaw) as { readonly entryPath: string };
    expect(sha256File(pointer.entryPath)).toBe(sha256File(nodeCliBundlePath(paths, "ship-queue")));

    const designScanPath = NodePath.join(paths.playbookLibDir, DESIGN_SCAN_FILE);
    expect(NodeFS.readFileSync(designScanPath, "utf8").startsWith(`${MARSCODE_JS_MARKER}\n`)).toBe(
      true,
    );
    expect(NodeFS.existsSync(NodePath.join(paths.toolsLibDir, "surface", "templates"))).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(paths.guardLibDir, "hg_t3_grant_bridge.py"))).toBe(true);
    expect(isMarsCodeGuardShim(NodePath.join(paths.binDir, "git"))).toBe(true);
    expect(isMarsCodeGuardShim(NodePath.join(paths.binDir, "node"))).toBe(true);

    const second = await reconcilePluginClis({
      pluginClisDir: stagedPluginClisDir,
      plugins: ALL_ENABLED,
      platform: TEST_PLATFORM,
      homeDir: sb.homeDir,
      prefix: sb.prefix,
      env: sb.env,
    });
    expect(second).toEqual({
      installed: [],
      removed: [],
      skipped: ["shipQueue", "playbook", "hostGuards"],
      failed: [],
    });

    const updatedClisDir = NodePath.join(sb.root, "updated-plugin-clis");
    NodeFS.cpSync(stagedPluginClisDir, updatedClisDir, { recursive: true });
    const manifestPath = NodePath.join(updatedClisDir, "manifest.json");
    const manifest = JSON.parse(NodeFS.readFileSync(manifestPath, "utf8")) as {
      schema: 1;
      plugins: Record<"shipQueue" | "playbook" | "hostGuards", { digest: string }>;
    };
    manifest.plugins.shipQueue.digest = "f".repeat(64);
    NodeFS.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    const updated = await reconcilePluginClis({
      pluginClisDir: updatedClisDir,
      plugins: ALL_ENABLED,
      platform: TEST_PLATFORM,
      homeDir: sb.homeDir,
      prefix: sb.prefix,
      env: sb.env,
    });
    expect(updated).toEqual({
      installed: ["shipQueue"],
      removed: [],
      skipped: ["playbook", "hostGuards"],
      failed: [],
    });
    const shipQueueReleases = NodeFS.readdirSync(paths.releasesDir).filter((entry) =>
      entry.startsWith("ship-queue."),
    );
    expect(shipQueueReleases).toHaveLength(1);
  });

  it("keeps legacy devtools copies aside, migrates host-guards.conf, and preserves unrelated binaries", async () => {
    const sb = makeTempSandbox("legacy");
    sandboxes.push(sb.root);
    const paths = resolvePluginCliPaths(sb.prefix);
    NodeFS.mkdirSync(paths.binDir, { recursive: true });
    NodeFS.mkdirSync(paths.guardsDir, { recursive: true });
    NodeFS.mkdirSync(paths.playbookLibDir, { recursive: true });
    NodeFS.mkdirSync(NodePath.join(sb.prefix, "lib", "runlog"), { recursive: true });

    NodeFS.writeFileSync(
      NodePath.join(paths.binDir, "ship-queue"),
      "#!/usr/bin/env bash\n# managed by devtools/ship-queue\necho legacy-sq\n",
      { mode: 0o755 },
    );
    NodeFS.writeFileSync(
      NodePath.join(paths.binDir, "playbook"),
      "#!/usr/bin/env python3\n# Managed by devtools/playbook.\nprint('legacy-pb')\n",
      { mode: 0o755 },
    );
    const legacyRunlogTarget = NodePath.join(sb.prefix, "lib", "runlog", "runlog");
    NodeFS.writeFileSync(legacyRunlogTarget, "#!/usr/bin/env bash\necho legacy-rl\n", {
      mode: 0o755,
    });
    NodeFS.symlinkSync(legacyRunlogTarget, NodePath.join(paths.binDir, "runlog"));
    NodeFS.writeFileSync(
      NodePath.join(paths.playbookLibDir, DESIGN_SCAN_FILE),
      "// legacy design scan\n",
      { mode: 0o644 },
    );
    NodeFS.writeFileSync(
      NodePath.join(paths.binDir, "git"),
      '#!/bin/bash -p\n# Host git shim\nREAL_GIT=\'/usr/bin/git\'\nexec "$REAL_GIT" "$@"\n',
      { mode: 0o755 },
    );
    NodeFS.symlinkSync("home-dev-install-guard.py", NodePath.join(paths.binDir, "npm"));
    NodeFS.writeFileSync(
      NodePath.join(paths.guardsDir, "fly"),
      '#!/usr/bin/env bash\n# managed by devtools/host-guards: fly\nexec /usr/bin/python3 -IB /opt/demo-cli-guard.py "$@"\n',
      { mode: 0o755 },
    );
    NodeFS.writeFileSync(
      paths.legacyHostGuardsConfPath,
      "owner=ExampleOrg\nsource_root=~/Src\ndata_root=~/Data\nexempt_repos=foo/bar\n",
      { mode: 0o600 },
    );

    const foreignSurface = NodePath.join(paths.binDir, "surface");
    NodeFS.writeFileSync(foreignSurface, "#!/usr/bin/env bash\necho custom-surface\n", {
      mode: 0o755,
    });

    const warnings: string[] = [];
    const res = await reconcilePluginClis({
      pluginClisDir: stagedPluginClisDir,
      plugins: ALL_ENABLED,
      platform: TEST_PLATFORM,
      homeDir: sb.homeDir,
      prefix: sb.prefix,
      env: sb.env,
      warn: (msg) => warnings.push(msg),
    });

    expect(res.failed).toEqual([]);
    expect(res.installed).toEqual(["shipQueue", "playbook", "hostGuards"]);

    expect(
      NodeFS.readFileSync(NodePath.join(paths.legacyAsideDir, "ship-queue"), "utf8"),
    ).toContain("legacy-sq");
    expect(NodeFS.readFileSync(NodePath.join(paths.legacyAsideDir, "playbook"), "utf8")).toContain(
      "legacy-pb",
    );
    expect(NodeFS.lstatSync(NodePath.join(paths.legacyAsideDir, "runlog")).isSymbolicLink()).toBe(
      true,
    );
    expect(
      NodeFS.readFileSync(NodePath.join(paths.legacyAsideDir, DESIGN_SCAN_FILE), "utf8"),
    ).toContain("legacy design scan");
    expect(
      NodeFS.readFileSync(NodePath.join(paths.legacyAsideDir, "host-guards", "git"), "utf8"),
    ).toContain("# Host git shim");
    expect(
      NodeFS.lstatSync(NodePath.join(paths.legacyAsideDir, "host-guards", "npm")).isSymbolicLink(),
    ).toBe(true);
    expect(
      NodeFS.readFileSync(NodePath.join(paths.legacyAsideDir, "host-guards", "fly"), "utf8"),
    ).toContain("# managed by devtools/host-guards: fly");

    expect(
      isMarsCodeNodeWrapper(
        NodePath.join(paths.binDir, "ship-queue"),
        nodeCliBundlePath(paths, "ship-queue"),
      ),
    ).toBe(true);
    expect(
      isMarsCodeNodeWrapper(
        NodePath.join(paths.binDir, "playbook"),
        nodeCliBundlePath(paths, "playbook"),
      ),
    ).toBe(true);
    expect(
      isMarsCodeNodeWrapper(
        NodePath.join(paths.binDir, "runlog"),
        nodeCliBundlePath(paths, "runlog"),
      ),
    ).toBe(true);
    expect(isMarsCodeGuardShim(NodePath.join(paths.binDir, "git"))).toBe(true);

    const cfgStat = NodeFS.statSync(paths.hostGuardsConfigPath);
    expect(cfgStat.mode & 0o777).toBe(0o600);
    const migrated = JSON.parse(NodeFS.readFileSync(paths.hostGuardsConfigPath, "utf8")) as {
      readonly orgs: ReadonlyArray<string>;
      readonly exemptRepos: ReadonlyArray<string>;
      readonly sourceRoot: string;
      readonly dataRoot: string;
      readonly queueRoot: string;
    };
    expect(migrated.orgs).toEqual(["exampleorg"]);
    expect(migrated.exemptRepos).toEqual(["foo/bar"]);
    expect(migrated.sourceRoot).toBe(NodePath.join(sb.homeDir, "Src"));
    expect(migrated.dataRoot).toBe(NodePath.join(sb.homeDir, "Data"));
    expect(migrated.queueRoot).toBe(sb.queueRoot);

    expect(NodeFS.readFileSync(foreignSurface, "utf8")).toContain("custom-surface");
    expect(warnings.some((line) => line.includes("skipped surface; non-MarsCode binary"))).toBe(
      true,
    );
  });

  it("leaves existing CLI intact when smoke test fails", async () => {
    const sb = makeTempSandbox("smoke-fail");
    sandboxes.push(sb.root);
    const paths = resolvePluginCliPaths(sb.prefix);
    NodeFS.mkdirSync(paths.binDir, { recursive: true });
    const legacyBin = NodePath.join(paths.binDir, "ship-queue");
    NodeFS.writeFileSync(
      legacyBin,
      "#!/usr/bin/env bash\n# managed by devtools/ship-queue\necho keep-me\n",
      { mode: 0o755 },
    );

    const brokenClisDir = NodePath.join(sb.root, "broken-plugin-clis");
    NodeFS.cpSync(stagedPluginClisDir, brokenClisDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(brokenClisDir, "ship-queue", "dist", "bin.mjs"),
      'throw new Error("broken bundle");\n',
    );

    const warnings: string[] = [];
    const res = await reconcilePluginClis({
      pluginClisDir: brokenClisDir,
      plugins: {
        ...ALL_DISABLED,
        shipQueue: { enabled: true },
      },
      platform: TEST_PLATFORM,
      homeDir: sb.homeDir,
      prefix: sb.prefix,
      env: sb.env,
      warn: (msg) => warnings.push(msg),
    });

    expect(res.failed).toEqual(["shipQueue"]);
    expect(NodeFS.readFileSync(legacyBin, "utf8")).toContain("keep-me");
    expect(NodeFS.existsSync(NodePath.join(paths.legacyAsideDir, "ship-queue"))).toBe(false);
    expect(NodeFS.readdirSync(paths.releasesDir)).toEqual([]);
    expect(warnings.some((line) => line.includes("failed to install ship-queue"))).toBe(true);
  });

  it("removes MarsCode CLIs on disable, restores displaced real binaries, and preserves config", async () => {
    const sb = makeTempSandbox("disable");
    sandboxes.push(sb.root);
    const paths = resolvePluginCliPaths(sb.prefix);
    NodeFS.mkdirSync(paths.binDir, { recursive: true });

    const originalGh = NodePath.join(paths.binDir, "gh");
    const ghScript = "#!/usr/bin/env bash\necho original-user-gh\n";
    NodeFS.writeFileSync(originalGh, ghScript, { mode: 0o755 });

    const foreignSurface = NodePath.join(paths.binDir, "surface");
    NodeFS.writeFileSync(foreignSurface, "#!/usr/bin/env bash\necho keep-surface\n", {
      mode: 0o755,
    });

    const envWithBinFirst = {
      ...sb.env,
      PATH: `${paths.binDir}:${sb.env.PATH ?? "/usr/bin:/bin"}`,
    };

    const installed = await reconcilePluginClis({
      pluginClisDir: stagedPluginClisDir,
      plugins: ALL_ENABLED,
      platform: TEST_PLATFORM,
      homeDir: sb.homeDir,
      prefix: sb.prefix,
      env: envWithBinFirst,
    });
    expect(installed.failed).toEqual([]);
    expect(isMarsCodeGuardShim(originalGh)).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(paths.hostGuardsRealDir, "gh"))).toBe(true);
    expect(NodeFS.existsSync(paths.hostGuardsConfigPath)).toBe(true);

    const removed = await reconcilePluginClis({
      pluginClisDir: stagedPluginClisDir,
      plugins: ALL_DISABLED,
      platform: TEST_PLATFORM,
      homeDir: sb.homeDir,
      prefix: sb.prefix,
      env: envWithBinFirst,
    });
    expect(removed).toEqual({
      installed: [],
      removed: ["shipQueue", "playbook", "hostGuards"],
      skipped: [],
      failed: [],
    });

    for (const bin of [
      "ship-queue",
      "playbook",
      "runlog",
      "fleet",
      "marscode-guard",
      "marscode-host-guard",
      "git",
      "node",
    ]) {
      expect(NodeFS.existsSync(NodePath.join(paths.binDir, bin)), `${bin} should be removed`).toBe(
        false,
      );
    }
    expect(NodeFS.existsSync(NodePath.join(paths.playbookLibDir, DESIGN_SCAN_FILE))).toBe(false);
    expect(NodeFS.readFileSync(originalGh, "utf8")).toBe(ghScript);
    expect(NodeFS.existsSync(NodePath.join(paths.hostGuardsRealDir, "gh"))).toBe(false);
    expect(NodeFS.readFileSync(foreignSurface, "utf8")).toContain("keep-surface");
    expect(NodeFS.existsSync(paths.hostGuardsConfigPath)).toBe(true);
    expect(isMarsCodeGuardWrapper(NodePath.join(paths.binDir, "marscode-guard"))).toBe(false);
    expect(isMarsCodeHostGuardWrapper(NodePath.join(paths.binDir, "marscode-host-guard"))).toBe(
      false,
    );

    const reenabled = await reconcilePluginClis({
      pluginClisDir: stagedPluginClisDir,
      plugins: {
        ...ALL_DISABLED,
        shipQueue: { enabled: true },
      },
      platform: TEST_PLATFORM,
      homeDir: sb.homeDir,
      prefix: sb.prefix,
      env: envWithBinFirst,
    });
    expect(reenabled).toEqual({
      installed: ["shipQueue"],
      removed: [],
      skipped: ["playbook", "hostGuards"],
      failed: [],
    });
    expect(NodeFS.existsSync(NodePath.join(paths.binDir, "ship-queue"))).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(paths.binDir, "playbook"))).toBe(false);
  });

  it("reconciles live plugin toggles through ServerSettingsService subscription", async () => {
    const sb = makeTempSandbox("live-toggle");
    sandboxes.push(sb.root);
    const paths = resolvePluginCliPaths(sb.prefix);
    const initialSettings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      plugins: {
        ...ALL_DISABLED,
        shipQueue: { enabled: true },
      },
    };

    const program = Effect.gen(function* () {
      const ref = yield* Ref.make(initialSettings);
      const pubsub = yield* PubSub.unbounded<ServerSettings>();
      const baseLayer = ServerSettingsSvc.ServerSettingsService.layerTest(initialSettings);
      const liveSettingsLayer = Layer.effect(
        ServerSettingsSvc.ServerSettingsService,
        Effect.gen(function* () {
          const base = yield* ServerSettingsSvc.ServerSettingsService;
          return {
            ...base,
            getSettings: Ref.get(ref),
            subscribeChanges: PubSub.subscribe(pubsub).pipe(
              Effect.map((sub) => Stream.fromSubscription(sub)),
            ),
          } satisfies ServerSettingsSvc.ServerSettingsService["Service"];
        }),
      ).pipe(Layer.provide(baseLayer));

      const scope = yield* Scope.make();
      try {
        yield* startPluginCliSync(Option.some({ pluginClisDir: stagedPluginClisDir }), {
          homeDir: sb.homeDir,
          prefix: sb.prefix,
          env: sb.env,
        }).pipe(
          Effect.provide(
            Layer.mergeAll(liveSettingsLayer, Layer.succeed(HostProcess.Platform, TEST_PLATFORM)),
          ),
          Scope.provide(scope),
        );

        const sqBin = NodePath.join(paths.binDir, "ship-queue");
        yield* Effect.promise(() =>
          expect
            .poll(() => NodeFS.existsSync(sqBin), { timeout: 30_000, interval: 100 })
            .toBe(true),
        );

        const disabled: ServerSettings = { ...initialSettings, plugins: ALL_DISABLED };
        yield* Ref.set(ref, disabled);
        yield* PubSub.publish(pubsub, disabled);
        yield* Effect.promise(() =>
          expect
            .poll(() => NodeFS.existsSync(sqBin), { timeout: 30_000, interval: 100 })
            .toBe(false),
        );

        yield* Ref.set(ref, initialSettings);
        yield* PubSub.publish(pubsub, initialSettings);
        yield* Effect.promise(() =>
          expect
            .poll(() => NodeFS.existsSync(sqBin), { timeout: 30_000, interval: 100 })
            .toBe(true),
        );
      } finally {
        yield* Scope.close(scope, Effect.void as never);
      }
    });

    // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- Exercises scoped PubSub subscription and filesystem side effects directly.
    await Effect.runPromise(program);
  });

  it("repairs stale pinned node paths, preserves legacy tool directories, restores displaced binaries, and rejects Electron for trusted plugins", async () => {
    const sb = makeTempSandbox("edge-cases");
    sandboxes.push(sb.root);
    const paths = resolvePluginCliPaths(sb.prefix);
    NodeFS.mkdirSync(NodePath.join(paths.toolsLibDir, "ship-queue"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(paths.toolsLibDir, "ship-queue", "legacy-marker.txt"),
      "old-dir\n",
    );
    NodeFS.mkdirSync(paths.binDir, { recursive: true });
    const foreignGuard = NodePath.join(paths.binDir, "marscode-guard");
    NodeFS.writeFileSync(foreignGuard, "#!/usr/bin/env bash\necho custom-guard\n", {
      mode: 0o755,
    });

    const first = await reconcilePluginClis({
      pluginClisDir: stagedPluginClisDir,
      plugins: {
        ...ALL_DISABLED,
        shipQueue: { enabled: true },
        hostGuards: { enabled: true },
      },
      platform: TEST_PLATFORM,
      homeDir: sb.homeDir,
      prefix: sb.prefix,
      env: sb.env,
    });
    expect(first.failed).toEqual([]);
    expect(first.installed).toEqual(["shipQueue", "hostGuards"]);
    expect(
      NodeFS.readFileSync(
        NodePath.join(paths.legacyAsideDir, "ship-queue.dir", "legacy-marker.txt"),
        "utf8",
      ),
    ).toBe("old-dir\n");

    const second = await reconcilePluginClis({
      pluginClisDir: stagedPluginClisDir,
      plugins: {
        ...ALL_DISABLED,
        shipQueue: { enabled: true },
        hostGuards: { enabled: true },
      },
      platform: TEST_PLATFORM,
      homeDir: sb.homeDir,
      prefix: sb.prefix,
      env: sb.env,
    });
    expect(second).toEqual({
      installed: [],
      removed: [],
      skipped: ["shipQueue", "playbook", "hostGuards"],
      failed: [],
    });

    const syncGuardDir = NodePath.join(paths.guardReleasesDir, "rel.sync-test");
    NodeFS.mkdirSync(syncGuardDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(syncGuardDir, "cli.ts"), "export {};\n");
    NodeFS.rmSync(paths.guardLibDir, { recursive: true, force: true });
    NodeFS.symlinkSync(syncGuardDir, paths.guardLibDir);
    const syncGuardBin = NodePath.join(paths.binDir, "marscode-guard");
    NodeFS.writeFileSync(
      syncGuardBin,
      [
        "#!/bin/bash -p",
        "set -euo pipefail",
        'env_args=(PATH=/usr/bin:/bin HOME="${HOME:-}")',
        `exec /usr/bin/env -i "\${env_args[@]}" ${process.execPath} ${NodePath.join(paths.guardLibDir, "cli.ts")} "$@"`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    expect(isHostGuardsPluginPresentOnDisk(paths)).toBe(true);
    NodeFS.writeFileSync(foreignGuard, "#!/usr/bin/env bash\necho custom-guard\n", {
      mode: 0o755,
    });

    const sqBin = NodePath.join(paths.binDir, "ship-queue");
    const brokenWrapper = NodeFS.readFileSync(sqBin, "utf8").replace(
      /^node_bin='[^']+'$/m,
      "node_bin='/nonexistent/cellar/node/bin/node'",
    );
    NodeFS.writeFileSync(sqBin, brokenWrapper, { mode: 0o755 });

    const repaired = await reconcilePluginClis({
      pluginClisDir: stagedPluginClisDir,
      plugins: {
        ...ALL_DISABLED,
        shipQueue: { enabled: true },
        hostGuards: { enabled: true },
      },
      platform: TEST_PLATFORM,
      homeDir: sb.homeDir,
      prefix: sb.prefix,
      env: sb.env,
    });
    expect(repaired.installed).toEqual(["shipQueue"]);
    expect(repaired.skipped).toEqual(["playbook", "hostGuards"]);
    expect(runBin(sqBin, ["--help"], sb.env).status).toBe(0);

    NodeFS.mkdirSync(paths.hostGuardsRealDir, { recursive: true });
    NodeFS.rmSync(NodePath.join(paths.hostGuardsRealDir, "git"), { force: true });
    NodeFS.writeFileSync(
      NodePath.join(paths.hostGuardsRealDir, "git.displaced.1700000000.1234"),
      "#!/usr/bin/env bash\necho displaced-git\n",
      { mode: 0o755 },
    );
    const disabled = await reconcilePluginClis({
      pluginClisDir: stagedPluginClisDir,
      plugins: ALL_DISABLED,
      platform: TEST_PLATFORM,
      homeDir: sb.homeDir,
      prefix: sb.prefix,
      env: sb.env,
    });
    expect(disabled.removed).toEqual(["shipQueue", "hostGuards"]);
    expect(NodeFS.readFileSync(NodePath.join(paths.binDir, "git"), "utf8")).toContain(
      "displaced-git",
    );
    expect(NodeFS.readFileSync(foreignGuard, "utf8")).toContain("custom-guard");

    const electronSb = makeTempSandbox("electron-only");
    sandboxes.push(electronSb.root);
    const electronPaths = resolvePluginCliPaths(electronSb.prefix);
    const warnings: string[] = [];
    const electronCtx = {
      pluginClisDir: stagedPluginClisDir,
      paths: electronPaths,
      homeDir: electronSb.homeDir,
      env: electronSb.env,
      log: () => undefined,
      warn: (msg: string) => {
        warnings.push(msg);
      },
    };
    const electronRuntime = {
      kind: "electron" as const,
      execPath: "/Applications/T3.app/Contents/MacOS/T3",
    };
    expect(await installNodePluginClis("shipQueue", electronCtx, electronRuntime)).toBe(false);
    expect(await installHostGuardsPluginClis(electronCtx, electronRuntime)).toBe(false);
    expect(warnings.some((line) => line.includes("shipQueue requires a real node binary"))).toBe(
      true,
    );
    expect(warnings.some((line) => line.includes("hostGuards requires a real node binary"))).toBe(
      true,
    );
    expect(NodeFS.existsSync(NodePath.join(electronPaths.binDir, "ship-queue"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(electronPaths.binDir, "marscode-guard"))).toBe(false);
  });

  it("skips reconciliation on win32 without creating files", async () => {
    const sb = makeTempSandbox("win32");
    sandboxes.push(sb.root);
    const res = await reconcilePluginClis({
      pluginClisDir: stagedPluginClisDir,
      plugins: ALL_ENABLED,
      platform: "win32",
      homeDir: sb.homeDir,
      prefix: sb.prefix,
      env: sb.env,
    });
    expect(res).toEqual({
      installed: [],
      removed: [],
      skipped: ["shipQueue", "playbook", "hostGuards"],
      failed: [],
    });
    expect(NodeFS.existsSync(sb.prefix)).toBe(false);
  });
});
