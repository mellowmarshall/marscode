import { mergedJobDeclaration, runPreCleanup } from "./afterMergeSteps.ts";
import { cleanupMergedJob } from "./cleanup.ts";
import {
  appendLog,
  endJob,
  failJob,
  hasLiveWatcher,
  mark,
  requireJob,
  updateJob,
} from "./jobStore.ts";
import { runPostMergeSync } from "./postMergeSync.ts";
import type { JobRecord, ShipQueueDeps } from "./types.ts";

function elapsedMs(from: string | undefined, to: string): number {
  const a = from ? Date.parse(from) : Number.NaN;
  const b = Date.parse(to);
  return Number.isFinite(a) && Number.isFinite(b) ? b - a : 0;
}

export async function awaitWatcher(
  deps: ShipQueueDeps,
  job: JobRecord,
): Promise<"ended" | "blocked" | "go"> {
  if (job.auto_deps || job.thread_id?.trim() || job.watcher_waived_at) return "go";
  if (hasLiveWatcher(deps.root, job.id, deps.isProcessAlive)) {
    if (job.waiting_for === "watcher" && job.state !== "queued") {
      mark(deps.root, job.id, `WATCHER_BACK job=${job.id} at=${deps.clock.now()}`);
    }
    return "go";
  }
  const now = deps.clock.now();
  if (job.waiting_for !== "watcher") {
    const seconds = Math.round(deps.watcherWaitMs / 1000);
    mark(deps.root, job.id, `WAITING_WATCHER job=${job.id} (up to ${seconds}s)`);
    updateJob(deps.root, job.id, { waiting_for: "watcher", waiting_since: now });
    return "blocked";
  }
  if (elapsedMs(job.waiting_since, now) >= deps.watcherWaitMs) {
    updateJob(deps.root, job.id, {
      watcher_waived_at: now,
      waiting_for: undefined,
      waiting_since: undefined,
    });
    appendLog(
      deps.root,
      job.id,
      `no watcher attached after ${Math.round(deps.watcherWaitMs / 1000)}s; continuing`,
    );
    return "go";
  }
  return "blocked";
}

async function runMergedHooks(deps: ShipQueueDeps, job: JobRecord, pr: number): Promise<void> {
  for (const hook of deps.onMerged ?? []) {
    try {
      await hook({ job, pr });
    } catch (err) {
      appendLog(
        deps.root,
        job.id,
        `post-merge hook failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

/** After the merge a cancel or a lost watcher can undo nothing: revoke grants, cleanup, sync, DONE. */
export async function finishMergedJob(
  deps: ShipQueueDeps,
  job: JobRecord,
  pr: number,
  pushedTip: string,
  onBeforeInteractiveDeploy?: () => void,
): Promise<"ended"> {
  await runMergedHooks(deps, requireJob(deps.root, job.id), pr);
  const decl = await mergedJobDeclaration(deps, job);
  const pre = await runPreCleanup(deps, job, decl, pr);
  if (!pre.ok) {
    failJob(deps.root, job.id, pre.reason, deps.clock);
    return "ended";
  }
  const cleanup = await cleanupMergedJob(
    deps.run,
    deps.root,
    requireJob(deps.root, job.id),
    pushedTip,
    decl?.cleanup ?? [],
  );
  if (cleanup.log.length > 0) appendLog(deps.root, job.id, cleanup.log.join("\n"));
  for (const line of cleanup.markers) mark(deps.root, job.id, line);
  if (cleanup.remoteLeft) {
    mark(deps.root, job.id, `REMOTE_BRANCH_LEFT pr=${pr} (merged)`);
    appendLog(
      deps.root,
      job.id,
      `warning: PR #${pr} is merged, but remote branch cleanup was incomplete; finishing as done`,
    );
  }
  await runPostMergeSync(deps, requireJob(deps.root, job.id), pr, {
    onBeforeInteractiveDeploy,
  });
  endJob(
    deps.root,
    job.id,
    { state: "done", line: `DONE job=${job.id} pr=${pr} at=${deps.clock.now()}` },
    deps.clock,
  );
  return "ended";
}

export async function mergedAlready(deps: ShipQueueDeps, job: JobRecord): Promise<boolean | null> {
  if (job.merge_exit === 0) return true;
  if (!job.pr) return false;
  try {
    return await deps.forge.isPullRequestMerged({
      cwd: job.primary,
      repo: job.repo,
      number: job.pr,
    });
  } catch (err) {
    appendLog(
      deps.root,
      job.id,
      `cannot read the state of PR #${job.pr}; retrying: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}
