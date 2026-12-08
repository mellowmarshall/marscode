// @effect-diagnostics nodeBuiltinImport:off - sizes the budget with node:os.
// Runs CI's fast checks for this branch's changes: format and lint of the
// changed files, knip, generated GraphQL operations, typecheck of the affected
// packages and their dependents, the test files beside the changed files, and
// the cross-file checks those miss (agent context budget, React Compiler
// coverage of the changed client files).
// A dependency change also gets the unused-patch install check. CI still
// runs the full test suites and the jobs listed in the summary.
//
//   vp run check:changed                  compare against the closest merge base with any remote main
//   vp run check:changed <ref>            compare against the merge base with <ref>
//   vp run check:changed --concurrency 1  run the steps one at a time
//
// Uncommitted and untracked files count. Affected packages come from
// .github/scripts/ci-changes.cjs, the same mapping CI uses to gate its jobs.
// The steps run side by side within a budget derived from the machine's cores
// and available memory, and each prints its output when it finishes. A step
// running past the timeout is killed with its process group and reported as
// TIMEOUT. A rerun on exactly the files of the last passing run prints that
// run's summary.
import * as NodeOS from "node:os";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { Argument, Command, Flag } from "effect/cli";

import { decide, readWorkspace } from "../.github/scripts/ci-changes.cjs";
import {
  comparisonBase,
  computeInputKey,
  listChangedFiles,
  listUntrackedFiles,
  readCacheEntry,
  writeCacheEntry,
} from "./check-changed-git.ts";
import {
  browserTestRetries,
  browserTestWorkerBudget,
  checkUnusedPatches,
  defaultConcurrency,
  largeBrowserSuiteThreshold,
  makeVpRunner,
  runSteps,
  typecheckWorkerBudget,
  unitTestWorkerBudget,
  type Step,
} from "./check-changed-runner.ts";
import {
  CODE,
  collectAffectedTests,
  selectCompilerApps,
  selectGraphqlPackages,
  shouldRunKnip,
  shouldRunPatchCheck,
  splitTests,
} from "./check-changed-selection.ts";
import {
  boundVerdict,
  changedInputs,
  defaultStepTimeoutSeconds,
  driftLine,
  runVerdict,
  selectTier,
  tierLine,
  tiers,
} from "./check-changed-tiers.ts";
import { typecheckEach } from "./check-changed-typecheck.ts";

// A flag wins over its environment variable; either must be a positive integer.
const override = Effect.fn("checkChanged.override")(function* (
  flagName: string,
  flag: Option.Option<number>,
  envName: string,
) {
  const [name, value] = Option.isSome(flag)
    ? [`--${flagName}`, flag]
    : [envName, yield* Config.option(Config.Int(envName))];
  if (Option.isSome(value) && value.value < 1) {
    return yield* Effect.fail(`check:changed: ${name} must be a positive integer.`);
  }
  return value;
});

const checkChanged = Effect.fn("checkChanged")(function* (input: {
  readonly ref: Option.Option<string>;
  readonly concurrency: Option.Option<number>;
  readonly timeout: Option.Option<number>;
}) {
  // The tier bound covers the whole run, from here to the final input check.
  const started = yield* Clock.currentTimeMillis;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* path.fromFileUrl(new URL("..", import.meta.url));
  const inRoot = (file: string) => path.join(root, file);

  // macOS counts its file cache as used, so available memory there would
  // starve a large Mac. Elsewhere availableMemory() honors a cgroup limit.
  const platform = yield* HostProcess.Platform;
  const concurrency = Option.getOrElse(
    yield* override("concurrency", input.concurrency, "CHECK_CHANGED_CONCURRENCY"),
    () =>
      defaultConcurrency(
        NodeOS.availableParallelism(),
        platform === "darwin" ? NodeOS.totalmem() : process.availableMemory(),
      ),
  );
  const timeout = yield* override("timeout", input.timeout, "CHECK_CHANGED_TIMEOUT");

  const { ref, base } = yield* comparisonBase(root, input.ref);
  const ci = Option.getOrElse(yield* Config.option(Config.String("CI")), () => "");
  // Per input, its own digest too, so a key that changed during a run can name what changed.
  const inputDigests = new Map<string, string>();
  const inputKey = computeInputKey({ root, base, ci, inputDigests });
  let key = yield* inputKey;
  // A run that checks nothing (a cached pass, or no changes) is Tier 1 and still meets its bound.
  const checkedNothing = Effect.gen(function* () {
    const elapsedSeconds = ((yield* Clock.currentTimeMillis) - started) / 1000;
    const bound = boundVerdict(tiers.static, elapsedSeconds);
    yield* Console.log(`${tierLine(tiers.static)}\n${bound.line}`);
    return bound.ok;
  });
  const cachePath = inRoot("node_modules/.cache/check-changed.json");
  const cached = yield* readCacheEntry(cachePath);
  if (Option.isSome(cached) && cached.value.key === key) {
    // Accept the cached pass only if the tree still matches it; otherwise run on the new tree.
    const rechecked = yield* inputKey;
    if (rechecked === key) {
      yield* Console.log("Nothing changed since the last passing run.\n");
      for (const line of cached.value.summary) yield* Console.log(line);
      yield* Console.log("\nThis run:");
      return yield* checkedNothing;
    }
    key = rechecked;
  }
  // List the files after the key: a file added between the two is checked but not in the key,
  // so the recheck after the run sees it, rather than a key covering a file no check saw.
  const files = [
    ...new Set([...(yield* listChangedFiles(root, base)), ...(yield* listUntrackedFiles(root))]),
  ].sort();

  if (files.length === 0) {
    // Every passing exit compares the key: a file moving between the two queries lists nothing.
    const before = new Map(inputDigests);
    if ((yield* inputKey) !== key) {
      yield* Console.log(driftLine(changedInputs(before, inputDigests)));
      return false;
    }
    yield* Console.log(`check:changed: no changes since ${base.slice(0, 12)} (${ref}).`);
    return yield* checkedNothing;
  }
  yield* Console.log(
    `check:changed: ${files.length} files since ${base.slice(0, 12)} (${ref}), concurrency ${concurrency}`,
  );

  const present = yield* Effect.filter(files, (file) => fs.exists(inRoot(file)));
  const code = present.filter((file) => CODE.test(file));
  const packages = readWorkspace();
  const { affected, outputs } = decide(files, packages, false);

  const tests = yield* collectAffectedTests({ root, files, code, affected });
  const { vitestTests, browserTests, serverTests, nodeTests } = splitTests(tests);
  const compilerApps = selectCompilerApps(files, present, tests);
  const runKnip = shouldRunKnip(files, (file) => path.basename(file));
  const runPatchCheck = shouldRunPatchCheck(files, (file) => path.basename(file));
  const graphql = selectGraphqlPackages(files);

  const vp = yield* makeVpRunner(root, platform);
  const totalTestFiles =
    vitestTests.length + browserTests.length + serverTests.length + nodeTests.length;
  const hasTests = totalTestFiles > 0 || compilerApps.length > 0;
  const largeBrowserBatch = browserTests.length >= largeBrowserSuiteThreshold;
  const hasConcurrentTests =
    vitestTests.length > 0 ||
    serverTests.length > 0 ||
    nodeTests.length > 0 ||
    compilerApps.length > 0 ||
    (browserTests.length > 0 && !largeBrowserBatch);
  const typecheckWorkers = typecheckWorkerBudget(concurrency, affected.length, hasConcurrentTests);
  const unitWorkers = unitTestWorkerBudget(concurrency);
  const browserWorkers = browserTestWorkerBudget(concurrency);
  const browserRetries = browserTestRetries(browserTests.length);
  const command = (name: string, args: ReadonlyArray<string>) => ({ name, run: vp(args) });
  const compilerFiles = compilerApps.reduce((count, app) => count + app.names.length, 0);
  const browserStep: ReadonlyArray<Step<FileSystem.FileSystem | Path.Path>> =
    browserTests.length > 0
      ? [
          {
            ...command(
              vitestTests.length > 0 || serverTests.length > 0
                ? `browser test (${browserTests.length} files)`
                : `test (${browserTests.length} files)`,
              [
                "test",
                "run",
                "--passWithNoTests",
                "--maxWorkers",
                String(browserWorkers),
                ...(browserRetries > 0 ? ["--retry", String(browserRetries)] : []),
                ...browserTests,
              ],
            ),
            serial: true,
            ...(largeBrowserBatch ? { weight: concurrency } : {}),
          },
        ]
      : [];

  const steps: Array<Step<FileSystem.FileSystem | Path.Path>> = [
    ...(present.length > 0
      ? [command("format", ["fmt", "--check", "--no-error-on-unmatched-pattern", ...present])]
      : []),
    ...(code.length > 0
      ? [command("lint", ["lint", "--no-error-on-unmatched-pattern", ...code])]
      : []),
    // Start unit tests ahead of knip/typecheck to overlap on concurrent hosts.
    // apps/server (fileParallelism: false) and browser tests run in their own Vitest steps.
    ...(vitestTests.length > 0
      ? [
          {
            ...command(`test (${vitestTests.length} files)`, [
              "test",
              "run",
              "--passWithNoTests",
              "--maxWorkers",
              String(unitWorkers),
              ...vitestTests,
            ]),
            serial: true,
          },
        ]
      : []),
    ...(!largeBrowserBatch ? browserStep : []),
    ...(serverTests.length > 0
      ? [
          {
            ...command(
              vitestTests.length > 0 || browserTests.length > 0
                ? `server test (${serverTests.length} files)`
                : `test (${serverTests.length} files)`,
              ["test", "run", "--passWithNoTests", ...serverTests],
            ),
            serial: true,
          },
        ]
      : []),
    ...(runPatchCheck
      ? [{ name: "unused patches", run: checkUnusedPatches(root, packages, vp) }]
      : []),
    ...(runKnip ? [command("knip", ["run", "knip:check"])] : []),
    ...graphql.map((dir) =>
      command(`graphql (${dir})`, ["run", "--filter", `./${dir}`, "generate", "--check"]),
    ),
    ...(affected.length > 0
      ? [
          {
            // `effect-tsgo tsrs --noEmit` writes nothing another package reads, so packages run
            // side by side without dependency order.
            name: `typecheck (${affected.length} packages)`,
            run: typecheckEach(vp, affected, typecheckWorkers),
            weight: typecheckWorkers,
          },
        ]
      : []),
    ...(nodeTests.length > 0
      ? [
          command(`node --test (${nodeTests.length} files)`, [
            "exec",
            "node",
            "--test",
            ...nodeTests,
          ]),
        ]
      : []),
    ...(largeBrowserBatch ? browserStep : []),
    ...(compilerApps.length > 0
      ? [
          {
            ...command(`react compiler (${compilerFiles} files)`, [
              "test",
              "run",
              ...compilerApps.map((app) => app.test),
              "-t",
              compilerApps.flatMap((app) => app.pattern).join("|"),
            ]),
            serial: true,
          },
        ]
      : []),
  ];

  const tier = selectTier({
    knip: runKnip,
    tests: hasTests,
    patchCheck: runPatchCheck,
    typecheckPackages: affected.length,
    testFiles: totalTestFiles,
  });
  const timeoutSeconds = Option.getOrElse(timeout, () => defaultStepTimeoutSeconds(tier));
  yield* Console.log(tierLine(tier));
  const results = yield* runSteps(steps, { concurrency, timeoutSeconds });

  const summary = ["check:changed summary", `  ${tierLine(tier)}`];
  for (const result of results) {
    summary.push(`  ${result.outcome}  ${result.name}  ${result.time}`);
  }
  if (results.some((result) => result.outcome === "TIMEOUT")) {
    summary.push(
      `  TIMEOUT: ran past ${timeoutSeconds}s and was killed; this is not a check failure. ` +
        "Raise --timeout or lower --concurrency.",
    );
  }
  const ciOnly = Object.entries({
    "full test suites": outputs.test || outputs.test_web || outputs.test_server,
    build: outputs.build,
    rust: outputs.rust,
    "mobile native lint": outputs.mobile_native,
    "release smoke": outputs.release_smoke,
  }).flatMap(([job, runs]) => (runs ? [job] : []));
  if (ciOnly.length > 0) summary.push(`  CI also runs: ${ciOnly.join(", ")}`);
  if (!runPatchCheck) summary.push("  unused patch check skipped: no dependency files changed");
  if (!runKnip) summary.push("  knip skipped: no code or manifest changed");

  const passed = results.every((result) => result.outcome === "pass");
  // A check that writes into its own inputs makes the key describe a tree no check saw.
  const before = new Map(inputDigests);
  const changed =
    passed && (yield* inputKey) !== key ? changedInputs(before, inputDigests) : undefined;
  const elapsedSeconds = ((yield* Clock.currentTimeMillis) - started) / 1000;
  const verdict = runVerdict({ tier, passed, elapsedSeconds, changed });
  summary.push(...verdict.lines);
  yield* Console.log(`\n${summary.join("\n")}`);
  if (!verdict.ok) return false;
  yield* writeCacheEntry(cachePath, { key, summary });
  return true;
});

export const checkChangedCommand = Command.make(
  "check-changed",
  {
    ref: Argument.String("ref").pipe(
      Argument.withDescription("Compare against the merge base with this ref."),
      Argument.optional,
    ),
    concurrency: Flag.Int("concurrency").pipe(
      Flag.withDescription(
        "Budget of parallel steps and typecheck workers; also CHECK_CHANGED_CONCURRENCY. Defaults to one per two cores and per 3 GiB of available memory.",
      ),
      Flag.optional,
    ),
    timeout: Flag.Int("timeout").pipe(
      Flag.withDescription(
        "Seconds before a step is killed; also CHECK_CHANGED_TIMEOUT. Defaults to twice the tier's bound.",
      ),
      Flag.optional,
    ),
  },
  (input) =>
    checkChanged(input).pipe(
      Effect.catch((message) => Console.error(message).pipe(Effect.as(false))),
      // exitCode, not a failed exit: runMain calls process.exit() on failure, and
      // piped stdout is asynchronous on macOS, so it would cut off step output.
      Effect.flatMap((ok) =>
        Effect.sync(() => {
          if (!ok) process.exitCode = 1;
        }),
      ),
    ),
).pipe(Command.withDescription("Run CI's fast checks for this branch's changes."));

if (import.meta.main) {
  Command.run(checkChangedCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
