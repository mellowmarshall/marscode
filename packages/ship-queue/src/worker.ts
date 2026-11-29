// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Serialized per-repo merge queue: one job of a repo lands at a time, in submit order.
import {
  challengeGate,
  challengeUnanswered,
  isChallengeHoldIdle,
  isParkedOnChallenge,
  overrideMatchesPatch,
  postOverrideComment,
  takeChallengeOverride,
} from "./challengeGate.ts";
import { cleanupMergedJob } from "./cleanup.ts";
import { houseStages, protectedDiffDigest } from "./houseGate.ts";
import {
  appendLog,
  cancelRequested,
  endJob,
  failJob,
  hasLiveWatcher,
  isEnded,
  listJobIds,
  mark,
  readJob,
  requestCancel,
  requireJob,
  updateJob,
} from "./jobStore.ts";
import { markerValue } from "./markers.ts";
import { forgetStaleReview, reviewHead } from "./playbookReview.ts";
import { runPostMergeSync } from "./postMergeSync.ts";
import { landPhase, postReviewComment, pullRequestPhase, pushPhase } from "./prFlow.ts";
import { sameProcess } from "./processIdentity.ts";
import { mergedJobDeclaration, runPreCleanup } from "./afterMergeSteps.ts";
import { releaseRepoLock, repoLockHolder, tryAcquireRepoLock } from "./processLocks.ts";
import { declaredRebaseResolver } from "./rebaseResolvers.ts";
import { postAdversarialReview } from "./submitReview.ts";
import { rebaseJob } from "./rebaseEngine.ts";
import { runDeclaredSteps } from "./shipSteps.ts";
import type { JobRecord, ShipQueueDeps } from "./types.ts";
import { jobMatchesWorkerVersion, readCurrentWorkerVersion } from "./workerVersion.ts";

export type JobStep = "ended" | "blocked";

export interface DueWorkResult {
  readonly ended: ReadonlyArray<string>;
  readonly blocked: ReadonlyArray<string>;
  /** Repos whose landing lock another live worker holds. */
  readonly busyRepos: ReadonlyArray<string>;
}

/** How often a job parked on an owner action re-checks its grant (read-only) on the worker's tick. */
const ACTION_RECHECK_MS = 10_000;
const lastActionCheck = new Map<string, string>();

/**
 * A parked job resumes on its own once the owner's grant lands: the worker peeks (never
 * consumes) the grant for the digest it waits on, so no watch re-arm is needed and no rebase
 * runs while nothing changed.
 */
async function ownerActionGranted(deps: ShipQueueDeps, job: JobRecord): Promise<boolean> {
  const now = deps.clock.now();
  const last = lastActionCheck.get(job.id);
  if (last !== undefined && elapsedMs(last, now) < ACTION_RECHECK_MS) return false;
  lastActionCheck.set(job.id, now);
  if (!job.rebased_onto || !job.action_digest) return true;
  const bundle = await deps.guard.inspect({
    worktree: job.worktree,
    branch: job.branch,
    baseRef: job.rebased_onto,
    repo: job.repo,
  });
  if (!bundle || protectedDiffDigest(bundle) !== job.action_digest) return true;
  const grant = await deps.guard.check({
    worktree: job.worktree,
    branch: job.branch,
    bundle,
    jobId: job.id,
    consume: false,
  });
  if (grant.ok) lastActionCheck.delete(job.id);
  return grant.ok;
}

function elapsedMs(from: string | undefined, to: string): number {
  const a = from ? Date.parse(from) : Number.NaN;
  const b = Date.parse(to);
  return Number.isFinite(a) && Number.isFinite(b) ? b - a : 0;
}

/** Open jobs grouped by repo, each group in submit (id) order. */
export function openJobsByRepo(root: string): Map<string, JobRecord[]> {
  const byRepo = new Map<string, JobRecord[]>();
  for (const id of listJobIds(root, { open: true })) {
    const job = readJob(root, id);
    if (!job || isEnded(job)) continue;
    byRepo.set(job.repo, [...(byRepo.get(job.repo) ?? []), job]);
  }
  return byRepo;
}

/** Whether any open job in `root` is eligible to be advanced by a worker running `selfVersion`. */
export function hasOpenJobsForWorker(
  root: string,
  selfVersion?: string | undefined,
  currentVersion?: string | undefined,
): boolean {
  const effectiveCurrent = currentVersion ?? readCurrentWorkerVersion(root)?.version;
  for (const jobs of openJobsByRepo(root).values()) {
    for (const job of jobs) {
      if (jobMatchesWorkerVersion(job, selfVersion, effectiveCurrent)) return true;
    }
  }
  return false;
}

async function awaitWatcher(deps: ShipQueueDeps, job: JobRecord): Promise<JobStep | "go"> {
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
    failJob(deps.root, job.id, "no_watcher", deps.clock);
    return "ended";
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
async function finishMergedJob(
  deps: ShipQueueDeps,
  job: JobRecord,
  pr: number,
  pushedTip: string,
): Promise<JobStep> {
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
    failJob(deps.root, job.id, `remote_branch_left pr=${pr} (merged)`, deps.clock);
    return "ended";
  }
  await runPostMergeSync(deps, requireJob(deps.root, job.id), pr);
  endJob(
    deps.root,
    job.id,
    { state: "done", line: `DONE job=${job.id} pr=${pr} at=${deps.clock.now()}` },
    deps.clock,
  );
  return "ended";
}

/**
 * Whether a job's PR already landed: its record says so, or the forge does. The forge covers a
 * worker that died between the merge and recording it; a forge it cannot ask leaves it waiting.
 */
async function mergedAlready(deps: ShipQueueDeps, job: JobRecord): Promise<boolean | null> {
  if (!job.pr) return false;
  if (job.merge_exit === 0) return true;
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

/** Advances one job as far as it can go now: to its end, or to a wait (watcher, owner action). */
export async function runJob(deps: ShipQueueDeps, id: string): Promise<JobStep> {
  let job = requireJob(deps.root, id);
  if (isEnded(job)) return "ended";
  const merged = await mergedAlready(deps, job);
  if (merged === null) return "blocked";
  const mergedPr = merged ? job.pr : undefined;
  if (mergedPr) {
    if (job.merge_exit !== 0) {
      appendLog(deps.root, id, `PR #${mergedPr} merged before this worker recorded it; recovering`);
      job = updateJob(deps.root, id, { merge_exit: 0 });
      mark(deps.root, id, "MERGE_EXIT=0");
    }
    return finishMergedJob(deps, job, mergedPr, job.pushed_sha ?? job.head_sha);
  }
  const cancelled = () => {
    if (!cancelRequested(deps.root, id)) return false;
    failJob(deps.root, id, "cancelled", deps.clock);
    return true;
  };
  const stop = (reason: string): JobStep => {
    if (!cancelled()) failJob(deps.root, id, reason, deps.clock);
    return "ended";
  };
  if (cancelled()) return "ended";
  if (job.retry_after && Date.parse(deps.clock.now()) < Date.parse(job.retry_after)) {
    return "blocked";
  }

  // The watch that started the job exits on ACTION_REQUIRED by design; the owner's approval
  // (and the thread notice the broker sends) is what resumes it, not a re-armed watch.
  const parkedOnAction = job.state === "waiting" && job.waiting_for === "action";
  if (parkedOnAction) {
    if (!(await ownerActionGranted(deps, job))) return "blocked";
    appendLog(deps.root, id, `owner approval landed at ${deps.clock.now()}; resuming`);
  } else if (isParkedOnChallenge(job)) {
    // A challenged job waits on hold up to 60s without blocking later jobs in the repo;
    // once resumed it advances, and once expired it fails and leaves the queue.
    if (!takeChallengeOverride(deps, job)) {
      if (!challengeUnanswered(deps, job)) return "blocked";
      appendLog(
        deps.root,
        id,
        "no resume within 60s of the challenge, so the job failed. Evaluate each finding in the report before you change anything: fix and resubmit only what you agree with, and keep the change on its core objective. For low-value findings, resubmit and answer the next hold with `ship-queue resume <job> --reason`",
      );
      return stop("challenged");
    }
    job = requireJob(deps.root, id);
  } else {
    const watcher = await awaitWatcher(deps, job);
    if (watcher !== "go") return watcher;
  }
  if (job.state === "queued") {
    const versionPatch =
      deps.workerVersion && (!job.worker_version || !job.worker_entry)
        ? {
            worker_version: deps.workerVersion.version,
            worker_entry: deps.workerVersion.entryPath,
          }
        : {};
    job = updateJob(deps.root, id, {
      state: "running",
      waiting_for: undefined,
      waiting_since: undefined,
      worker: deps.self,
      ...versionPatch,
    });
    mark(deps.root, id, `STARTED job=${id} branch=${job.branch} at=${deps.clock.now()}`);
  }

  const rebase = await rebaseJob(deps.run, deps.root, job, declaredRebaseResolver(deps, job));
  if (!rebase.ok) {
    appendLog(deps.root, id, rebase.detail);
    const files = rebase.conflicts.length > 0 ? ` files=${rebase.conflicts.join(",")}` : "";
    return stop(`${rebase.reason}${files}`);
  }
  if (job.rebased_onto !== rebase.onto || job.waiting_for !== "action") {
    mark(deps.root, id, `REBASED ${markerValue(rebase.oneline)}`);
  }
  job = updateJob(deps.root, id, { rebased_onto: rebase.onto });
  if (cancelled()) return "ended";

  forgetStaleReview(deps.root, id, rebase.head);

  if (job.house_tip === rebase.head) {
    appendLog(deps.root, id, `house stages passed on ${rebase.head.slice(0, 12)} already`);
  } else {
    const house = await houseStages(deps, job, rebase.onto, rebase.head);
    if (house.kind === "fail") return stop(house.reason);
    if (house.kind === "action") {
      updateJob(deps.root, id, { state: "waiting", waiting_for: "action" });
      return "blocked";
    }
  }
  job = updateJob(deps.root, id, {
    state: "running",
    waiting_for: undefined,
    worker: deps.self,
    house_tip: rebase.head,
  });
  if (cancelled()) return "ended";

  const steps = await runDeclaredSteps(deps, job, rebase);
  if (steps.kind === "wait") return "blocked";
  if (steps.kind === "fail") return stop(steps.reason);
  if (cancelled()) return "ended";

  const reviewTarget = requireJob(deps.root, id);
  if (await overrideMatchesPatch(deps, reviewTarget, rebase)) {
    appendLog(
      deps.root,
      id,
      `playbook review skipped on ${rebase.head.slice(0, 12)}: patch-id matches resumed review (${reviewTarget.challenge_override?.reason})`,
    );
  } else {
    await reviewHead(deps, reviewTarget, rebase);
    if ((await challengeGate(deps, requireJob(deps.root, id), rebase)) === "wait") return "blocked";
  }
  if (cancelled()) return "ended";

  const push = await pushPhase(deps, requireJob(deps.root, id), rebase.head, rebase.remoteTip);
  if (!push.ok) return stop(push.reason);
  if (cancelled()) return "ended";

  const pr = await pullRequestPhase(deps, requireJob(deps.root, id));
  if (!pr.ok) return stop(pr.reason);
  const overridden = requireJob(deps.root, id);
  if (overridden.challenge_override?.comment) await postOverrideComment(deps, overridden, pr.value);
  await postReviewComment(deps, requireJob(deps.root, id), pr.value, rebase.head);
  await postAdversarialReview(deps, requireJob(deps.root, id), pr.value);
  if (cancelled()) return "ended";

  const merge = await landPhase(deps, requireJob(deps.root, id), pr.value, rebase);
  if (merge.kind === "retry") return "blocked";
  if (merge.kind === "fail") return stop(merge.reason);

  return finishMergedJob(deps, requireJob(deps.root, id), pr.value, rebase.head);
}

/**
 * Next runnable job for a repo: an already-running job finishes before a queued or
 * newly-resumed job jumps ahead of it; unexpired idle challenge holds are skipped.
 */
function nextRepoJob(deps: ShipQueueDeps, jobs: ReadonlyArray<JobRecord>): JobRecord | undefined {
  const runnable = jobs.filter((job) => !isChallengeHoldIdle(deps, job));
  return runnable.find((job) => job.state === "running") ?? runnable[0];
}

async function drainRepo(
  deps: ShipQueueDeps,
  repo: string,
  ended: string[],
  blocked: string[],
  onEnded?: (jobId: string) => void,
): Promise<void> {
  const selfVersion = deps.workerVersion?.version;
  for (;;) {
    const jobs = openJobsByRepo(deps.root).get(repo) ?? [];
    const head = nextRepoJob(deps, jobs);
    if (!head) return;
    const currentVersion = readCurrentWorkerVersion(deps.root)?.version;
    if (!jobMatchesWorkerVersion(head, selfVersion, currentVersion)) return;
    let step: JobStep;
    try {
      step = await runJob(deps, head.id);
    } catch (err) {
      failJob(
        deps.root,
        head.id,
        `internal: ${err instanceof Error ? err.message : String(err)}`,
        deps.clock,
      );
      step = "ended";
    }
    if (step === "blocked") {
      blocked.push(head.id);
      const fresh = readJob(deps.root, head.id);
      if (fresh && isChallengeHoldIdle(deps, fresh)) continue;
      return;
    }
    ended.push(head.id);
    onEnded?.(head.id);
  }
}

/**
 * Starts non-blocking per-repo drains for any open repository not already in `activeRepos`.
 * Newly submitted repositories begin draining on the next tick instead of waiting for other
 * repositories' backlogs to empty.
 */
export function dispatchRepoDrains(
  deps: ShipQueueDeps,
  activeRepos: Map<string, Promise<void>>,
  hooks: {
    readonly onEnded?: (jobId: string) => void;
    readonly onError?: (err: unknown) => void;
  } = {},
): number {
  let started = 0;
  const selfVersion = deps.workerVersion?.version;
  const currentVersion = readCurrentWorkerVersion(deps.root)?.version;
  for (const [repo, jobs] of openJobsByRepo(deps.root)) {
    if (activeRepos.has(repo)) continue;
    const head = nextRepoJob(deps, jobs);
    if (!head || !jobMatchesWorkerVersion(head, selfVersion, currentVersion)) continue;
    if (!tryAcquireRepoLock(deps.root, repo, deps.self, deps.isProcessAlive)) continue;
    started += 1;
    const ended: string[] = [];
    const blocked: string[] = [];
    const task = drainRepo(deps, repo, ended, blocked, hooks.onEnded)
      .catch((err) => {
        hooks.onError?.(err);
      })
      .finally(() => {
        try {
          releaseRepoLock(deps.root, repo, deps.self);
        } catch (err) {
          hooks.onError?.(err);
        } finally {
          activeRepos.delete(repo);
        }
      });
    activeRepos.set(repo, task);
  }
  return started;
}

/**
 * One pass of due work, shaped for `Scheduler.register`: each repo's queue is drained in order
 * under its landing lock until it empties or its head job waits (skipping unexpired challenge
 * holds so later jobs in the same repo continue running). Repos run concurrently, and
 * version-pinned workers only advance jobs matching their pinned runtime version.
 */
export async function runDueWork(deps: ShipQueueDeps): Promise<DueWorkResult> {
  const ended: string[] = [];
  const blocked: string[] = [];
  const busyRepos: string[] = [];
  const selfVersion = deps.workerVersion?.version;
  const currentVersion = readCurrentWorkerVersion(deps.root)?.version;
  await Promise.all(
    [...openJobsByRepo(deps.root).entries()].map(async ([repo, jobs]) => {
      const head = nextRepoJob(deps, jobs);
      if (!head || !jobMatchesWorkerVersion(head, selfVersion, currentVersion)) {
        return;
      }
      if (!tryAcquireRepoLock(deps.root, repo, deps.self, deps.isProcessAlive)) {
        busyRepos.push(repo);
        return;
      }
      try {
        await drainRepo(deps, repo, ended, blocked);
      } finally {
        releaseRepoLock(deps.root, repo, deps.self);
      }
    }),
  );
  return { ended, blocked, busyRepos };
}

/**
 * Cancels a job. The flag is written first; the job then ends here only under the repo's landing
 * lock, so no worker runs it meanwhile. A worker holding the lock ends it at its next phase, and a
 * merged job is past cancelling.
 */
export function cancelJob(
  deps: ShipQueueDeps,
  id: string,
): { readonly ok: boolean; readonly message: string } {
  const job = readJob(deps.root, id);
  if (!job) return { ok: false, message: `no such job: ${id}` };
  if (isEnded(job)) return { ok: false, message: `job ${id} already ended (${job.state})` };
  if (job.merge_exit === 0) {
    return { ok: false, message: `job ${id} is merged; it finishes its cleanup and cannot cancel` };
  }
  appendLog(deps.root, id, `cancel requested at ${deps.clock.now()}`);
  requestCancel(deps.root, id);
  const pending = { ok: true, message: `job ${id}: cancel requested; it stops at its next phase` };
  const holder = repoLockHolder(deps.root, job.repo);
  // Inside the worker that holds the lock, the worker itself observes the flag.
  if (holder && sameProcess(holder, deps.self)) return pending;
  if (!tryAcquireRepoLock(deps.root, job.repo, deps.self, deps.isProcessAlive)) return pending;
  try {
    const fresh = readJob(deps.root, id);
    if (!fresh || isEnded(fresh)) return { ok: true, message: `job ${id}: already ended` };
    if (fresh.merge_exit === 0) return pending;
    failJob(deps.root, id, "cancelled", deps.clock);
    return { ok: true, message: `job ${id}: cancelled` };
  } finally {
    releaseRepoLock(deps.root, job.repo, deps.self);
  }
}
