#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalDate:off - `ship-queue pass ...` as a host has it on PATH, for tests that run a step's own first line end to end.
import { runPassSubcommand } from "../passCli.ts";
import { nodeProcessRunner } from "../nodeProcess.ts";
import { currentProcessIdentity, isProcessAlive } from "../processIdentity.ts";
import type { ShipQueueDeps } from "../types.ts";

const unused = async (): Promise<never> => {
  throw new Error("not used by ship-queue pass");
};

const [sub, ...args] = process.argv.slice(2);
const root = process.env.SHIP_QUEUE_ROOT ?? "";
if (sub !== "pass" || !root) {
  process.stderr.write("usage: SHIP_QUEUE_ROOT=DIR passCliEntry.ts pass ...\n");
  process.exit(2);
}
const deps: ShipQueueDeps = {
  root,
  run: nodeProcessRunner,
  forge: {
    findOpenPullRequest: unused,
    createPullRequest: unused,
    isPullRequestMerged: unused,
    mergePullRequest: unused,
  },
  guard: { inspect: () => undefined, check: unused },
  secretScan: unused,
  hygieneScan: unused,
  commentHygieneScan: unused,
  clock: { now: () => new Date().toISOString() },
  isProcessAlive,
  self: currentProcessIdentity(),
  watcherWaitMs: 0,
};
process.exitCode = await runPassSubcommand(
  root,
  args,
  {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    env: process.env,
    cwd: process.cwd(),
  },
  deps,
);
