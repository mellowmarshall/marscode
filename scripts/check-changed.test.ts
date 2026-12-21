// oxlint-disable effecttsgo/node-builtin-import -- runs the script with spawnSync against temp git repositories built synchronously
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect } from "vite-plus/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Option from "effect/Option";
import { afterAll, assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";

import { comparisonBase, gitLines, ignoredCheckInputs } from "./check-changed-git.ts";
import {
  browserTestRetries,
  browserTestWorkerBudget,
  defaultConcurrency,
  runSteps,
  typecheckWorkerBudget,
  unitTestWorkerBudget,
  type Step,
} from "./check-changed-runner.ts";
import { docReaderTests, splitTests } from "./check-changed-selection.ts";
import { decide, readWorkspace } from "../.github/scripts/ci-changes.cjs";

const GiB = 1024 ** 3;

describe("check:changed", () => {
  it("bounds the default concurrency by the scarcer of cores and available memory", () => {
    assert.strictEqual(defaultConcurrency(32, 128 * GiB), 16);
    assert.strictEqual(defaultConcurrency(32, 20 * GiB), 6);
    assert.strictEqual(defaultConcurrency(10, 7 * GiB), 2);
    assert.strictEqual(defaultConcurrency(4, 15 * GiB), 2);
    assert.strictEqual(defaultConcurrency(4, 5 * GiB), 1);
    assert.strictEqual(defaultConcurrency(4, 2 * GiB), 1);
    assert.strictEqual(defaultConcurrency(1, 64 * GiB), 1);
  });

  it("reserves one concurrency slot for tests so typecheck overlaps instead of blocking", () => {
    assert.strictEqual(typecheckWorkerBudget(2, 40, true), 1);
    assert.strictEqual(typecheckWorkerBudget(4, 40, true), 3);
    assert.strictEqual(typecheckWorkerBudget(4, 2, true), 2);
    assert.strictEqual(typecheckWorkerBudget(4, 40, false), 4);
    assert.strictEqual(typecheckWorkerBudget(1, 40, true), 1);
  });

  it("bounds Vitest browser and unit worker budgets from concurrency", () => {
    assert.strictEqual(browserTestWorkerBudget(1), 1);
    assert.strictEqual(browserTestWorkerBudget(3), 3);
    assert.strictEqual(browserTestWorkerBudget(4), 4);
    assert.strictEqual(browserTestWorkerBudget(12), 4);
    assert.strictEqual(unitTestWorkerBudget(1), 2);
    assert.strictEqual(unitTestWorkerBudget(3), 6);
    assert.strictEqual(unitTestWorkerBudget(6), 12);
    assert.strictEqual(browserTestRetries(0), 0);
    assert.strictEqual(browserTestRetries(19), 0);
    assert.strictEqual(browserTestRetries(20), 1);
    assert.strictEqual(browserTestRetries(181), 1);
  });

  it.effect("overlaps a long test step with knip and typecheck at concurrency 2", () =>
    Effect.gen(function* () {
      const startedAt: Record<string, number> = {};
      const makeStep = (
        name: string,
        durationSeconds: number,
        options: { weight?: number; serial?: boolean } = {},
      ): Step<never> => ({
        name,
        ...options,
        run: Effect.gen(function* () {
          startedAt[name] = (yield* Clock.currentTimeMillis) / 1000;
          yield* Effect.sleep(`${durationSeconds} seconds`);
          return { ok: true, output: "" };
        }),
      });
      const fiber = yield* runSteps(
        [
          makeStep("test", 10, { serial: true }),
          makeStep("knip", 2),
          makeStep("typecheck", 3, { weight: typecheckWorkerBudget(2, 40, true) }),
        ],
        { concurrency: 2, timeoutSeconds: 60 },
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("10 seconds");
      const results = yield* Fiber.join(fiber);

      assert.deepStrictEqual(
        results.map((result) => result.outcome),
        ["pass", "pass", "pass"],
      );
      assert.deepStrictEqual(startedAt, {
        test: 0,
        knip: 0,
        typecheck: 2,
      });
    }),
  );

  it("runs the server tests for the one guide they read and leaves other docs inert", () => {
    const packages = readWorkspace();
    assert.isTrue(
      decide(["docs/user/t3-connect-troubleshooting.md"], packages, false).outputs.test_server,
    );
    assert.deepStrictEqual(docReaderTests(["docs/user/t3-connect-troubleshooting.md"]), [
      "apps/server/src/cloud/ConnectReachability.test.ts",
    ]);
    assert.deepStrictEqual(docReaderTests(["packages/rsi-core/marscode_rsi/stats.py"]), [
      "scripts/ship/rsi-core.test.ts",
      "scripts/ship/marscode-sync-rsi-core.test.ts",
    ]);
    const rsiPlan = decide(["packages/rsi-core/marscode_rsi/stats.py"], packages, false);
    assert.deepStrictEqual(rsiPlan.affected, ["@t3tools/scripts"]);
    assert.isFalse(rsiPlan.outputs.build);
    assert.isFalse(rsiPlan.outputs.test_web);
    assert.isFalse(rsiPlan.outputs.test_server);
    assert.strictEqual(rsiPlan.outputs.test_packages, "@t3tools/scripts");
    assert.deepStrictEqual(decide(["docs/user/install.md"], packages, false).affected, []);
  });
  it.effect(
    "keeps weighted steps within the budget, in order, and serial steps one at a time",
    () =>
      Effect.gen(function* () {
        const startedAt: Record<string, number> = {};
        let active = 0;
        let maxActive = 0;
        let serialActive = 0;
        let maxSerial = 0;
        const step = (
          name: string,
          options: { weight?: number; serial?: boolean } = {},
        ): Step<never> => {
          const slots = Math.min(options.weight ?? 1, 3);
          return {
            name,
            ...options,
            run: Effect.gen(function* () {
              startedAt[name] = (yield* Clock.currentTimeMillis) / 1000;
              active += slots;
              maxActive = Math.max(maxActive, active);
              if (options.serial) maxSerial = Math.max(maxSerial, ++serialActive);
              yield* Effect.sleep("1 second");
              active -= slots;
              if (options.serial) serialActive--;
              return { ok: true, output: "" };
            }),
          };
        };
        const fiber = yield* runSteps(
          [
            step("light 1"),
            // Above the budget, so it holds every slot rather than never starting.
            step("heavy", { weight: 5 }),
            step("pair", { weight: 2 }),
            step("light 2"),
            step("test 1", { serial: true }),
            step("test 2", { serial: true }),
          ],
          { concurrency: 3, timeoutSeconds: 60 },
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust("10 seconds");
        const results = yield* Fiber.join(fiber);

        assert.deepStrictEqual(
          results.map((result) => result.outcome),
          ["pass", "pass", "pass", "pass", "pass", "pass"],
        );
        assert.strictEqual(maxActive, 3);
        // Lighter steps queued behind the heavy one never start ahead of it.
        assert.deepStrictEqual(startedAt, {
          "light 1": 0,
          heavy: 1,
          pair: 2,
          "light 2": 2,
          "test 1": 3,
          "test 2": 4,
        });
        assert.strictEqual(maxSerial, 1);
      }),
  );

  it.effect("interrupts a step at its timeout and reports TIMEOUT, apart from FAIL", () =>
    Effect.gen(function* () {
      let interrupted = false;
      const fiber = yield* runSteps(
        [
          {
            name: "hangs",
            run: Effect.never.pipe(
              Effect.onInterrupt(() => Effect.sync(() => (interrupted = true))),
            ),
          },
          { name: "fails", run: Effect.succeed({ ok: false, output: "error" }) },
          { name: "passes", run: Effect.succeed({ ok: true, output: "" }) },
        ],
        { concurrency: 3, timeoutSeconds: 10 },
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("9 seconds");
      assert.isFalse(interrupted);
      yield* TestClock.adjust("1 second");
      const results = yield* Fiber.join(fiber);

      assert.isTrue(interrupted);
      assert.deepStrictEqual(
        results.map(({ name, outcome, time }) => [name, outcome, time]),
        [
          ["hangs", "TIMEOUT", "killed after 10s"],
          ["fails", "FAIL", "0.0s"],
          ["passes", "pass", "0.0s"],
        ],
      );
    }),
  );

  it("splits node:test, serial apps/server, web browser, and unit vitest suites", () => {
    assert.deepStrictEqual(
      splitTests([
        "apps/server/src/ws.test.ts",
        "apps\\server\\src\\http.test.ts",
        "apps/web/src/components/ChatView.browser.test.tsx",
        "apps\\web\\src\\components\\Sidebar.shiftGuard.browser.test.ts",
        "apps/mobile/src/features/devices/device-stream.browser.test.ts",
        ".github/scripts/ci-changes.test.cjs",
        ".github\\scripts\\thread-transfer-report.test.cjs",
        "scripts/check-changed.test.ts",
      ]),
      {
        vitestTests: [
          "apps/mobile/src/features/devices/device-stream.browser.test.ts",
          "scripts/check-changed.test.ts",
        ],
        browserTests: [
          "apps/web/src/components/ChatView.browser.test.tsx",
          "apps\\web\\src\\components\\Sidebar.shiftGuard.browser.test.ts",
        ],
        serverTests: ["apps/server/src/ws.test.ts", "apps\\server\\src\\http.test.ts"],
        nodeTests: [
          ".github/scripts/ci-changes.test.cjs",
          ".github\\scripts\\thread-transfer-report.test.cjs",
        ],
      },
    );
  });

  it.effect("fails instead of returning an empty file list when git exits nonzero", () => {
    const spawner = (exitCode: number) =>
      ChildProcessSpawner.make(() =>
        Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
            exitStatus: Effect.succeed({
              _tag: "Exited",
              code: ChildProcessSpawner.ExitCode(exitCode),
            }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.encodeText(Stream.make(exitCode === 0 ? "a.ts\nb.ts\n" : "")),
            stderr: Stream.encodeText(
              Stream.make(exitCode === 0 ? "" : "fatal: index file corrupt"),
            ),
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        ),
      );
    return Effect.gen(function* () {
      const listed = yield* gitLines("/repo", ["ls-files"]).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner(0)),
      );
      assert.deepStrictEqual(listed, ["a.ts", "b.ts"]);
      const error = yield* gitLines("/repo", ["ls-files"]).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner(128)),
        Effect.flip,
      );
      assert.strictEqual(
        error,
        "check:changed: git ls-files exited with 128: fatal: index file corrupt",
      );
    });
  });
  it("opens the built desktop app only for startup, settlement, and sidebar changes", () => {
    const packages = readWorkspace();
    const launches = (file: string) => decide([file], packages, false).outputs.desktop_launch;
    for (const file of [
      "apps/server/src/orchestration-v2/ThreadSettlementService.ts",
      "apps/server/src/persistence/Migrations/054_ProjectionThreadsAutoSettleDisabledAt.ts",
      "apps/web/src/components/sidebar/SidebarThreadRow.tsx",
      "apps/desktop/src/backend/DesktopBackendManager.ts",
      "apps/desktop/src/electron/ElectronProtocol.ts",
      "packages/contracts/src/settings.ts",
      "scripts/fixtures/desktop-launch/statev2.sqlite",
    ]) {
      assert.isTrue(launches(file), file);
    }
    for (const file of [
      "apps/server/src/orchestration-v2/ThreadSettlementService.test.ts",
      "apps/web/src/components/chat/ChatView.tsx",
      "apps/desktop/src/updates/DesktopRemoteUpdates.ts",
      "packages/contracts/src/orchestration.ts",
    ]) {
      assert.isFalse(launches(file), file);
    }
    // A script-only change still builds the app it opens.
    assert.isTrue(decide(["scripts/smoke-desktop-app.ts"], packages, false).outputs.build);
  });
});

// Hooks export GIT_DIR and GIT_INDEX_FILE, and user config or the default
// ~/.config/git/ignore can ignore or sign fixture files.
// Git for Windows rejects the null device as a config path, so use an empty file.
const emptyConfigDir = NodeFS.mkdtempSync(
  NodePath.join(NodeOS.tmpdir(), "t3-check-changed-config-"),
);
const emptyConfig = NodePath.join(emptyConfigDir, "empty.gitconfig");
NodeFS.writeFileSync(emptyConfig, "");
afterAll(() => NodeFS.rmSync(emptyConfigDir, { recursive: true, force: true }));
const fixtureConfig = {
  "core.excludesFile": emptyConfig,
  "user.name": "Fixture",
  "user.email": "fixture@example.invalid",
};
const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !name.startsWith("GIT_") && name !== "PLAYBOOK_HOST_IPC_FACTOR",
    ),
  ),
  GIT_CONFIG_GLOBAL: emptyConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: String(Object.keys(fixtureConfig).length),
  ...Object.fromEntries(
    Object.entries(fixtureConfig).flatMap(([key, value], index) => [
      [`GIT_CONFIG_KEY_${index}`, key],
      [`GIT_CONFIG_VALUE_${index}`, value],
    ]),
  ),
};

// History A -> B -> C, with HEAD at C. Each remote's main points at A or B.
function fixture(remotes: Record<string, "A" | "B">) {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-check-changed-")),
  );
  const commits: Record<string, string> = {};
  try {
    const write = (file: string, content: string) => {
      const path = NodePath.join(root, file);
      NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
      NodeFS.writeFileSync(path, content);
    };
    const git = (...args: Array<string>) =>
      NodeChildProcess.execFileSync("git", args, { cwd: root, encoding: "utf8", env }).trim();
    git("init");
    for (const name of ["A", "B", "C"]) {
      write(`${name}.txt`, name);
      git("add", ".");
      git("commit", "-m", name);
      commits[name] = git("rev-parse", "HEAD");
    }
    for (const [remote, commit] of Object.entries(remotes)) {
      git("remote", "add", remote, NodePath.join(root, "missing"));
      git("update-ref", `refs/remotes/${remote}/main`, commits[commit]!);
    }
  } catch (error) {
    NodeFS.rmSync(root, { recursive: true, force: true });
    throw error;
  }
  return {
    commits,
    root,
    [Symbol.dispose]() {
      NodeFS.rmSync(root, { recursive: true, force: true });
    },
  };
}

const inFixture = <A, E>(effect: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return yield* effect.pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => spawner.spawn(ChildProcess.setEnv(command, env))),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.runPromise);
const compare = (root: string, ref: Option.Option<string>) => inFixture(comparisonBase(root, ref));

it.each(["upstream", "team/upstream"])(
  "compares against %s/main when the fork's origin/main lags it",
  async (remote) => {
    using project = fixture({ origin: "A", [remote]: "B" });
    const result = await compare(project.root, Option.none());
    assert.strictEqual(result.base, project.commits.B);
    assert.strictEqual(result.ref, remote + "/main");
  },
);

it("compares against an explicit ref instead of the closest remote main", async () => {
  using project = fixture({ origin: "A", upstream: "B" });
  const result = await compare(project.root, Option.some("origin/main"));
  assert.strictEqual(result.base, project.commits.A);
  assert.strictEqual(result.ref, "origin/main");
});

it("lists the ignored inputs that main's pathspecs list, without entering node_modules", async () => {
  using project = fixture({});
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: project.root, encoding: "utf8", env });
  const write = (file: string, content = "") => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(project.root, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(project.root, file), content);
  };
  write(".gitignore", "node_modules/\ndist/\n.generated/\n.env*\n*.gen.d.ts\nreplaced/\nskipped/");
  for (const file of ["replaced", "skipped"]) write(file);
  git("add", ".");
  git("commit", "-m", "files that directories replace");
  git("update-index", "--skip-worktree", "skipped");
  for (const file of ["replaced", "skipped"]) NodeFS.rmSync(NodePath.join(project.root, file));
  for (const file of [
    ".env.local",
    "src/types.gen.d.ts",
    "src/.generated/routes.ts",
    "dist/index.d.ts",
    "dist/node_modules/pkg/index.d.ts",
    "node_modules/pkg/index.d.ts",
    // A package folder left behind by a branch switch.
    "old/dist/a.d.ts",
    "old/node_modules/pkg/index.d.ts",
    "replaced/sub/a.d.ts",
    "skipped/a.d.ts",
  ])
    write(file);
  const command =
    "ls-files -o -i --exclude-standard -- :(glob)**/.generated/** :(glob)**/.astro/** :(glob)**/*.d.ts :(glob)**/.env* :(exclude,glob)**/node_modules/**";
  const old = git(...command.split(" "))
    .split("\n")
    .filter(Boolean)
    .sort();
  assert.includeMembers(old, ["old/dist/a.d.ts", "replaced/sub/a.d.ts", "skipped/a.d.ts"]);
  assert.deepStrictEqual(await inFixture(ignoredCheckInputs(project.root)), old);
  // Metro's outputs (written when it bundles or serves) never enter the key.
  write("apps/mobile/.generated/device-stream/index.js", "module.exports = 1;");
  write("apps/mobile/.generated/routes.ts", "export {};");
  const listed = await inFixture(ignoredCheckInputs(project.root));
  assert.notInclude(listed, "apps/mobile/.generated/device-stream/index.js");
  assert.include(listed, "apps/mobile/.generated/routes.ts");
});

// `boundSeconds` replaces both tier bounds in the fixture's copy, to drive a run over its bound.
function launcherFixture(options: { readonly boundSeconds?: number } = {}) {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3 checks & (fixture) ")),
  );
  const write = (file: string, content: string) => {
    const path = NodePath.join(root, file);
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(path, content);
  };
  for (const file of [
    "scripts/check-changed.ts",
    "scripts/check-changed-command.ts",
    "scripts/check-changed-git.ts",
    "scripts/check-changed-runner.ts",
    "scripts/check-changed-selection.ts",
    "scripts/check-changed-tiers.ts",
    "scripts/check-changed-timings.ts",
    "scripts/check-changed-typecheck.ts",
    "packages/playbook/src/hostIpcFactor.ts",
    ".github/scripts/ci-changes.cjs",
  ]) {
    const content = NodeFS.readFileSync(NodePath.join(import.meta.dirname, "..", file), "utf8");
    write(
      file,
      options.boundSeconds === undefined
        ? content
        : content.replace(/boundSeconds: \d+,/g, `boundSeconds: ${options.boundSeconds},`),
    );
  }
  write(".gitignore", "node_modules/\nrecords/\n");
  write("pnpm-workspace.yaml", "packages:\n  - packages/*\n");
  write("package.json", JSON.stringify({ type: "module" }));
  write("packages/example/package.json", JSON.stringify({ name: "example" }));
  write("packages/web/package.json", JSON.stringify({ name: "@t3tools/web" }));
  const source = "packages/example/space & (draft) %PATH% ! 研究.ts";
  write(source, "export const value = 1;\n");
  write(
    "node_modules/vite-plus/package.json",
    JSON.stringify({ type: "module", exports: { "./bin": "./cli.js" } }),
  );
  write(
    "node_modules/vite-plus/cli.js",
    `
    import fs from 'node:fs';
    import path from 'node:path';
    const args = process.argv.slice(2);
    fs.writeFileSync(path.join(process.env.RECORDS, process.pid + '.json'), JSON.stringify({ args, cwd: process.cwd() }));
    if (process.env.FORMAT_ADD_FILE && args[0] === 'fmt' && !args.includes('--check')) {
      const dest = path.join(process.cwd(), process.env.FORMAT_ADD_FILE);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, 'export const concurrent = 1;\\n');
    }
    if (process.env.FORMAT_REWRITE && args[0] === 'fmt' && !args.includes('--check')) {
      const target = args.at(-1);
      fs.writeFileSync(path.join(process.cwd(), target), fs.readFileSync(path.join(process.cwd(), target), 'utf8') + '// formatted\\n');
    }
    console.log('fixture stdout: ' + args[0]);
    console.error('fixture stderr: ' + args[0]);
    // A check that writes into a file check:changed reads.
    if (args[0] === process.env.WRITE_STEP) fs.writeFileSync('packages/example/written.d.ts', 'export {};');
    process.exit(args[0] === process.env.FAIL_STEP ? 23 : 0);
  `,
  );
  // Select the Windows launcher without changing the Effect runtime's host platform.
  write(
    "scripts/check-changed-runner.ts",
    NodeFS.readFileSync(
      NodePath.join(import.meta.dirname, "check-changed-runner.ts"),
      "utf8",
    ).replace("vitePlusCommand(args, platform)", 'vitePlusCommand(args, "win32")'),
  );
  for (const name of ["effect", "@effect/platform-node", "@t3tools/shared"]) {
    const dest = NodePath.join(root, "node_modules", name);
    NodeFS.mkdirSync(NodePath.dirname(dest), { recursive: true });
    NodeFS.symlinkSync(
      NodeFS.realpathSync(NodePath.join(import.meta.dirname, "node_modules", name)),
      dest,
      "junction",
    );
  }
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: root, stdio: "pipe", env });
  git("init");
  git("add", ".");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=",
    "commit",
    "-m",
    "fixture",
  );
  const records = NodePath.join(root, "records");
  NodeFS.mkdirSync(records);
  return {
    root,
    source,
    write,
    run(
      failStep = "",
      writeStep = "",
      extraEnv: Record<string, string> = {},
      extraArgs: ReadonlyArray<string> = [],
    ) {
      return NodeChildProcess.spawnSync(
        process.execPath,
        ["scripts/check-changed.ts", ...extraArgs, "HEAD"],
        {
          cwd: root,
          encoding: "utf8",
          env: {
            ...env,
            TEMP: NodeOS.tmpdir(),
            RECORDS: records,
            FAIL_STEP: failStep,
            WRITE_STEP: writeStep,
            ...extraEnv,
          },
        },
      );
    },
    calls: (): Array<{ args: Array<string>; cwd: string }> =>
      NodeFS.readdirSync(records).map((file) =>
        JSON.parse(NodeFS.readFileSync(NodePath.join(records, file), "utf8")),
      ),
    [Symbol.dispose]() {
      NodeFS.rmSync(root, { recursive: true, force: true });
    },
  };
}

it("invalidates cached checks for same-size tracked binary edits", () => {
  using project = launcherFixture();
  const run = () => {
    const result = project.run();
    expect(result.status, result.stdout + result.stderr).toBe(0);
    return result.stdout;
  };

  project.write(project.source, "a\0b");
  expect(run()).not.toContain("Nothing changed since the last passing run.");
  expect(run()).toContain("Nothing changed since the last passing run.");
  project.write(project.source, "a\0c");
  expect(run()).not.toContain("Nothing changed since the last passing run.");
});

it("checks changed source paths through the Windows launcher", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const calls = project.calls();
  expect(calls.find(({ args }) => args[0] === "exec")).toEqual({
    args: [
      "exec",
      "effect-tsgo",
      "vp",
      "lint",
      "--format=default",
      "--debug=timings",
      "--no-error-on-unmatched-pattern",
      "packages/example",
    ],
    cwd: project.root,
  });
  expect(calls.some(({ args }) => args[0] === "fmt" && args.includes(project.source))).toBe(true);
  expect(calls.some(({ args }) => args[0] === "install")).toBe(false);
  expect(result.stdout).toContain("fixture stdout: exec");
  expect(result.stdout).toContain("fixture stderr: exec");
  // PLAYBOOK §15: the output the playbook review reads names the tier and its bound.
  expect(result.stdout).toContain(
    "check:changed tier: Tier 2 (Tier 1 checks plus knip, a wider typecheck, the unused-patch install, or the tests beside the changed files), bound 180s wall time",
  );
  expect(result.stdout).toMatch(/\n {2}Tier 2 within bound: \d+\.\ds of 180s\n/);
  // A rerun on the same tree is a cached pass: it checks nothing and is bounded as Tier 1.
  const cached = project.run();
  expect(cached.status, cached.stdout + cached.stderr).toBe(0);
  expect(cached.stdout).toContain("Nothing changed since the last passing run.");
  expect(cached.stdout).toMatch(
    /This run:\ncheck:changed tier: Tier 1 .*bound 60s wall time\n {2}Tier 1 within bound: \d+\.\ds of 60s\n/,
  );
});

it("names Tier 1 for a change that only format checks", () => {
  using project = launcherFixture();
  project.write("docs/note.md", "# Note\n");
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toMatch(
    /check:changed: 1 files since [0-9a-f]+ \([^)]+\), concurrency \d+/,
  );
  expect(result.stdout).toContain(
    "check:changed tier: Tier 1 (format, lint, generated code, typecheck of up to 8 affected packages), bound 60s wall time",
  );
  expect(result.stdout).toMatch(/\n {2}Tier 1 within bound: \d+\.\ds of 60s\n/);
});

it("fails, uncached, when a passing run goes over its tier bound", () => {
  using project = launcherFixture({ boundSeconds: 0.001 });
  project.write(project.source, "export const value = 2;\n");
  // Keep the steps' own timeout off the tiny bound so they finish and pass.
  const result = project.run("", "", { CHECK_CHANGED_TIMEOUT: "60" });
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout).toContain("pass  check");
  expect(result.stdout).toMatch(
    /\n {2}FAIL {2}Tier 2 bound exceeded: the run took \d+\.\ds, not under its 0\.001s bound\. /,
  );
  expect(
    NodeFS.existsSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json")),
  ).toBe(false);
});

it("fails, uncached, when a check writes into a checked input during the run", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  const result = project.run("", "exec");
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout).toContain("pass  check");
  expect(result.stdout).toContain(
    "  FAIL  checked inputs changed during the run: packages/example/written.d.ts. ",
  );
  expect(
    NodeFS.existsSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json")),
  ).toBe(false);
});

it("checks an Astro component and runs knip when only it changed", () => {
  using project = launcherFixture();
  const page = "packages/example/Page.astro";
  project.write(page, "---\nconst title = 1;\n---\n<h1>{title}</h1>\n");
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const calls = project.calls();
  expect(calls.find(({ args }) => args[0] === "exec")?.args).toEqual([
    "exec",
    "effect-tsgo",
    "vp",
    "lint",
    "--format=default",
    "--debug=timings",
    "--no-error-on-unmatched-pattern",
    "packages/example",
  ]);
  expect(calls.map(({ args }) => args)).toContainEqual(["run", "knip:check"]);
});

it.each(["install", "exec"])("reports a failing %s step with its output", (step) => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  project.write(
    "packages/example/package.json",
    JSON.stringify({ name: "example", version: "1.0.1" }),
  );
  const result = project.run(step);
  expect(result.status, result.stdout + result.stderr).toBe(1);
  const install = project.calls().find(({ args }) => args[0] === "install");
  expect(install?.args, result.stdout + result.stderr).toEqual([
    "install",
    "--lockfile-only",
    "--ignore-scripts",
  ]);
  expect(install?.cwd).not.toBe(project.root);
  expect(result.stdout + result.stderr).toContain(`fixture stdout: ${step}`);
  expect(result.stdout + result.stderr).toContain(`fixture stderr: ${step}`);
  expect(result.stdout).toContain(step === "install" ? "FAIL  unused patches" : "FAIL  check");
  if (step === "exec") expect(result.stdout).toContain("pass  unused patches");
  expect(
    NodeFS.existsSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json")),
  ).toBe(false);
});

it("--format formats changed files before running checks and caches the post-format state", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");

  const formatted = project.run("", "", { FORMAT_REWRITE: "1" }, ["--format"]);
  expect(formatted.status, formatted.stdout + formatted.stderr).toBe(0);
  const fmtCalls = project.calls().filter(({ args }) => args[0] === "fmt");
  expect(fmtCalls.map(({ args }) => args)).toContainEqual([
    "fmt",
    "--no-error-on-unmatched-pattern",
    project.source,
  ]);
  expect(fmtCalls.map(({ args }) => args)).toContainEqual([
    "fmt",
    "--check",
    "--no-error-on-unmatched-pattern",
    project.source,
  ]);
  expect(formatted.stdout).toContain("pass  format");
  expect(NodeFS.readFileSync(NodePath.join(project.root, project.source), "utf8")).toContain(
    "// formatted",
  );

  // Subsequent run hits the cache written for the formatted file.
  const second = project.run("", "", {}, ["--format"]);
  expect(second.status, second.stdout + second.stderr).toBe(0);
  expect(second.stdout).toContain("Nothing changed since the last passing run.");
});

it("--format rebuilds the check plan after formatting so concurrent edits are checked before caching", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  const added = "packages/example/added-during-format.ts";

  const result = project.run("", "", { FORMAT_ADD_FILE: added }, ["--format"]);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const checkFmtCall = project
    .calls()
    .find(({ args }) => args[0] === "fmt" && args.includes("--check"));
  expect(checkFmtCall?.args).toContain(added);
});

it("fails closed when PLAYBOOK_HOST_IPC_FACTOR is out of range", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");

  const result = project.run("", "", { PLAYBOOK_HOST_IPC_FACTOR: "0" });
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stderr).toContain("PLAYBOOK_HOST_IPC_FACTOR '0'");
  expect(project.calls()).toEqual([]);
});

it("reports raw and IPC-normalized durations when PLAYBOOK_HOST_IPC_FACTOR is set", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");

  const result = project.run("", "", { PLAYBOOK_HOST_IPC_FACTOR: "0.5" });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain("host IPC factor 0.5x");
  expect(result.stdout).toMatch(/pass {2}check {2}\d+\.\ds \(\d+\.\ds normalized\)/);
  expect(result.stdout).toMatch(
    /\n {2}Tier 2 within bound: \d+\.\ds normalized \(\d+\.\ds raw × 0\.5\) of 180s\n/,
  );
});
