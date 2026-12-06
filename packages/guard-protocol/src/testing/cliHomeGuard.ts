// @effect-diagnostics nodeBuiltinImport:off - Test setup: makes any test that spawns `playbook` or `ship-queue` with the real HOME fail at the spawn.
import * as NodeModule from "node:module";
import * as NodeUtil from "node:util";

import { realHomeCliSpawnProblem } from "./cliHome.ts";

type SpawnOptions = { readonly env?: NodeJS.ProcessEnv } | undefined;
type AnyFn = (...args: never[]) => unknown;
type GuardableFn = ((...args: unknown[]) => unknown) & {
  [NodeUtil.promisify.custom]?: (...args: unknown[]) => unknown;
};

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

function checkSpawnProblem(command: unknown, rest: ReadonlyArray<unknown>): string | null {
  if (typeof command !== "string") return null;
  const { args, options } = splitArgs(rest);
  return realHomeCliSpawnProblem(command, args, options?.env ?? undefined);
}

for (const name of ["spawn", "spawnSync", "execFile", "execFileSync"] as const) {
  const original = childProcess[name] as GuardableFn;
  const guarded = function guarded(this: unknown, command: unknown, ...rest: unknown[]) {
    const problem = checkSpawnProblem(command, rest);
    if (problem) throw new Error(problem);
    return original.call(this, command, ...rest);
  } as GuardableFn;
  const originalCustom = original[NodeUtil.promisify.custom];
  if (typeof originalCustom === "function") {
    Object.defineProperty(guarded, NodeUtil.promisify.custom, {
      configurable: true,
      value: function guardedPromisified(this: unknown, command: unknown, ...rest: unknown[]) {
        const problem = checkSpawnProblem(command, rest);
        if (problem) return Promise.reject(new Error(problem));
        return originalCustom.call(this, command, ...rest);
      },
    });
  }
  childProcess[name] = guarded as AnyFn;
}
NodeModule.syncBuiltinESMExports();
