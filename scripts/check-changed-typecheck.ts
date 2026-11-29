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

export const formatBreakdown = (results: ReadonlyArray<PackageTypecheck>) =>
  [
    `typecheck per-package wall time (over ${typecheckBreakdownSeconds}s; slowest first):`,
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
) {
  const started = yield* Clock.currentTimeMillis;
  const finished: Array<PackageTypecheck> = [];
  const running = new Set<string>();
  const results = yield* Effect.forEach(
    packages,
    (name) =>
      Effect.gen(function* () {
        running.add(name);
        const packageStarted = yield* Clock.currentTimeMillis;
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
      Console.log(
        `typecheck interrupted; still running: ${[...running].join(", ") || "none"}\n` +
          formatBreakdown(finished),
      ),
    ),
  );
  const seconds = ((yield* Clock.currentTimeMillis) - started) / 1000;
  const output = results
    .map((result) => result.output)
    .filter(Boolean)
    .join("\n");
  return {
    ok: results.every((result) => result.ok),
    output: seconds > typecheckBreakdownSeconds ? `${output}\n${formatBreakdown(results)}` : output,
  };
});
