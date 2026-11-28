// @effect-diagnostics nodeBuiltinImport:off globalDate:off - The declared `ship_precondition` steps before a landing: each must exit 0, else the job waits, bounded by `ship_precondition_wait_s`.
import type { ShipDeclaration } from "./declaration.ts";
import { appendLog, updateJob } from "./jobStore.ts";
import { prepareStepTree, removeStepTree } from "./shipSteps.ts";
import { runLocalStep } from "./stepRunner.ts";
import type { JobRecord, ShipQueueDeps } from "./types.ts";

/** How long a waiting landing leaves the job before it asks the preconditions again. */
export const PRECONDITION_RETRY_MS = 30_000;
const PRECONDITION_STEP_TIMEOUT_MS = 5 * 60_000;

export type PreconditionVerdict =
  | { readonly kind: "hold" }
  | { readonly kind: "wait" }
  | { readonly kind: "fail"; readonly reason: string };

/** Whether every declared precondition exits 0 in the job's worktree (the legacy `preconditions_hold`). */
async function preconditionsHold(
  deps: ShipQueueDeps,
  job: JobRecord,
  decl: ShipDeclaration,
  rebase: { readonly onto: string; readonly head: string },
): Promise<{ readonly ok: boolean; readonly failed: string }> {
  const prepared = await prepareStepTree(deps, job, decl, rebase, {
    dataRoot: process.env.SHIP_QUEUE_DATA_ROOT?.trim() ?? "",
  });
  if (!prepared.ok) return { ok: false, failed: `steps_extract: ${prepared.error}` };
  try {
    for (const cmdline of decl.preconditions) {
      const res = await runLocalStep({
        mode: "plain",
        ctx: prepared.ctx,
        cmdline,
        timeoutMs: PRECONDITION_STEP_TIMEOUT_MS,
        run: deps.run,
      });
      if (res.exitCode !== 0) return { ok: false, failed: `${cmdline} (exit ${res.exitCode})` };
    }
    return { ok: true, failed: "" };
  } finally {
    removeStepTree(deps.root, job.id);
  }
}

/**
 * The landing's precondition check, before the merge gate and again before the merge: a lease
 * taken by hand while the gate ran keeps the merge waiting. A job that waits longer than
 * `ship_precondition_wait_s` fails `precondition pr=N`, as the legacy queue's did.
 */
export async function checkPreconditions(
  deps: ShipQueueDeps,
  job: JobRecord,
  decl: ShipDeclaration,
  rebase: { readonly onto: string; readonly head: string },
  pr: number,
): Promise<PreconditionVerdict> {
  if (decl.preconditions.length === 0) return { kind: "hold" };
  const held = await preconditionsHold(deps, job, decl, rebase);
  if (held.ok) {
    if (job.precondition_since) {
      updateJob(deps.root, job.id, { precondition_since: undefined, precondition_tip: undefined });
    }
    return { kind: "hold" };
  }
  const now = deps.clock.now();
  // The wait is this landing's: a new rebase (another head) starts it again.
  const since = job.precondition_tip === rebase.head ? (job.precondition_since ?? now) : now;
  const waitedS = Math.floor((Date.parse(now) - Date.parse(since)) / 1000);
  if (waitedS >= decl.preconditionWaitS) {
    appendLog(
      deps.root,
      job.id,
      `a precondition still does not hold after ${waitedS}s: ${held.failed}`,
    );
    return { kind: "fail", reason: `precondition pr=${pr}` };
  }
  appendLog(
    deps.root,
    job.id,
    `a precondition does not hold (${held.failed}); waiting (${waitedS}s of ${decl.preconditionWaitS}s)`,
  );
  updateJob(deps.root, job.id, {
    precondition_since: since,
    precondition_tip: rebase.head,
    retry_after: new Date(Date.parse(now) + PRECONDITION_RETRY_MS).toISOString(),
  });
  return { kind: "wait" };
}
