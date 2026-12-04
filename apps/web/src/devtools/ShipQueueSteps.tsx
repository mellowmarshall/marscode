/**
 * Pipeline step derivation for ship-queue jobs.
 * Keeps rendered step progression monotonic across CI, holds, resumes, merges, and post-merge deploys.
 */
import { msg } from "gt-react";

import { m } from "~/i18n/messages";
import type { ShipQueueJob } from "./devtoolsShipQueueTypes";
import { buildSafePrUrl, exitNum } from "./shipQueueJobDisplay";
import { shipJobCiHost } from "./shipQueueJobFacts";

// Log stages a worker reaches only after STARTED (`@t3tools/ship-queue/markers`).
const STARTED_STAGES = new Set([
  "rebase",
  "ci",
  "pr",
  "github",
  "cleanup",
  "post-merge",
  "deploy",
  "deployed",
]);
const MARKER_REBASED_RE = /^REBASED\s+([0-9a-f]{7,40})\b/i;

function formatActiveCiDetail(
  waiting: string | undefined,
  marker: string | undefined,
): string | undefined {
  const w = waiting?.trim();
  if (w) return w;
  const raw = marker?.trim();
  if (!raw) return undefined;
  const rebased = MARKER_REBASED_RE.exec(raw);
  if (rebased?.[1]) {
    return m(msg("rebased {sha}"), { sha: rebased[1].slice(0, 7) });
  }
  if (/^STARTED\b/i.test(raw)) return undefined;
  if (/^WAITING_WATCHER\b/i.test(raw)) return m(msg("waiting for watcher"));
  return raw;
}

/**
 * `warning`: the step failed after the job's outcome was already settled (a merged PR's post-merge sync or deploy).
 * `stopped`: the job was cancelled or superseded there, with no recorded step failing.
 */
export type StepState =
  | "done"
  | "active"
  | "waiting"
  | "warning"
  | "stopped"
  | "failed"
  | "pending";

const STOPPED_REASONS = new Set(["cancelled", "superseded"]);
const CI_STEP_NAME = "ship_ci";
const POST_PUSH_STEP_NAMES = new Set(["ship_merge_gate", "ship_merge", "ship_post_merge"]);

export interface DerivedShipStep {
  readonly id: string;
  readonly label: string;
  readonly state: StepState;
  readonly detail?: string | undefined;
  readonly badge?: string | undefined;
  readonly href?: string | undefined;
}

function isTruthyFlag(value: boolean | number | string | undefined): boolean {
  return value === true || value === 1 || value === "1" || value === "true";
}

export function deriveShipJobSteps(
  job: ShipQueueJob,
  labels: {
    readonly queued: string;
    readonly watcher: string;
    readonly ci: string;
    readonly push: string;
    readonly pr: string;
    readonly merge: string;
    readonly land: string;
  },
): ReadonlyArray<DerivedShipStep> {
  const rawState = (job.state ?? "").toLowerCase();
  const isDone = rawState === "done";
  const isFailed = rawState === "failed" || rawState === "cancelled";
  const isQueued = rawState === "queued";
  const waitingFor = (job.waiting_for ?? "").trim().toLowerCase();
  const isOnChallengeHold = !isDone && !isFailed && waitingFor === "challenge";
  const isWaitingDeployApproval = !isDone && !isFailed && waitingFor === "deploy";
  const isParked = !isDone && !isFailed && Boolean(job.parked?.for);
  const needsRoot =
    !isDone &&
    !isFailed &&
    Boolean(job.needs_root?.request) &&
    Array.isArray(job.needs_root?.hosts) &&
    job.needs_root.hosts.length > 0;
  const marker = job.last_marker ?? "";
  const reason = job.reason ?? "";

  const pushExit = exitNum(job.push_exit);
  const mergeExit = exitNum(job.merge_exit);
  const mergeRetries = exitNum(job.merge_retries) ?? 0;
  const syncExit = exitNum(job.sync_exit);
  const deployExit = exitNum(job.deploy_exit);
  const prUrl = buildSafePrUrl(job);
  const hasPr = job.pr !== undefined && String(job.pr).trim() !== "";
  const isRetryingRound2 = rawState === "running" && mergeExit === 75;
  const lowerReason = reason.toLowerCase();
  const isPrFailureReason =
    !lowerReason.startsWith("merge ") &&
    !lowerReason.includes("(merged)") &&
    /(?:^|[\s_-])pr(?:_|\s|$)/i.test(lowerReason);
  const recordedSteps = job.steps ?? [];
  const hasFailedStep = recordedSteps.some(
    (step) => typeof step.exit === "number" && step.exit !== 0,
  );
  const hasFailedPreMergeStep = recordedSteps.some(
    (step) =>
      !POST_PUSH_STEP_NAMES.has(step.name) && typeof step.exit === "number" && step.exit !== 0,
  );
  const lastCiStep = recordedSteps.findLast((step) => step.name === CI_STEP_NAME);
  const isPostPushMergeReason =
    lowerReason.startsWith("merge ") ||
    lowerReason.startsWith("merge_gate ") ||
    lowerReason.startsWith("dependency_refresh ") ||
    lowerReason.startsWith("precondition ") ||
    lowerReason.startsWith("head_moved_during_ci");
  const hasRound2CiSignal =
    hasFailedPreMergeStep ||
    lowerReason.startsWith("ci ") ||
    lowerReason.startsWith("rebase") ||
    lowerReason.startsWith("steps_extract") ||
    lowerReason.startsWith("declaration ");
  const isFailedPr = isFailed && pushExit === 0 && isPrFailureReason;
  const isFailedRound2BeforeMerge =
    isFailed &&
    !isPostPushMergeReason &&
    (mergeExit === 75 || (mergeRetries > 0 && mergeExit === null && hasRound2CiSignal));
  const isFailedRound2Ci =
    isFailedRound2BeforeMerge && !isFailedPr && (pushExit === null || pushExit === 0);

  const stepsTip = job.steps_tip?.trim() ?? "";
  const rebasedOnto = job.rebased_onto?.trim() ?? "";
  const tipSpace = stepsTip.indexOf(" ");
  const stepsTipCurrent =
    stepsTip !== "" &&
    (!rebasedOnto || tipSpace < 0 || stepsTip.slice(0, tipSpace) === rebasedOnto);
  const stepsTipStale = stepsTip !== "" && !stepsTipCurrent;
  const reachedPostCi =
    !isFailedRound2Ci && (pushExit !== null || hasPr || mergeExit !== null || isDone);
  const ciRecordedPassed =
    !isFailedRound2Ci &&
    !isRetryingRound2 &&
    !hasFailedPreMergeStep &&
    !stepsTipStale &&
    (stepsTipCurrent ||
      Boolean(job.challenged_tip) ||
      Boolean(job.challenge_override) ||
      lastCiStep?.exit === 0);
  const ciPassed = reachedPostCi || ciRecordedPassed || (isTruthyFlag(job.ci_done) && !isFailed);
  const started =
    !isParked &&
    !isQueued &&
    (rawState === "running" ||
      isOnChallengeHold ||
      ciPassed ||
      isTruthyFlag(job.ci_done) ||
      Boolean(job.route?.host) ||
      Boolean(job.rebased_onto) ||
      (job.steps?.length ?? 0) > 0 ||
      STARTED_STAGES.has((job.stage ?? "").trim().toLowerCase()) ||
      marker.startsWith("STARTED") ||
      marker.startsWith("REBASED"));
  const waitingWatcher =
    !isParked &&
    (rawState === "waiting_watcher" ||
      (!started &&
        !isDone &&
        !isFailed &&
        (waitingFor === "watcher" || marker.startsWith("WAITING_WATCHER"))));

  const states: StepState[] = [
    "done",
    "pending",
    "pending",
    "pending",
    "pending",
    "pending",
    "pending",
  ];

  if (isParked) {
    states[0] = "waiting";
  } else if (isQueued && !waitingWatcher) {
    states[0] = "active";
  } else if (
    isFailed &&
    !started &&
    !waitingWatcher &&
    !reachedPostCi &&
    !reason.includes("watcher")
  ) {
    states[0] = "failed";
  } else {
    states[0] = "done";
  }

  if (waitingWatcher) {
    states[1] = "waiting";
  } else if (started || ciPassed || isDone) {
    states[1] = "done";
  } else if (isFailed && reason.includes("watcher")) {
    states[1] = "failed";
  }

  if (ciPassed && !isRetryingRound2) {
    states[2] = "done";
  } else if (needsRoot || isOnChallengeHold) {
    states[2] = "waiting";
  } else if ((started || isRetryingRound2) && !isFailed) {
    states[2] = "active";
  } else if (isFailed && started && !reachedPostCi) {
    states[2] = "failed";
  }

  if (isFailedRound2Ci) {
    // Round-2 CI failed before push/merge; Round-1 push/PR/merge exits are stale.
  } else if (isOnChallengeHold) {
    states[3] = "waiting";
  } else if (pushExit !== null && pushExit !== 0) {
    states[3] = "failed";
  } else if ((pushExit === 0 || hasPr || mergeExit !== null || isDone) && !isRetryingRound2) {
    states[3] = "done";
  } else if (ciPassed && isFailed && !reachedPostCi) {
    states[3] = "failed";
  } else if (ciPassed && !isFailed && !isDone && !isRetryingRound2) {
    states[3] = "active";
  }

  if (isFailedRound2Ci) {
    // keep PR pending after Round-2 CI failure
  } else if (isFailedPr) {
    states[4] = "failed";
  } else if (hasPr && states[3] !== "failed") {
    states[4] = "done";
  } else if (pushExit === 0 && !isFailed && !isDone && !isOnChallengeHold) {
    states[4] = "active";
  } else if (isFailed && pushExit === 0 && !hasPr && mergeExit === null) {
    states[4] = "failed";
  }

  const stageLower = (job.stage ?? "").trim().toLowerCase();
  const trimmedMarker = marker.trim();
  const hasPostMergeMarker =
    /^POST_MERGE\b/i.test(trimmedMarker) ||
    /^DEPLOY_(?:APPROVAL|APPROVED|PHASE_EXIT|EXIT|SKIPPED)\b/i.test(trimmedMarker) ||
    job.post_merge === true;
  const hasPostMergeEvidence =
    syncExit !== null ||
    deployExit !== null ||
    isWaitingDeployApproval ||
    stageLower === "deploy" ||
    stageLower === "deploying" ||
    stageLower === "deployed" ||
    hasPostMergeMarker ||
    rawState.startsWith("deploy");
  const hasDeployStep = job.has_post_merge === true || hasPostMergeEvidence;

  if (isFailedRound2Ci || isFailedPr || states[3] === "failed") {
    // keep Merge Gate pending when failure occurred in CI, Push, or Pull Request
  } else if (
    isDone ||
    syncExit !== null ||
    deployExit !== null ||
    (mergeExit === 0 && (hasDeployStep || isFailed))
  ) {
    states[5] = "done";
  } else if (isRetryingRound2) {
    states[5] = "waiting";
  } else if (mergeExit !== null && mergeExit !== 0) {
    states[5] = "failed";
  } else if ((hasPr || mergeExit === 0) && !isFailed && !isDone && !isOnChallengeHold) {
    states[5] = "active";
  } else if (isFailed && hasPr) {
    states[5] = "failed";
  }

  const deployOutcomeFailed =
    (syncExit !== null && syncExit !== 0) || (deployExit !== null && deployExit !== 0);
  if (hasDeployStep) {
    const mergeCompleted =
      !isFailedRound2Ci && !isFailedPr && states[3] !== "failed" && mergeExit === 0;
    if (deployOutcomeFailed) {
      states[6] = isDone ? "warning" : "failed";
    } else if (isDone) {
      states[6] = "done";
    } else if (isWaitingDeployApproval) {
      states[6] = "waiting";
    } else if (hasPostMergeEvidence || mergeCompleted) {
      if (isFailed) {
        if (hasPostMergeEvidence) states[6] = "failed";
      } else {
        states[6] = "active";
      }
    }
  }

  const renderedStepCount = hasDeployStep ? 7 : 6;
  if (isFailed && !states.slice(0, renderedStepCount).includes("failed")) {
    let lastReached = 0;
    for (let i = renderedStepCount - 1; i >= 0; i -= 1) {
      if (states[i] !== "pending") {
        lastReached = i;
        break;
      }
    }
    states[lastReached] = "failed";
  }

  const stopped =
    isFailed &&
    (rawState === "cancelled" || STOPPED_REASONS.has(lowerReason.trim())) &&
    !hasFailedStep;
  if (stopped) {
    for (let i = 0; i < states.length; i += 1) {
      if (states[i] === "failed") states[i] = "stopped";
    }
  }

  const hostBadge = shipJobCiHost(job) ?? undefined;
  const prBadge = hasPr ? `#${job.pr}` : undefined;

  const steps: DerivedShipStep[] = [
    {
      id: "queued",
      label: labels.queued,
      state: states[0]!,
      detail: isParked
        ? m(msg("parked: {reason}"), { reason: job.parked?.for ?? "" })
        : states[0] === "failed"
          ? reason || undefined
          : undefined,
    },
    {
      id: "watcher",
      label: labels.watcher,
      state: states[1]!,
      detail:
        states[1] === "failed"
          ? reason || undefined
          : typeof job.watchers === "number" && job.watchers > 0
            ? m(msg("{count} active"), { count: job.watchers })
            : undefined,
    },
    {
      id: "ci",
      label: labels.ci,
      state: states[2]!,
      badge: hostBadge,
      detail: needsRoot
        ? m(msg("waiting for root grant"))
        : states[2] === "active"
          ? formatActiveCiDetail(job.waiting, marker)
          : states[2] === "failed"
            ? reason || undefined
            : undefined,
    },
    {
      id: "push",
      label: labels.push,
      state: states[3]!,
      detail: isOnChallengeHold
        ? m(msg("on hold pending agent review"))
        : states[3] === "failed"
          ? reason || m(msg("exit {code}"), { code: pushExit ?? "" })
          : undefined,
    },
    {
      id: "pr",
      label: labels.pr,
      state: states[4]!,
      badge: prBadge,
      href: prUrl ?? undefined,
      detail: states[4] === "failed" ? reason || undefined : undefined,
    },
    {
      id: "merge",
      label: labels.merge,
      state: states[5]!,
      detail: isRetryingRound2
        ? m(msg("base moved; retrying round 2"))
        : states[5] === "active"
          ? job.waiting || undefined
          : states[5] === "failed"
            ? reason || m(msg("exit {code}"), { code: mergeExit ?? "" })
            : !hasDeployStep && isFailed && mergeExit === 0
              ? reason || undefined
              : undefined,
    },
  ];
  if (hasDeployStep) {
    const syncDetail =
      syncExit !== null && syncExit !== 0
        ? job.sync_reason
          ? m(msg("exit {code}: {reason}"), { code: syncExit, reason: job.sync_reason })
          : m(msg("exit {code}"), { code: syncExit })
        : deployExit !== null && deployExit !== 0
          ? m(msg("exit {code}"), { code: deployExit })
          : undefined;
    steps.push({
      id: "land",
      label: labels.land,
      state: states[6]!,
      detail:
        states[6] === "waiting"
          ? m(msg("Post-merge deploy approval"))
          : states[6] === "warning"
            ? syncDetail
            : states[6] === "failed"
              ? (syncDetail ??
                (reason || m(msg("exit {code}"), { code: syncExit ?? deployExit ?? "" })))
              : undefined,
    });
  }
  return stopped
    ? steps.map((step) => (step.state === "stopped" ? { ...step, detail: reason } : step))
    : steps;
}
