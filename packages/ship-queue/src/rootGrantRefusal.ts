// oxlint-disable effecttsgo/node-builtin-import -- `ship-queue refuse-grant JOB`: the owner refuses a needs-root job's root grant.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { SubcommandIo } from "./cliSubcommands.ts";
import { isEnded, jobDir, readJob } from "./jobStore.ts";
import type { RootGrantRequest } from "./rootGrant.ts";
import type { JobRecord, ShipQueueDeps } from "./types.ts";

/** The open root-grant request a waiting job records (`needs_root` in `job.json`); null once it is over. */
export interface NeedsRootFields {
  readonly needs_root?: RootGrantRequest | null | undefined;
}

export const rootRefusedPath = (root: string, id: string) =>
  NodePath.join(jobDir(root, id), "root-refused");

/** The failure reason of a job whose grant the owner refused. */
export function rootRefusedReason(hosts: ReadonlyArray<string>): string {
  return `needs_root_refused hosts=${hosts.join(",")} (the owner refused the grant)`;
}

/**
 * For the needs-root wait, at each look: true (and the refusal consumed) when the owner refused.
 * The wait then fails the job with `rootRefusedReason`.
 */
export function takeRootRefusal(root: string, id: string): boolean {
  const path = rootRefusedPath(root, id);
  if (!NodeFS.existsSync(path)) return false;
  NodeFS.rmSync(path, { force: true });
  return true;
}

/** A request that is over refuses nothing later: its refusal goes with it. */
export function clearRootRefusal(root: string, id: string): void {
  NodeFS.rmSync(rootRefusedPath(root, id), { force: true });
}

/** `ship-queue refuse-grant JOB`: the job fails needs_root_refused at its next look. */
export async function runRefuseGrantSubcommand(
  root: string,
  args: ReadonlyArray<string>,
  io: SubcommandIo,
  _deps: ShipQueueDeps,
): Promise<number> {
  const id = args[0] ?? "";
  const refuse = (why: string): number => {
    io.stderr(`ship-queue: ${why}\n`);
    return 1;
  };
  if (!id) return refuse("usage: refuse-grant JOB");
  const job = readJob(root, id) as (JobRecord & NeedsRootFields) | null;
  if (!job) return refuse(`no such job: ${id}`);
  if (!job.needs_root?.request || isEnded(job)) return refuse(`job ${id} waits for no root grant`);
  NodeFS.writeFileSync(rootRefusedPath(root, id), "");
  io.stdout(
    `job ${id}: the grant is refused; the job fails needs_root_refused at its next look.\n`,
  );
  return 0;
}
