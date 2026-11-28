// @effect-diagnostics nodeBuiltinImport:off - Test setup: makes any test that spawns `playbook` or `ship-queue` with the real HOME fail at the spawn.
import * as NodeModule from "node:module";

import { realHomeCliSpawnProblem } from "./cliHome.ts";

type SpawnOptions = { readonly env?: NodeJS.ProcessEnv } | undefined;
type AnyFn = (...args: never[]) => unknown;

const require = NodeModule.createRequire(import.meta.url);
const childProcess = require("node:child_process") as Record<string, AnyFn>;

function splitArgs(rest: ReadonlyArray<unknown>): {
  args: ReadonlyArray<string>;
  options: SpawnOptions;
} {
  if (Array.isArray(rest[0])) {
    return { args: rest[0] as string[], options: rest[1] as SpawnOptions };
  }
  return { args: [], options: rest[0] as SpawnOptions };
}

for (const name of ["spawn", "spawnSync", "execFile", "execFileSync"] as const) {
  const original = childProcess[name] as (...args: unknown[]) => unknown;
  childProcess[name] = function guarded(this: unknown, command: unknown, ...rest: unknown[]) {
    const { args, options } = splitArgs(rest);
    const problem =
      typeof command === "string"
        ? realHomeCliSpawnProblem(command, args, options?.env ?? undefined)
        : null;
    if (problem) throw new Error(problem);
    return original.call(this, command, ...rest);
  } as AnyFn;
}
NodeModule.syncBuiltinESMExports();
