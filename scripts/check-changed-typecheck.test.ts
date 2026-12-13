import { assert, describe, it } from "@effect/vitest";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { typecheckEach } from "./check-changed-typecheck.ts";

// A fake `vp run --cache --filter <name> typecheck`: each package takes its listed seconds.
const fakeVp =
  (packages: Record<string, { readonly seconds: number; readonly ok: boolean }>) =>
  (args: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const name = args[args.indexOf("--filter") + 1]!;
      const { seconds, ok } = packages[name]!;
      yield* Effect.sleep(`${seconds} seconds`);
      return { ok, output: `${name} output` };
    });

describe("check:changed typecheck", () => {
  it.effect("runs one cached Vite+ task per package, side by side within the workers", () =>
    Effect.gen(function* () {
      const calls: Array<ReadonlyArray<string>> = [];
      const vp = (args: ReadonlyArray<string>) =>
        Effect.sync(() => calls.push(args)).pipe(Effect.as({ ok: true, output: "" }));
      yield* typecheckEach(vp, ["a", "b"], 2);
      assert.deepStrictEqual(calls, [
        ["run", "--cache", "--filter", "a", "typecheck"],
        ["run", "--cache", "--filter", "b", "typecheck"],
      ]);
    }),
  );

  it.effect("prints per-package wall times, slowest first, when typecheck takes over 30s", () =>
    Effect.gen(function* () {
      const vp = fakeVp({
        "@t3tools/contracts": { seconds: 4, ok: true },
        t3: { seconds: 31, ok: true },
        "@t3tools/web": { seconds: 12.5, ok: true },
      });
      const fiber = yield* typecheckEach(vp, ["@t3tools/contracts", "t3", "@t3tools/web"], 2).pipe(
        Effect.forkChild,
      );
      yield* TestClock.adjust("31 seconds");
      const result = yield* Fiber.join(fiber);
      assert.deepStrictEqual(result, {
        ok: true,
        output:
          "@t3tools/contracts output\nt3 output\n@t3tools/web output\n" +
          "typecheck per-package wall time (over 30s; slowest first):\n" +
          "    31.0s  t3\n" +
          "    12.5s  @t3tools/web\n" +
          "     4.0s  @t3tools/contracts",
      });
    }),
  );

  it.effect(
    "prints the times for a failed typecheck over 30s, with the failed packages marked",
    () =>
      Effect.gen(function* () {
        const vp = fakeVp({ a: { seconds: 20, ok: false }, b: { seconds: 15, ok: true } });
        const fiber = yield* typecheckEach(vp, ["a", "b"], 1).pipe(Effect.forkChild);
        yield* TestClock.adjust("35 seconds");
        const result = yield* Fiber.join(fiber);
        assert.isFalse(result.ok);
        assert.strictEqual(
          result.output,
          "a output\nb output\n" +
            "typecheck per-package wall time (over 30s; slowest first):\n" +
            "    20.0s  a  FAIL\n" +
            "    15.0s  b",
        );
      }),
  );

  it.effect("prints no breakdown for a typecheck of 30s or less", () =>
    Effect.gen(function* () {
      const vp = fakeVp({ a: { seconds: 30, ok: true } });
      const fiber = yield* typecheckEach(vp, ["a"], 1).pipe(Effect.forkChild);
      yield* TestClock.adjust("30 seconds");
      assert.deepStrictEqual(yield* Fiber.join(fiber), { ok: true, output: "a output" });
    }),
  );

  it.effect("applies IPC-weighted 30s threshold and prints raw and normalized times", () =>
    Effect.gen(function* () {
      const slowHostVp = fakeVp({ a: { seconds: 40, ok: true } });
      const slowHostFiber = yield* typecheckEach(slowHostVp, ["a"], 1, 0.6).pipe(Effect.forkChild);
      yield* TestClock.adjust("40 seconds");
      assert.deepStrictEqual(yield* Fiber.join(slowHostFiber), { ok: true, output: "a output" });

      const fastHostVp = fakeVp({ a: { seconds: 25, ok: true } });
      const fastHostFiber = yield* typecheckEach(fastHostVp, ["a"], 1, 1.5).pipe(Effect.forkChild);
      yield* TestClock.adjust("25 seconds");
      assert.deepStrictEqual(yield* Fiber.join(fastHostFiber), {
        ok: true,
        output:
          "a output\n" +
          "typecheck per-package wall time (over 30s IPC-weighted; 25.0s raw, 37.5s normalized, IPC 1.5x; slowest first):\n" +
          "    25.0s  a",
      });
    }),
  );

  it.effect(
    "names each stalled package with its elapsed time when the step timeout interrupts it",
    () =>
      Effect.gen(function* () {
        const logged: Array<string> = [];
        const vp = (args: ReadonlyArray<string>) =>
          args.includes("done")
            ? Effect.sleep("12 seconds").pipe(Effect.as({ ok: true, output: "" }))
            : Effect.never;
        // "late" starts when "done" frees its worker, 12 s after "stalls".
        const fiber = yield* typecheckEach(vp, ["stalls", "done", "late"], 2).pipe(
          Effect.timeoutOption("40 seconds"),
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (...args: ReadonlyArray<unknown>) => logged.push(args.join(" ")),
          } as Console.Console),
          Effect.forkChild,
        );
        yield* TestClock.adjust("40 seconds");
        yield* Fiber.join(fiber);
        assert.deepStrictEqual(logged, [
          "typecheck interrupted; still running: stalls, late (marked FAIL)\n" +
            "typecheck per-package wall time (over 30s; slowest first):\n" +
            "    40.0s  stalls  FAIL\n" +
            "    28.0s  late  FAIL\n" +
            "    12.0s  done",
        ]);
      }),
  );
});
