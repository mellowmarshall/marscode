// @effect-diagnostics nodeBuiltinImport:off - After a merge, before the cleanup: the declared `ship_pre_cleanup` step (it stops what the job left running), and the cleanup words.
import type { ShipDeclaration } from "./declaration.ts";
import { appendLog, mark, updateJob } from "./jobStore.ts";
import { prepareStepTree, readShipDeclaration, removeStepTree } from "./shipSteps.ts";
import { runLocalStep } from "./stepRunner.ts";
import type { JobRecord, ShipQueueDeps } from "./types.ts";

const PRE_CLEANUP_TIMEOUT_MS = 10 * 60_000;
/** The step's lines that become markers, as the legacy `pre_cleanup_relay` made them. */
const PRE_CLEANUP_MARKER_RE = /^(KILLED_ORPHAN|LEFT_RUNNING) /;

/** The candidate declaration the merged job shipped under (matching the pushed head scripts); null when none. */
export async function mergedJobDeclaration(
  deps: ShipQueueDeps,
  job: JobRecord,
): Promise<ShipDeclaration | null> {
  const rev = job.pushed_sha ?? job.head_sha ?? job.rebased_onto;
  if (!rev) return null;
  try {
    return await readShipDeclaration(deps, job, rev);
  } catch (err) {
    appendLog(
      deps.root,
      job.id,
      `cannot read the declaration at ${rev.slice(0, 12)}: ${String(err)}`,
    );
    return null;
  }
}

/**
 * Runs `ship_pre_cleanup WORKTREE` in the primary checkout, once per job: its KILLED_ORPHAN and
 * LEFT_RUNNING lines are markers, the rest goes to the log. A failure fails the job, merged.
 */
export async function runPreCleanup(
  deps: ShipQueueDeps,
  job: JobRecord,
  decl: ShipDeclaration | null,
  pr: number,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  const cmdline = decl?.preCleanup.trim() ?? "";
  if (!decl || !cmdline || job.pre_cleanup_done) return { ok: true };
  const onto = job.rebased_onto ?? "";
  const prepared = await prepareStepTree(
    deps,
    job,
    decl,
    { onto, head: job.pushed_sha ?? job.head_sha },
    { dataRoot: process.env.SHIP_QUEUE_DATA_ROOT?.trim() ?? "", pr },
  );
  if (!prepared.ok) return { ok: false, reason: `pre_cleanup_failed pr=${pr} (merged)` };
  try {
    const res = await runLocalStep({
      mode: "stage",
      ctx: prepared.ctx,
      cmdline,
      cwd: job.primary,
      extraArgs: [job.worktree],
      timeoutMs: PRE_CLEANUP_TIMEOUT_MS,
      run: deps.run,
    });
    const other: string[] = [];
    for (const line of `${res.stdout}${res.stderr}`.split("\n")) {
      if (PRE_CLEANUP_MARKER_RE.test(line.trim())) mark(deps.root, job.id, line.trim());
      else if (line.trim()) other.push(line);
    }
    if (other.length > 0) appendLog(deps.root, job.id, other.join("\n"));
    if (res.exitCode !== 0) return { ok: false, reason: `pre_cleanup_failed pr=${pr} (merged)` };
    updateJob(deps.root, job.id, { pre_cleanup_done: true });
    return { ok: true };
  } finally {
    removeStepTree(deps.root, job.id);
  }
}
