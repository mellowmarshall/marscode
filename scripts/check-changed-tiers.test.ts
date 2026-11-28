import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import {
  changedInputs,
  parseCacheHitDirs,
  parseTaskSeconds,
  runVerdict,
  selectTier,
  tierLine,
  tiers,
  withTypecheckBreakdown,
} from "./check-changed-tiers.ts";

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
].join("\n");

describe("check:changed tiers", () => {
  it("names the tier and its bound, by whether the run selected knip or tests", () => {
    assert.strictEqual(selectTier({ knip: false, tests: false }), tiers.static);
    assert.strictEqual(selectTier({ knip: true, tests: false }), tiers.heavy);
    assert.strictEqual(selectTier({ knip: false, tests: true }), tiers.heavy);
    assert.strictEqual(
      tierLine(tiers.heavy),
      "check:changed tier: Tier 2 (Tier 1 checks plus knip's workspace passes and the tests beside the changed files), bound 180s wall time",
    );
    assert.match(tierLine(tiers.static), /^check:changed tier: Tier 1 .*bound 60s wall time$/);
  });

  it("fails a passing run that took longer than its tier bound, with the times named", () => {
    const over = runVerdict({
      tier: tiers.static,
      passed: true,
      elapsedSeconds: 61.25,
      changed: undefined,
    });
    assert.isFalse(over.ok);
    assert.isFalse(over.cache);
    assert.deepStrictEqual(over.lines, [
      "  FAIL  Tier 1 bound exceeded: the run took 61.3s, over its 60s bound. " +
        "Find the slow step in the times above and make it faster, or split the change.",
    ]);

    const within = runVerdict({
      tier: tiers.heavy,
      passed: true,
      elapsedSeconds: 120,
      changed: undefined,
    });
    assert.deepStrictEqual(within, {
      ok: true,
      cache: true,
      lines: ["  Tier 2 within bound: 120.0s of 180s"],
    });
    assert.isFalse(
      runVerdict({ tier: tiers.heavy, passed: false, elapsedSeconds: 5, changed: undefined }).ok,
    );
  });

  it("fails a run whose checked inputs changed while it ran", () => {
    const before = new Map([
      ["(diff against base)", "a"],
      ["packages/shared/src/gen.d.ts", "b"],
      ["apps/marketing/.astro/types.d.ts", "c"],
    ]);
    const after = new Map([
      ["(diff against base)", "a"],
      ["packages/shared/src/gen.d.ts", "B"],
      ["apps/marketing/.astro/types.d.ts", "C"],
      ["apps/web/.env.local", "new"],
    ]);
    const changed = changedInputs(before, after);
    assert.deepStrictEqual(changed, [
      "apps/marketing/.astro/types.d.ts",
      "apps/web/.env.local",
      "packages/shared/src/gen.d.ts",
    ]);
    const verdict = runVerdict({ tier: tiers.heavy, passed: true, elapsedSeconds: 10, changed });
    assert.isFalse(verdict.ok);
    assert.isFalse(verdict.cache);
    assert.strictEqual(
      verdict.lines[1],
      "  FAIL  checked inputs changed during the run: apps/web/.env.local, packages/shared/src/gen.d.ts. " +
        "A check wrote into a file check:changed reads, or the tree was edited while it ran. " +
        "Move that output out of the checked inputs, or rerun on an unchanged tree.",
    );
    // A changed key with no changed input still fails rather than passing silently.
    assert.isFalse(
      runVerdict({ tier: tiers.heavy, passed: true, elapsedSeconds: 10, changed: [] }).ok,
    );
  });

  it("passes uncached when only Astro's generated declarations changed", () => {
    const verdict = runVerdict({
      tier: tiers.heavy,
      passed: true,
      elapsedSeconds: 10,
      changed: ["apps/marketing/.astro/content.d.ts", "apps/marketing/.astro/types.d.ts"],
    });
    assert.isTrue(verdict.ok);
    assert.isFalse(verdict.cache);
    assert.strictEqual(
      verdict.lines[1],
      "  pass not cached: known tool outputs changed during the run: " +
        "apps/marketing/.astro/content.d.ts, apps/marketing/.astro/types.d.ts",
    );
  });

  it("reads per-task seconds from a cached -v replay and the run's cache hits", () => {
    assert.deepStrictEqual(parseTaskSeconds(verboseOutput), [
      { name: "@t3tools/contracts", dir: "packages/contracts", seconds: 4.1 },
      { name: "@t3tools/shared", dir: "packages/shared", seconds: 9.5 },
      { name: "t3", dir: "apps/server", seconds: 41.25 },
      { name: "@t3tools/hygiene", dir: "packages/hygiene", seconds: 0.732 },
      { name: "@t3tools/web", dir: "apps/web", seconds: 65.5 },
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
            if (args.includes("-v")) return { ok: true, output: verboseOutput };
            yield* Effect.sleep("31 seconds");
            return { ok: true, output: runOutput };
          });
        const args = ["run", "--cache", "--parallel", "--filter", "t3", "typecheck"];
        const fiber = yield* withTypecheckBreakdown(vp, args).pipe(Effect.forkChild);
        yield* TestClock.adjust("31 seconds");
        const result = yield* Fiber.join(fiber);

        assert.deepStrictEqual(calls, [
          args,
          ["run", "-v", "--cache", "--parallel", "--filter", "t3", "typecheck"],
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
            "  1 packages replayed from cache",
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
      const fast = yield* withTypecheckBreakdown(vp(30, true), ["run", "typecheck"]).pipe(
        Effect.forkChild,
      );
      yield* TestClock.adjust("30 seconds");
      assert.deepStrictEqual(yield* Fiber.join(fast), { ok: true, output: "out" });

      const failed = yield* withTypecheckBreakdown(vp(40, false), ["run", "typecheck"]).pipe(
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
