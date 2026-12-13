import { computeOsvWaiverKey, normalizeRepoSlug } from "@t3tools/guard-protocol/digests";
import type { GuardBundleSpec } from "@t3tools/guard-protocol/protocol";
import {
  checkTrustedShipQueueSubmit,
  isTrustedShipQueueSubmit,
  type ShipQueueSubmitTrustResult,
} from "@t3tools/host-guards/ship-queue-submit-trust";
import { isRecordedQueueWorker } from "@t3tools/host-guards/t3-server-trust";
import { resolveQueueRoot } from "@t3tools/ship-queue/cli";
import { isEnded, isJobId, readJob } from "@t3tools/ship-queue/jobStore";

import { bundleKeyOf } from "./GuardBrokerTypes.ts";
import type { GuardJobBindings } from "./GuardJobBindings.ts";
import { canonicalCwd } from "./GuardSocketPath.ts";

const SHIP_QUEUE_GUARD = "ship-queue";
export interface QueueWorkerTrust {
  readonly queueRoot: string;
  /** Whether a kernel-verified peer PID is a recorded, trusted ship-queue worker of `queueRoot`. */
  readonly isTrustedWorker: (pid: number) => boolean;
  readonly isTrustedSubmitter: (pid: number, worktree: string, branch: string) => boolean;
  readonly checkTrustedSubmitter?: (
    pid: number,
    worktree: string,
    branch: string,
  ) => ShipQueueSubmitTrustResult;
}

export function defaultQueueWorkerTrust(queueRoot?: string): QueueWorkerTrust {
  const root = queueRoot ?? resolveQueueRoot(process.env);
  return {
    queueRoot: root,
    isTrustedWorker: (pid) => isRecordedQueueWorker(root, pid),
    isTrustedSubmitter: (pid, worktree, branch) =>
      isTrustedShipQueueSubmit(pid, { queueRoot: root, worktree, branch }),
    checkTrustedSubmitter: (pid, worktree, branch) =>
      checkTrustedShipQueueSubmit(pid, { queueRoot: root, worktree, branch }),
  };
}

export function queueJobEndedAtMs(trust: QueueWorkerTrust, jobId: string): number | null {
  if (!isJobId(jobId)) return 0;
  const job = readJob(trust.queueRoot, jobId);
  if (job === null) return 0;
  if (!isEnded(job)) return null;
  const endedAtMs = job.ended_at ? Date.parse(job.ended_at) : Number.NaN;
  return Number.isFinite(endedAtMs) ? endedAtMs : 0;
}

export type QueueWorkerVerdict =
  | { readonly ok: true; readonly threadId: string }
  | { readonly ok: false; readonly error: string; readonly unbound?: true };

/**
 * Workers only check grants, for the thread bound to the job at submit. Trust comes from the
 * kernel peer after the connection's one request line, so an earlier `exec` swap is seen; a
 * handed-off fd can at worst spend the job's grant early (accepted denial of service).
 */
export function verifyQueueWorkerJob(
  trust: QueueWorkerTrust,
  bindings: GuardJobBindings,
  input: {
    readonly peerPid: number | undefined;
    readonly jobId: string;
    readonly guard: string;
    readonly command: ReadonlyArray<string>;
    readonly cwd: string;
    readonly digest?: string | undefined;
    readonly bundle: GuardBundleSpec | undefined;
    readonly osvAdvisories?: ReadonlyArray<string> | undefined;
  },
): QueueWorkerVerdict {
  if (!input.peerPid || !trust.isTrustedWorker(input.peerPid)) {
    return { ok: false, error: "caller is not a trusted ship-queue worker" };
  }
  if (!isJobId(input.jobId)) return { ok: false, error: "invalid job_id" };
  const job = readJob(trust.queueRoot, input.jobId);
  if (!job || isEnded(job)) {
    bindings.release(input.jobId);
    return { ok: false, error: "job is not open" };
  }
  if (job.merge_exit === 0) {
    return { ok: false, error: "job has already merged" };
  }
  const binding = bindings.get(input.jobId);
  if (!binding) return { ok: false, error: "job is not bound to a verified thread", unbound: true };
  if (input.guard !== SHIP_QUEUE_GUARD) {
    return { ok: false, error: "queue workers may only check ship-queue grants" };
  }
  const worktree = canonicalCwd(job.worktree);
  if (binding.worktree !== worktree || binding.branch !== job.branch) {
    return { ok: false, error: "job record does not match its verified binding" };
  }
  const [tool, sub, cmdWorktree, cmdBranch, ...extra] = input.command;
  if (
    tool !== SHIP_QUEUE_GUARD ||
    sub !== "submit" ||
    extra.length > 0 ||
    canonicalCwd(cmdWorktree ?? "") !== worktree ||
    cmdBranch !== job.branch ||
    input.cwd !== worktree
  ) {
    return { ok: false, error: "grant check does not match the job's worktree and branch" };
  }
  if (input.bundle) {
    if (
      input.bundle.branch !== job.branch ||
      normalizeRepoSlug(input.bundle.repo) !== normalizeRepoSlug(job.repo)
    ) {
      return { ok: false, error: "grant check does not match the job's repo and branch" };
    }
    if (!job.action_digest || bundleKeyOf(SHIP_QUEUE_GUARD, input.bundle) !== job.action_digest) {
      return { ok: false, error: "protected diff digest does not match the job" };
    }
  } else if (input.osvAdvisories && input.osvAdvisories.length > 0) {
    if (!job.action_digest || computeOsvWaiverKey(input.osvAdvisories) !== job.action_digest) {
      return { ok: false, error: "OSV advisory waiver digest does not match the job" };
    }
  } else {
    return { ok: false, error: "grant check does not match the job's repo and branch" };
  }
  return { ok: true, threadId: binding.threadId };
}

export type QueueWorkerMergedVerdict =
  | {
      readonly ok: true;
      readonly repo: string;
      readonly branch: string;
      readonly worktree?: string | undefined;
      readonly pr?: number | undefined;
    }
  | { readonly ok: false; readonly error: string };

/**
 * Verifies that a trusted ship-queue worker merged `jobId` (on-disk record shows `merge_exit === 0`
 * or `state === "done"`), releases the job's thread binding once the job ends, and returns its
 * `(repo, branch, pr)`. Keeping the binding alive while post-merge steps run lets the worker
 * request deploy approval in the submitter's thread before `endJob` finishes.
 */
export function verifyQueueWorkerMergedJob(
  trust: QueueWorkerTrust,
  bindings: GuardJobBindings,
  input: {
    readonly peerPid: number | undefined;
    readonly jobId: string;
  },
): QueueWorkerMergedVerdict {
  if (!input.peerPid || !trust.isTrustedWorker(input.peerPid)) {
    return { ok: false, error: "caller is not a trusted ship-queue worker" };
  }
  if (!isJobId(input.jobId)) return { ok: false, error: "invalid job_id" };
  const job = readJob(trust.queueRoot, input.jobId);
  if (!job || (job.merge_exit !== 0 && job.state !== "done")) {
    return { ok: false, error: "job has not merged" };
  }
  const binding = bindings.get(input.jobId);
  const worktree = binding?.worktree || (job.worktree ? canonicalCwd(job.worktree) : undefined);
  if (isEnded(job)) bindings.release(input.jobId);
  const pr =
    typeof job.pr === "number" && Number.isInteger(job.pr) && job.pr > 0 ? job.pr : undefined;
  return {
    ok: true,
    repo: job.repo,
    branch: job.branch,
    ...(worktree ? { worktree } : {}),
    ...(pr !== undefined ? { pr } : {}),
  };
}

export type QueueWorkerDeployVerdict =
  | { readonly ok: true; readonly threadId: string; readonly primary: string }
  | { readonly ok: false; readonly error: string };

/**
 * Verifies that a trusted ship-queue worker is requesting a post-merge deploy approval for an open,
 * already-merged job bound to a verified thread.
 */
export function verifyQueueWorkerDeployJob(
  trust: QueueWorkerTrust,
  bindings: GuardJobBindings,
  input: {
    readonly peerPid: number | undefined;
    readonly jobId: string;
    readonly repo: string;
  },
): QueueWorkerDeployVerdict {
  if (!input.peerPid || !trust.isTrustedWorker(input.peerPid)) {
    return { ok: false, error: "caller is not a trusted ship-queue worker" };
  }
  if (!isJobId(input.jobId)) return { ok: false, error: "invalid job_id" };
  const job = readJob(trust.queueRoot, input.jobId);
  if (!job || isEnded(job)) {
    bindings.release(input.jobId);
    return { ok: false, error: "job is not open" };
  }
  if (job.merge_exit !== 0) {
    return { ok: false, error: "job has not merged" };
  }
  const binding = bindings.get(input.jobId);
  if (!binding) return { ok: false, error: "job is not bound to a verified thread" };
  const worktree = canonicalCwd(job.worktree);
  if (binding.worktree !== worktree || binding.branch !== job.branch) {
    return { ok: false, error: "job record does not match its verified binding" };
  }
  if (normalizeRepoSlug(input.repo) !== normalizeRepoSlug(job.repo)) {
    return { ok: false, error: "deploy request repo does not match the job" };
  }
  return { ok: true, threadId: binding.threadId, primary: job.primary };
}
