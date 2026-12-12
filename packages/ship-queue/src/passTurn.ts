// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- A pass run's turn: the repo's CI turn (its landing lock), waited for, and the run's mark for the host tree guard.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { listJobIds, readJob, repoLockPath } from "./jobStore.ts";
import { isProcessAlive, processStartTicks, type ProcessIdentity } from "./processIdentity.ts";
import { releaseRepoLock, repoLockHolder, tryAcquireRepoLock } from "./processLocks.ts";
import type { PassContext, PassStageName } from "./passTypes.ts";

export const passRunsDir = (root: string) => NodePath.join(root, "pass-runs");

function parentPid(pid: number): number | null {
  try {
    const stat = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
    const ppid = Number.parseInt(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1] ?? "", 10);
    return Number.isInteger(ppid) && ppid > 0 ? ppid : null;
  } catch {
    return null;
  }
}

/** HOLDER is this process or one of its ancestors: the run is under a turn already held. */
export function heldByAncestor(holder: ProcessIdentity, self: ProcessIdentity): boolean {
  let pid: number | null = self.pid;
  for (let depth = 0; pid !== null && depth < 64; depth += 1) {
    if (pid === holder.pid) {
      return holder.startTicks === null || processStartTicks(pid) === holder.startTicks;
    }
    pid = parentPid(pid);
  }
  return false;
}

/** Who holds the turn, as the wait line names it: the job, else the process, and for how long. */
export function describeTurnHolder(root: string, slug: string): string {
  const holder = repoLockHolder(root, slug);
  if (!holder) return "nobody (the lock is being released)";
  let held = "";
  try {
    const s = Math.floor((Date.now() - NodeFS.statSync(repoLockPath(root, slug)).mtimeMs) / 1000);
    held = ` (held ${s}s)`;
  } catch {
    // gone since it was read
  }
  const job = listJobIds(root, { open: true })
    .map((id) => readJob(root, id))
    .find((j) => j?.worker?.pid === holder.pid);
  return job ? `job=${job.id}${held}` : `pid ${holder.pid}${held}`;
}

/**
 * Runs FN under the repo's CI turn, taken as a job takes it and WAITED for. A run under a process
 * that already holds the turn runs under it. 1 when the turn did not come in time.
 */
export async function withPassTurn(
  ctx: PassContext,
  stage: PassStageName,
  slug: string,
  fn: () => Promise<number>,
): Promise<number> {
  const { self, isProcessAlive: alive } = ctx.deps;
  const current = repoLockHolder(ctx.root, slug);
  if (current && alive(current) && heldByAncestor(current, self)) return fn();
  if (!tryAcquireRepoLock(ctx.root, slug, self, alive)) {
    ctx.io.stderr(
      `ship-queue: pass run ${stage} waits for the CI turn of ${slug}, held by: ${describeTurnHolder(ctx.root, slug)}. To run the step at once, unrecorded: SHIP_QUEUE_PASS_ENTERED=1 and the same command\n`,
    );
    let waitedMs = 0;
    for (;;) {
      if (waitedMs >= ctx.pass.turnWaitMs) {
        ctx.io.stderr(
          `ship-queue: the CI turn of ${slug} did not come in ${Math.round(ctx.pass.turnWaitMs / 1000)}s\n`,
        );
        return 1;
      }
      await ctx.pass.sleep(ctx.pass.tickMs);
      waitedMs += ctx.pass.tickMs;
      if (tryAcquireRepoLock(ctx.root, slug, self, alive)) break;
    }
    ctx.io.stderr(
      `ship-queue: pass run ${stage} has the CI turn of ${slug} after ${Math.round(waitedMs / 1000)}s: the run starts\n`,
    );
  }
  try {
    return await fn();
  } finally {
    releaseRepoLock(ctx.root, slug, self);
  }
}

/**
 * This process, for the host tree guard: the gate commands under it are a recording stage's own.
 * Whole or absent (a rename); a mark whose process is gone is removed.
 */
export function markPassRun(root: string, self: ProcessIdentity): () => void {
  const dir = passRunsDir(root);
  NodeFS.mkdirSync(dir, { recursive: true });
  for (const name of NodeFS.readdirSync(dir)) {
    const file = NodePath.join(dir, name);
    if (name.startsWith(".")) continue;
    const [pid, start] = (NodeFS.readFileSync(file, "utf8").trim() || " ").split(" ");
    const identity = { pid: Number(pid), startTicks: start || null };
    if (!start || !isProcessAlive(identity)) NodeFS.rmSync(file, { force: true });
  }
  const mark = NodePath.join(dir, String(self.pid));
  const tmp = NodePath.join(dir, `.new.${self.pid}`);
  NodeFS.writeFileSync(tmp, `${self.pid} ${self.startTicks ?? ""}\n`);
  NodeFS.renameSync(tmp, mark);
  return () => NodeFS.rmSync(mark, { force: true });
}
