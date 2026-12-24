// Step scheduler, Vite+ process runner, and unused-patch check for scripts/check-changed.ts.
import { directoryCandidateNames } from "@t3tools/shared/directoryEntries";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { vitePlusCommand } from "./check-changed-command.ts";

const GiB = 1024 ** 3;

// A typecheck or test step can take several cores and gigabytes of memory, so
// allow one step per two cores and per 3 GiB of available memory.
export const defaultConcurrency = (cores: number, availableBytes: number) =>
  Math.max(1, Math.min(Math.floor(cores / 2), Math.floor(availableBytes / (3 * GiB))));

// Reserve one slot for concurrent tests when the budget allows it so typecheck
// overlaps with the test suite instead of acting as a full-width barrier.
export const typecheckWorkerBudget = (
  concurrency: number,
  affectedCount: number,
  hasConcurrentTests: boolean,
) =>
  Math.min(
    Math.max(1, concurrency - (hasConcurrentTests && concurrency > 1 ? 1 : 0)),
    affectedCount,
  );

export const browserTestWorkerBudget = (concurrency: number) =>
  Math.max(1, Math.min(4, concurrency));

export const unitTestWorkerBudget = (concurrency: number) => Math.max(2, concurrency * 2);

export const largeBrowserSuiteThreshold = 20;

export const browserTestRetries = (browserFileCount: number) =>
  browserFileCount >= largeBrowserSuiteThreshold ? 1 : 0;

export type Outcome = "pass" | "FAIL" | "TIMEOUT";

export interface StepResult {
  readonly ok: boolean;
  readonly output: string;
}

export interface Step<R> {
  readonly name: string;
  readonly run: Effect.Effect<StepResult, never, R>;
  // Budget slots the step holds: one per worker it runs in parallel.
  readonly weight?: number;
  // Vitest runs started together race to rebuild node_modules/.vitest-cache (ENOTEMPTY).
  readonly serial?: boolean;
  readonly formatOutput?: (output: string, elapsedSeconds: number) => string;
}

export type VpRunner = (
  args: ReadonlyArray<string>,
  cwd?: string,
) => Effect.Effect<StepResult, never, never>;

// Interrupting a step at its timeout closes the scopes of the processes it
// spawned, which kills each one's process group.
export const runSteps = Effect.fn("checkChanged.runSteps")(function* <R>(
  steps: ReadonlyArray<Step<R>>,
  options: {
    readonly concurrency: number;
    readonly timeoutSeconds: number;
    readonly ipcFactor?: number;
  },
) {
  const ipcFactor = options.ipcFactor ?? 1;
  const budget = yield* Semaphore.make(options.concurrency);
  // Steps claim budget one at a time, in order: Semaphore lets a light request
  // take free slots ahead of a waiting heavier one, which would delay typecheck.
  const admission = yield* Semaphore.make(1);
  const serial = yield* Semaphore.make(1);
  return yield* Effect.forEach(
    steps,
    (step) => {
      const timed = Effect.gen(function* () {
        const started = yield* Clock.currentTimeMillis;
        const result = yield* Effect.timeoutOption(step.run, `${options.timeoutSeconds} seconds`);
        const seconds = ((yield* Clock.currentTimeMillis) - started) / 1000;
        const outcome: Outcome = Option.match(result, {
          onNone: () => "TIMEOUT",
          onSome: ({ ok }) => (ok ? "pass" : "FAIL"),
        });
        const time =
          outcome === "TIMEOUT"
            ? `killed after ${options.timeoutSeconds}s`
            : ipcFactor === 1
              ? `${seconds.toFixed(1)}s`
              : `${seconds.toFixed(1)}s (${(seconds * ipcFactor).toFixed(1)}s normalized)`;
        yield* Console.log(`\n> vp ${step.name}  ${outcome}  ${time}`);
        const rawOutput = Option.getOrUndefined(result)?.output;
        const formatted =
          rawOutput !== undefined && step.formatOutput !== undefined
            ? step.formatOutput(rawOutput, seconds)
            : rawOutput;
        const output = formatted?.trimEnd();
        if (output) yield* Console.log(output);
        return { name: step.name, outcome, time };
      });
      const slots = Math.min(step.weight ?? 1, options.concurrency);
      const limited = Effect.acquireUseRelease(
        admission.withPermit(budget.take(slots)),
        () => timed,
        () => budget.release(slots),
      );
      return step.serial ? serial.withPermit(limited) : limited;
    },
    { concurrency: "unbounded" },
  );
});

export const makeVpRunner = Effect.fn("checkChanged.makeVpRunner")(function* (
  root: string,
  platform: NodeJS.Platform,
): Effect.fn.Return<VpRunner, never, ChildProcessSpawner.ChildProcessSpawner> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // Output is piped, so keep the colors a terminal would get.
  const env = process.stdout.isTTY ? { FORCE_COLOR: "1" } : {};
  return (args: ReadonlyArray<string>, cwd = root) =>
    Effect.scoped(
      Effect.gen(function* () {
        const [command, commandArgs] = vitePlusCommand(args, platform);
        const handle = yield* spawner.spawn(
          ChildProcess.make(command, commandArgs, {
            cwd,
            env,
            extendEnv: true,
            forceKillAfter: "5 seconds",
          }),
        );
        const [output, exitCode] = yield* Effect.all(
          [Stream.mkString(Stream.decodeText(handle.all)), handle.exitCode],
          { concurrency: 2 },
        );
        return { ok: exitCode === 0, output };
      }),
    ).pipe(Effect.catch((error) => Effect.succeed({ ok: false, output: error.message })));
});

// Resolve without the lockfile in a temp copy to preserve the working tree and lockfile.
// Copy mobile modules too: they are file: dependencies, not workspace packages.
// Cached registry metadata limits this to patches stranded by local changes, not registry drift.
export const checkUnusedPatches = (
  root: string,
  packages: ReadonlyArray<{ readonly dir: string }>,
  vp: VpRunner,
): Effect.Effect<StepResult, never, FileSystem.FileSystem | Path.Path> =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const inRoot = (file: string) => path.join(root, file);
      const temp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-patch-check-" });
      const copy = Effect.fnUntraced(function* (relative: string) {
        const dest = path.join(temp, relative);
        yield* fs.makeDirectory(path.dirname(dest), { recursive: true });
        yield* fs.copy(inRoot(relative), dest);
      });
      yield* copy("package.json");
      yield* copy("pnpm-workspace.yaml");
      for (const pkg of packages) yield* copy(`${pkg.dir}/package.json`);
      const modulesDir = "apps/mobile/modules";
      if (yield* fs.exists(inRoot(modulesDir))) {
        for (const entry of directoryCandidateNames(
          yield* fs.readDirectoryEntries(inRoot(modulesDir)),
        )) {
          const manifest = `${modulesDir}/${entry}/package.json`;
          if (yield* fs.exists(inRoot(manifest))) yield* copy(manifest);
        }
      }
      for (const extra of ["apps/mobile/deps", "apps/web/deps", "patches", ".pnpmfile.cjs"]) {
        if (yield* fs.exists(inRoot(extra))) yield* copy(extra);
      }
      const result = yield* vp(["install", "--lockfile-only", "--ignore-scripts"], temp);
      if (result.ok || !result.output.includes("ERR_PNPM_UNUSED_PATCH")) return result;
      return {
        ok: false,
        output:
          `${result.output}\nUnused dependency patches: remove each patch named above from ` +
          "patchedDependencies in pnpm-workspace.yaml and from patches/, " +
          "update it to the version the install resolves, " +
          "or pin the dependency that pulls it in to the patched version.",
      };
    }),
  ).pipe(Effect.catch((error) => Effect.succeed({ ok: false, output: error.message })));
