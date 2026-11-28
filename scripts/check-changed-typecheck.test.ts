import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import {
  parseCacheHitDirs,
  parseTaskSeconds,
  withTypecheckBreakdown,
} from "./check-changed-typecheck.ts";

// Vite+ 1.8 output, trimmed: a run's task headers, then `vp run -v`'s task details.
const runOutput = [
  "~/packages/contracts$ effect-tsgo tsrs --noEmit",
  "src/vcs.ts(90,62): suggestion TS377141: Add a brand.",
  "~/packages/shared$ effect-tsgo tsrs --noEmit \u001b[2m◉ cache hit, replaying\u001b[0m",
  "~/apps/server$ effect-tsgo tsrs --noEmit",
].join("\n");
const verboseOutput = [
  "Statistics:   3 tasks • 3 cache hits • 0 cache misses",
  "Task Details:",
  "  [1] @t3tools/contracts#typecheck: ~/packages/contracts$ effect-tsgo tsrs --noEmit ✓",
  "      → Cache hit - output replayed - 4.10s saved",
  "  ·······················································",
  "  [2] @t3tools/shared#typecheck: ~/packages/shared$ effect-tsgo tsrs --noEmit ✓",
  "      → Cache hit - output replayed - 9.50s saved",
  "  [3] t3#typecheck: ~/apps/server$ effect-tsgo tsrs --noEmit ✓",
  "      → Cache hit - output replayed - 41.25s saved",
  "  [4] @t3tools/hygiene#typecheck: ~/packages/hygiene$ effect-tsgo tsrs --noEmit ✓",
  "      → Cache hit - output replayed - 732ms saved",
  "  [5] @t3tools/web#typecheck: ~/apps/web$ effect-tsgo tsrs --noEmit ✓",
  "      → Cache hit - output replayed - 1m 5.5s saved",
  "  [6] @t3tools/ssh#typecheck: ~/packages/ssh$ effect-tsgo tsrs --noEmit ✓",
  "      → Cache miss: no previous cache entry found",
].join("\n");

describe("check:changed typecheck breakdown", () => {
  it("reads per-task seconds from a cached -v replay and the run's cache hits", () => {
    assert.deepStrictEqual(parseTaskSeconds(verboseOutput), [
      { name: "@t3tools/contracts", dir: "packages/contracts", seconds: 4.1 },
      { name: "@t3tools/shared", dir: "packages/shared", seconds: 9.5 },
      { name: "t3", dir: "apps/server", seconds: 41.25 },
      { name: "@t3tools/hygiene", dir: "packages/hygiene", seconds: 0.732 },
      { name: "@t3tools/web", dir: "apps/web", seconds: 65.5 },
      { name: "@t3tools/ssh", dir: "packages/ssh", seconds: undefined },
    ]);
    assert.deepStrictEqual([...parseCacheHitDirs(runOutput)], ["packages/shared"]);
  });

  it.effect(
    "prints per-package typecheck times, slowest first, when typecheck passes over 30s",
    () =>
      Effect.gen(function* () {
        const calls: Array<ReadonlyArray<string>> = [];
        const vp = (args: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            calls.push(args);
            yield* Effect.sleep(args.includes("-v") ? "2 seconds" : "31 seconds");
            return { ok: true, output: args.includes("-v") ? verboseOutput : runOutput };
          });
        const runArgs = ["--cache", "--parallel", "--filter", "t3", "typecheck"];
        const fiber = yield* withTypecheckBreakdown(vp, runArgs).pipe(Effect.forkChild);
        yield* TestClock.adjust("33 seconds");
        const result = yield* Fiber.join(fiber);

        assert.deepStrictEqual(calls, [
          ["run", ...runArgs],
          ["run", "-v", ...runArgs],
        ]);
        assert.isTrue(result.ok);
        assert.strictEqual(
          result.output,
          `${runOutput}\n` +
            "typecheck per-package wall time (over 30s; slowest first):\n" +
            "    65.5s  @t3tools/web\n" +
            "    41.3s  t3\n" +
            "     4.1s  @t3tools/contracts\n" +
            "     0.7s  @t3tools/hygiene\n" +
            "       ?   @t3tools/ssh: not cached, no time recorded\n" +
            "  1 packages replayed from cache\n" +
            "  (reading these times took 2.0s, counted in the step time)",
        );
      }),
  );

  it.effect("adds no breakdown to a typecheck within 30s, and none to a failed one", () =>
    Effect.gen(function* () {
      let replays = 0;
      const vp = (seconds: number, ok: boolean) => (args: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          if (args.includes("-v")) replays++;
          yield* Effect.sleep(`${seconds} seconds`);
          return { ok, output: "out" };
        });
      const fast = yield* withTypecheckBreakdown(vp(30, true), ["typecheck"]).pipe(
        Effect.forkChild,
      );
      yield* TestClock.adjust("30 seconds");
      assert.deepStrictEqual(yield* Fiber.join(fast), { ok: true, output: "out" });

      const failed = yield* withTypecheckBreakdown(vp(40, false), ["typecheck"]).pipe(
        Effect.forkChild,
      );
      yield* TestClock.adjust("40 seconds");
      assert.deepStrictEqual(yield* Fiber.join(failed), {
        ok: false,
        output: "out\ntypecheck per-package wall time skipped: the typecheck failed",
      });
      assert.strictEqual(replays, 0);
    }),
  );
});
