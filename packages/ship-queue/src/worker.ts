import {
  checkParkedAction,
  clearActionCheckState,
  isActionHoldIdle,
  parkJobOnAction,
} from "./actionGate.ts";
import {
  challengeGate,
  challengeUnanswered,
  formatChallengeWaitLabel,
  isChallengeHoldIdle,
  isParkedOnChallenge,
  overrideMatchesPatch,
  takeChallengeOverride,
} from "./challengeGate.ts";
import { houseStages } from "./houseGate.ts";
import {
  appendLog,
  cancelRequested,
  failJob,
  isEnded,
  listJobIds,
  mark,
  readJob,
  recordRemoteBranchTip,
  requestCancel,
  requireJob,
  updateJob,
} from "./jobStore.ts";
import { markerValue } from "./markers.ts";
import { forgetStaleReview, reviewHead } from "./playbookReview.ts";
import { deliverRebasedHead } from "./prFlow.ts";
import { sameProcess } from "./processIdentity.ts";
import { releaseRepoLock, repoLockHolder, tryAcquireRepoLock } from "./processLocks.ts";
import { rebaseJob } from "./rebaseEngine.ts";
import { declaredRebaseResolver } from "./rebaseResolvers.ts";
import { runDeclaredSteps } from "./shipSteps.ts";
import type { JobRecord, ShipQueueDeps } from "./types.ts";
import { awaitWatcher, finishMergedJob, mergedAlready } from "./workerLifecycle.ts";
import { jobMatchesWorkerVersion, readCurrentWorkerVersion } from "./workerVersion.ts";

export type JobStep = "ended" | "blocked";

function ownerDenialReason(reason: string | undefined): string {
  return markerValue(reason ?? "").slice(0, 300) || "none given";
}

export interface DueWorkResult {
  readonly ended: ReadonlyArray<string>;
  readonly blocked: ReadonlyArray<string>;
  /** Repos whose landing lock another live worker holds. */
  readonly busyRepos: ReadonlyArray<string>;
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

/** Advances one job as far as it can go now: to its end, or to a wait (watcher, owner action). */
export async function runJob(
  deps: ShipQueueDeps,
  id: string,
  options?: { readonly onBeforeInteractiveDeploy?: (() => void) | undefined },
): Promise<JobStep> {
  let job = requireJob(deps.root, id);
  if (isEnded(job)) return "ended";
  const merged = await mergedAlready(deps, job);
  if (merged === null) return "blocked";
  if (merged) {
    const mergedPr = job.pr ?? 0;
    if (job.merge_exit !== 0) {
      appendLog(deps.root, id, `PR #${mergedPr} merged before this worker recorded it; recovering`);
      job = updateJob(deps.root, id, { merge_exit: 0 });
      mark(deps.root, id, "MERGE_EXIT=0");
    }
    return finishMergedJob(
      deps,
      job,
      mergedPr,
      job.pushed_sha ?? job.head_sha,
      options?.onBeforeInteractiveDeploy,
    );
  }
  const cancelled = () => {
    if (!cancelRequested(deps.root, id)) return false;
    clearActionCheckState(id);
    failJob(deps.root, job.id, "cancelled", deps.clock);
    return true;
  };
  const stop = (reason: string): JobStep => {
    clearActionCheckState(id);
    if (!cancelled()) failJob(deps.root, job.id, reason, deps.clock);
    return "ended";
  };
  if (cancelled()) return "ended";
  if (job.retry_after && Date.parse(deps.clock.now()) < Date.parse(job.retry_after)) {
    return "blocked";
  }
  const parkedOnAction = job.state === "waiting" && job.waiting_for === "action";
  if (parkedOnAction) {
    const action = await checkParkedAction(deps, job);
    if (action.kind === "blocked") return "blocked";
    if (action.kind === "fail") {
      if (action.reason === "action_denied") {
        mark(
          deps.root,
          id,
          `ACTION_DENIED job=${id} reason=${ownerDenialReason(action.ownerReason)}`,
        );
      } else {
        appendLog(deps.root, id, action.detail);
      }
      return stop(action.reason);
    }
    if (action.kind === "stale") {
      appendLog(deps.root, id, action.detail);
    } else {
      mark(
        deps.root,
        id,
        `ACTION_APPROVED job=${id} kind=${job.action_kind ?? "bundle"} at=${deps.clock.now()}: resuming`,
      );
    }
  } else if (isParkedOnChallenge(job)) {
    if (!takeChallengeOverride(deps, job)) {
      if (!challengeUnanswered(deps, job)) return "blocked";
      appendLog(
        deps.root,
        id,
        `no resume within ${formatChallengeWaitLabel()} of the challenge, so the job failed. Evaluate each finding in the report before you change anything: fix and resubmit only what you agree with, and keep the change on its core objective. For low-value findings, resubmit and answer the next hold with \`ship-queue resume <job> --reason\``,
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
  if (job.rebased_onto !== rebase.onto) {
    mark(deps.root, id, `REBASED ${markerValue(rebase.oneline)}`);
  }
  job = updateJob(deps.root, id, { rebased_onto: rebase.onto, rebased_head_sha: rebase.head });
  if (job.origin_environment_id) {
    recordRemoteBranchTip(deps.root, job.repo, job.branch, rebase.head);
  }
  if (cancelled()) return "ended";

  forgetStaleReview(deps.root, id, rebase.head);

  if (job.house_tip === rebase.head) {
    appendLog(deps.root, id, `house stages passed on ${rebase.head.slice(0, 12)} already`);
  } else {
    const house = await houseStages(deps, job, rebase.onto, rebase.head);
    if (house.kind === "fail") return stop(house.reason);
    if (house.kind === "action") {
      parkJobOnAction(deps, job, house);
      return "blocked";
    }
  }
  job = updateJob(deps.root, id, {
    state: "running",
    waiting_for: undefined,
    waiting_since: undefined,
    action_request_id: undefined,
    action_expires_at: undefined,
    worker: deps.self,
    house_tip: rebase.head,
  });
  if (cancelled()) return "ended";

  const steps = await runDeclaredSteps(deps, job, rebase);
  if (steps.kind === "wait") return "blocked";
  if (steps.kind === "fail") return stop(steps.reason);
  if (cancelled()) return "ended";

  const reviewTarget = requireJob(deps.root, id);
  if (reviewTarget.auto_deps) {
    appendLog(
      deps.root,
      id,
      `playbook review skipped on ${rebase.head.slice(0, 12)}: automated dependency update (auto_deps)`,
    );
  } else if (await overrideMatchesPatch(deps, reviewTarget, rebase)) {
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

  const landed = await deliverRebasedHead(deps, id, rebase, cancelled);
  if (landed.kind === "cancelled") return "ended";
  if (landed.kind === "retry") return "blocked";
  if (landed.kind === "fail") return stop(landed.reason);

  return finishMergedJob(
    deps,
    requireJob(deps.root, id),
    landed.pr,
    rebase.head,
    options?.onBeforeInteractiveDeploy,
  );
}

function isJobHoldIdle(deps: ShipQueueDeps, job: JobRecord): boolean {
  if (
    (job.waiting_for === "deploy" || job.deploy_active === true) &&
    job.worker &&
    deps.isProcessAlive(job.worker)
  ) {
    return true;
  }
  return isChallengeHoldIdle(deps, job) || isActionHoldIdle(deps, job);
}

/**
 * Next runnable job for a repo: an already-running job finishes before a queued or newly-resumed
 * job jumps ahead of it; idle challenge, action, and active deploy holds are skipped.
 */
function nextRepoJob(deps: ShipQueueDeps, jobs: ReadonlyArray<JobRecord>): JobRecord | undefined {
  const runnable = jobs.filter((job) => !isJobHoldIdle(deps, job));
  return runnable.find((job) => job.state === "running") ?? runnable[0];
}

async function drainRepo(
  deps: ShipQueueDeps,
  repo: string,
  ended: string[],
  blocked: string[],
  onEnded?: (jobId: string) => void,
  releaseLockEarly?: () => void,
): Promise<void> {
  const selfVersion = deps.workerVersion?.version;
  let releasedEarly = false;
  const onBeforeInteractiveDeploy = releaseLockEarly
    ? () => {
        if (!releasedEarly) {
          releasedEarly = true;
          releaseLockEarly();
        }
      }
    : undefined;
  for (;;) {
    const jobs = openJobsByRepo(deps.root).get(repo) ?? [];
    const head = nextRepoJob(deps, jobs);
    if (!head) return;
    const currentVersion = readCurrentWorkerVersion(deps.root)?.version;
    if (!jobMatchesWorkerVersion(head, selfVersion, currentVersion)) return;
    let step: JobStep;
    try {
      step = await runJob(deps, head.id, { onBeforeInteractiveDeploy });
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
      if (fresh && isJobHoldIdle(deps, fresh)) continue;
      return;
    }
    ended.push(head.id);
    onEnded?.(head.id);
    if (releasedEarly) return;
  }
}

/**
 * Starts non-blocking per-repo drains for any open repository not already in `activeRepos`.
 */
export function dispatchRepoDrains(
  deps: ShipQueueDeps,
  activeRepos: Map<string, Promise<void>>,
  hooks: {
    readonly onEnded?: (jobId: string) => void;
    readonly onError?: (err: unknown) => void;
    readonly allTasks?: Set<Promise<void>>;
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
    let lockHeld = true;
    let task: Promise<void>;
    const releaseLock = () => {
      if (!lockHeld) return;
      lockHeld = false;
      releaseRepoLock(deps.root, repo, deps.self);
      if (activeRepos.get(repo) === task) activeRepos.delete(repo);
    };
    task = drainRepo(deps, repo, ended, blocked, hooks.onEnded, releaseLock)
      .catch((err) => {
        hooks.onError?.(err);
      })
      .finally(() => {
        try {
          releaseLock();
        } catch (err) {
          hooks.onError?.(err);
        } finally {
          if (activeRepos.get(repo) === task) activeRepos.delete(repo);
          hooks.allTasks?.delete(task);
        }
      });
    activeRepos.set(repo, task);
    hooks.allTasks?.add(task);
  }
  return started;
}

/**
 * One pass of due work, shaped for `Scheduler.register`.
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
      let lockHeld = true;
      const releaseLock = () => {
        if (!lockHeld) return;
        lockHeld = false;
        releaseRepoLock(deps.root, repo, deps.self);
      };
      try {
        await drainRepo(deps, repo, ended, blocked, undefined, releaseLock);
      } finally {
        releaseLock();
      }
    }),
  );
  return { ended, blocked, busyRepos };
}

/**
 * Cancels a job under its repo's landing lock (a merged job is past cancelling).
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
  if (holder && sameProcess(holder, deps.self)) return pending;
  if (!tryAcquireRepoLock(deps.root, job.repo, deps.self, deps.isProcessAlive)) return pending;
  try {
    const fresh = readJob(deps.root, id);
    if (!fresh || isEnded(fresh)) return { ok: true, message: `job ${id}: already ended` };
    if (fresh.merge_exit === 0) return pending;
    failJob(deps.root, fresh.id, "cancelled", deps.clock);
    return { ok: true, message: `job ${id}: cancelled` };
  } finally {
    releaseRepoLock(deps.root, job.repo, deps.self);
  }
}
