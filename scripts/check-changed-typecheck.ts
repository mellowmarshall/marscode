// check:changed's typecheck, one Vite+ task per package so each package's wall time is measured
// (Vite+ prints only a stage total). Over 30 s, the step prints them slowest first (PLAYBOOK §14.3),
// failed or not. Each package still hits or fills its own Vite+ cache entry.
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";

export const typecheckBreakdownSeconds = 30;

export interface PackageTypecheck {
  readonly name: string;
  readonly ok: boolean;
  readonly seconds: number;
}

export const formatBreakdown = (
  results: ReadonlyArray<PackageTypecheck>,
  elapsedSeconds?: number,
  ipcFactor = 1,
) =>
  [
    ipcFactor === 1 || elapsedSeconds === undefined
      ? `typecheck per-package wall time (over ${typecheckBreakdownSeconds}s; slowest first):`
      : `typecheck per-package wall time (over ${typecheckBreakdownSeconds}s IPC-weighted; ${elapsedSeconds.toFixed(1)}s raw, ${(elapsedSeconds * ipcFactor).toFixed(1)}s normalized, IPC ${ipcFactor}x; slowest first):`,
    ...results
      .toSorted((a, b) => b.seconds - a.seconds)
      .map(
        (result) =>
          `  ${result.seconds.toFixed(1).padStart(6)}s  ${result.name}${result.ok ? "" : "  FAIL"}`,
      ),
  ].join("\n");

export const typecheckEach = Effect.fn("checkChanged.typecheckEach")(function* <R>(
  vp: (
    args: ReadonlyArray<string>,
  ) => Effect.Effect<{ readonly ok: boolean; readonly output: string }, never, R>,
  packages: ReadonlyArray<string>,
  workers: number,
  ipcFactor = 1,
) {
  const started = yield* Clock.currentTimeMillis;
  const finished: Array<PackageTypecheck> = [];
  // Each running package's start time, so an interruption can name how long each has run.
  const running = new Map<string, number>();
  const results = yield* Effect.forEach(
    packages,
    (name) =>
      Effect.gen(function* () {
        const packageStarted = yield* Clock.currentTimeMillis;
        running.set(name, packageStarted);
        const result = yield* vp(["run", "--cache", "--filter", name, "typecheck"]);
        const seconds = ((yield* Clock.currentTimeMillis) - packageStarted) / 1000;
        running.delete(name);
        finished.push({ name, ok: result.ok, seconds });
        return { name, ok: result.ok, seconds, output: result.output.trimEnd() };
      }),
    { concurrency: workers },
  ).pipe(
    // The step timeout drops the step's output, so name the stalled packages and the finished
    // packages' times before the processes are killed.
    Effect.onInterrupt(() =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const stalled = [...running].map(([name, since]) => ({
          name,
          ok: false,
          seconds: (now - since) / 1000,
        }));
        yield* Console.log(
          `typecheck interrupted; still running: ${stalled.map((pkg) => pkg.name).join(", ") || "none"} (marked FAIL)\n` +
            formatBreakdown([...finished, ...stalled]),
        );
      }),
    ),
  );
  const seconds = ((yield* Clock.currentTimeMillis) - started) / 1000;
  const output = results
    .map((result) => result.output)
    .filter(Boolean)
    .join("\n");
  return {
    ok: results.every((result) => result.ok),
    output:
      seconds * ipcFactor > typecheckBreakdownSeconds
        ? `${output}\n${formatBreakdown(results, seconds, ipcFactor)}`
        : output,
  };
});
