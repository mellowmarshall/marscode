// oxlint-disable-next-line effecttsgo/node-builtin-import -- spawns real processes for the ps and kill script to find.
import * as NodeChildProcess from "node:child_process";

import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import { forceStopAndroidEmulator } from "./androidEmulatorStop.ts";
import type { DeviceHostReady } from "./DeviceHost.ts";

const run: DeviceHostReady["run"] = (command, args, options) =>
  Effect.callback((resume) => {
    NodeChildProcess.execFile(
      command,
      [...args],
      { timeout: options?.timeoutMs ?? 20_000 },
      (error, stdout, stderr) =>
        resume(
          Effect.succeed({
            stdout,
            stderr,
            code: error ? (typeof error.code === "number" ? error.code : 127) : 0,
          }),
        ),
    );
  });

const idle = (args: ReadonlyArray<string>, argv0?: string) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const child = NodeChildProcess.spawn(
        process.execPath,
        ["-e", "setTimeout(() => {}, 60_000)", "--", ...args],
        {
          stdio: "ignore",
          ...(argv0 === undefined ? {} : { argv0 }),
        },
      );
      await new Promise<void>((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      });
      return child;
    }),
    (child) => Effect.sync(() => child.kill("SIGKILL")),
  );

const onWindows = HostProcess.Platform.defaultValue() === "win32";
const ended = (child: NodeChildProcess.ChildProcess) =>
  child.exitCode !== null || child.signalCode !== null;

it.live.skipIf(onWindows)("signals only the emulator process that owns the console port", () =>
  Effect.gen(function* () {
    const target = yield* idle(["-port", "59998"], "qemu-system-x86_64-headless");
    const otherPort = yield* idle(["-port", "599980"], "qemu-system-x86_64-headless");
    const mention = yield* idle(["qemu-system-x86_64", "-port", "59998"]);

    const stopped = yield* forceStopAndroidEmulator(
      run,
      "emulator-59998",
      Effect.sync(() => ended(target)),
    );

    expect(stopped).toBe(true);
    expect(target.signalCode).toBe("SIGTERM");
    expect(ended(otherPort)).toBe(false);
    expect(ended(mention)).toBe(false);
  }).pipe(Effect.scoped),
);

it.live.skipIf(onWindows)("reports no stop when no process owns the port", () =>
  Effect.gen(function* () {
    const mention = yield* idle(["qemu-system-x86_64", "-port", "59996"]);
    expect(yield* forceStopAndroidEmulator(run, "emulator-59996", Effect.succeed(false))).toBe(
      false,
    );
    expect(ended(mention)).toBe(false);
  }).pipe(Effect.scoped),
);
