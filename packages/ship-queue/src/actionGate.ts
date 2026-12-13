// oxlint-disable effecttsgo/global-date -- Bounded owner-action wait (`ACTION_REQUIRED`) with expiry, OSV waiver polling, and non-blocking idle detection.
import { computeOsvWaiverKey } from "@t3tools/guard-protocol/digests";

import type { WireGuardBundle } from "@t3tools/guard-protocol/bundle-inspect";

import { protectedDiffDigest } from "./houseGate.ts";
import { osvWaiverSummary } from "./houseStagesHelpers.ts";
import { appendLog, cancelRequested, updateJob } from "./jobStore.ts";
import type { JobRecord, ShipQueueDeps } from "./types.ts";

/** Fallback deadline for a job parked before the broker opened its approval request (4 hours); the queue keeps asking until then, and an opened request uses the broker's own window (5 minutes by default). */
export const DEFAULT_ACTION_WAIT_MS = 4 * 60 * 60_000;
/** Grace past the broker's `expires_at` so a last-second approval click never races auto-expiry. */
export const ACTION_EXPIRY_GRACE_MS = 5_000;
const ACTION_RECHECK_MS = 10_000;

const lastActionCheck = new Map<string, string>();

export type ParkedActionOutcome =
  | { readonly kind: "approved" }
  | { readonly kind: "stale"; readonly detail: string }
  | { readonly kind: "blocked" }
  | {
      readonly kind: "fail";
      readonly reason: "action_denied";
      readonly detail: string;
      readonly ownerReason: string | undefined;
    }
  | {
      readonly kind: "fail";
      readonly reason: "action_expired" | "unbound";
      readonly detail: string;
    };

function elapsedMs(from: string | undefined, to: string): number {
  const a = from ? Date.parse(from) : Number.NaN;
  const b = Date.parse(to);
  return Number.isFinite(a) && Number.isFinite(b) ? b - a : 0;
}

/** Clears per-job poll throttling state once a job leaves `waiting_for: "action"`. */
export function clearActionCheckState(jobId: string): void {
  lastActionCheck.delete(jobId);
}

/** Computes the effective ISO deadline for a job parked on `waiting_for: "action"`. */
export function resolveActionDeadlineIso(job: JobRecord): string | null {
  if (job.action_expires_at && Number.isFinite(Date.parse(job.action_expires_at))) {
    return job.action_expires_at;
  }
  const anchor = job.waiting_since ?? job.submitted_at;
  const anchorMs = Date.parse(anchor);
  if (!Number.isFinite(anchorMs)) return null;
  return new Date(anchorMs + DEFAULT_ACTION_WAIT_MS).toISOString();
}

/** True while a job parked on `waiting_for: "action"` does not need immediate worker attention, letting sibling PRs advance. */
export function isActionHoldIdle(deps: ShipQueueDeps, job: JobRecord): boolean {
  if (job.state !== "waiting" || job.waiting_for !== "action") return false;
  if (cancelRequested(deps.root, job.id)) return false;
  const now = deps.clock.now();
  const deadlineIso = resolveActionDeadlineIso(job);
  const nowMs = Date.parse(now);
  const deadlineMs = deadlineIso ? Date.parse(deadlineIso) : Number.NaN;
  if (Number.isFinite(nowMs) && Number.isFinite(deadlineMs) && nowMs >= deadlineMs) return false;
  const last = lastActionCheck.get(job.id);
  if (last === undefined) return false;
  return elapsedMs(last, now) < ACTION_RECHECK_MS;
}

/** Parks a job on `waiting_for: "action"` with an explicit deadline so missed approvals auto-fail. */
export function parkJobOnAction(
  deps: ShipQueueDeps,
  job: JobRecord,
  action: {
    readonly digestChanged: boolean;
    readonly actionKind?: "bundle" | "osv" | undefined;
    readonly osvAdvisories?: ReadonlyArray<string> | undefined;
    readonly requestId?: string | undefined;
    readonly expiresAt?: string | undefined;
  },
): JobRecord {
  const now = deps.clock.now();
  lastActionCheck.set(job.id, now);
  if (job.waiting_for === "action" && !action.digestChanged && job.action_expires_at) {
    return updateJob(deps.root, job.id, {
      state: "waiting",
      waiting_for: "action",
      ...(action.actionKind ? { action_kind: action.actionKind } : {}),
      ...(action.osvAdvisories ? { action_osv_advisories: action.osvAdvisories } : {}),
      ...(action.requestId ? { action_request_id: action.requestId } : {}),
    });
  }
  const nowMs = Date.parse(now);
  const brokerExpiresMs = action.expiresAt ? Date.parse(action.expiresAt) : Number.NaN;
  const deadlineMs = Number.isFinite(brokerExpiresMs)
    ? brokerExpiresMs + ACTION_EXPIRY_GRACE_MS
    : (Number.isFinite(nowMs) ? nowMs : Date.now()) + DEFAULT_ACTION_WAIT_MS;
  return updateJob(deps.root, job.id, {
    state: "waiting",
    waiting_for: "action",
    waiting_since: now,
    ...(action.actionKind ? { action_kind: action.actionKind } : {}),
    ...(action.osvAdvisories ? { action_osv_advisories: action.osvAdvisories } : {}),
    action_request_id: action.requestId,
    action_expires_at: new Date(deadlineMs).toISOString(),
  });
}

/**
 * Checks a job parked on `waiting_for: "action"`.
 * Resumes immediately once granted, fails immediately on explicit owner denial (`action_denied`),
 * and auto-fails once the approval window expires (`action_expired`) after one final grant check.
 */
export async function checkParkedAction(
  deps: ShipQueueDeps,
  job: JobRecord,
): Promise<ParkedActionOutcome> {
  const now = deps.clock.now();
  const deadlineIso = resolveActionDeadlineIso(job);
  const nowMs = Date.parse(now);
  const deadlineMs = deadlineIso ? Date.parse(deadlineIso) : Number.NaN;
  const expired = Number.isFinite(nowMs) && Number.isFinite(deadlineMs) && nowMs >= deadlineMs;

  const last = lastActionCheck.get(job.id);
  if (!expired && last !== undefined && elapsedMs(last, now) < ACTION_RECHECK_MS) {
    return { kind: "blocked" };
  }
  lastActionCheck.set(job.id, now);

  if (!job.rebased_onto || !job.action_digest) {
    clearActionCheckState(job.id);
    return { kind: "stale", detail: STALE_DETAIL };
  }

  let grant;
  let target: { readonly bundle: WireGuardBundle } | { readonly advisories: ReadonlyArray<string> };
  if (job.action_kind === "osv") {
    const advisories = job.action_osv_advisories ?? [];
    if (
      advisories.length === 0 ||
      computeOsvWaiverKey(advisories) !== job.action_digest ||
      !deps.guard.checkOsvWaiver
    ) {
      clearActionCheckState(job.id);
      return { kind: "stale", detail: STALE_DETAIL };
    }
    target = { advisories };
    grant = await deps.guard.checkOsvWaiver({
      worktree: job.worktree,
      branch: job.branch,
      advisories,
      jobId: job.id,
      consume: false,
      ...(job.action_request_id ? { requestId: job.action_request_id } : {}),
    });
  } else {
    const bundle = await deps.guard.inspect({
      worktree: job.worktree,
      branch: job.branch,
      baseRef: job.rebased_onto,
      repo: job.repo,
    });
    if (!bundle || protectedDiffDigest(bundle) !== job.action_digest) {
      clearActionCheckState(job.id);
      return { kind: "stale", detail: STALE_DETAIL };
    }
    target = { bundle };
    grant = await deps.guard.check({
      worktree: job.worktree,
      branch: job.branch,
      bundle,
      jobId: job.id,
      consume: false,
      ...(job.action_request_id ? { requestId: job.action_request_id } : {}),
    });
  }

  const label = job.action_kind === "osv" ? "OSV waiver" : "protected diff";
  if (grant.ok) {
    clearActionCheckState(job.id);
    return { kind: "approved" };
  }
  if (grant.requestStatus === "unbound") {
    clearActionCheckState(job.id);
    return { kind: "fail", reason: "unbound", detail: UNBOUND_DETAIL };
  }
  if (grant.requestStatus === "denied") {
    clearActionCheckState(job.id);
    const why = grant.reason ? `: ${grant.reason}` : "";
    return {
      kind: "fail",
      reason: "action_denied",
      detail: `owner denied ${label} approval at ${now}${why}; failing job`,
      ownerReason: grant.reason?.trim() || undefined,
    };
  }
  if (!expired && (grant.requestStatus === "unknown" || !job.action_request_id)) {
    await askOwnerAgain(deps, job, target);
    return { kind: "blocked" };
  }
  if (grant.requestStatus === "expired" || expired) {
    clearActionCheckState(job.id);
    const at = grant.requestStatus === "expired" ? now : (deadlineIso ?? now);
    return {
      kind: "fail",
      reason: "action_expired",
      detail: `owner ${label} approval window expired at ${at}; failing job (resubmit when ready)`,
    };
  }
  return { kind: "blocked" };
}

const STALE_DETAIL =
  "the job no longer has the protected change the owner was asked to approve, so it goes on without that approval and the house stages check it again";

const UNBOUND_DETAIL =
  "unbound: this job is not bound to a verified agent thread, so the queue cannot ask the owner to approve its protected change. `ship-queue submit` binds a job only when it runs inside a T3 Code agent thread while T3 Code is running. Fix: run `ship-queue submit` again from your agent thread's shell; it prints a warning when the bind fails";

async function askOwnerAgain(
  deps: ShipQueueDeps,
  job: JobRecord,
  target: { readonly bundle: WireGuardBundle } | { readonly advisories: ReadonlyArray<string> },
): Promise<void> {
  const base = { worktree: job.worktree, branch: job.branch, jobId: job.id };
  const asked =
    "bundle" in target
      ? await deps.guard.request?.({ ...base, bundle: target.bundle })
      : await deps.guard.requestOsvWaiver?.({
          ...base,
          advisories: target.advisories,
          summary: osvWaiverSummary(target.advisories),
        });
  if (!asked?.ok || !asked.requestId) return;
  parkJobOnAction(deps, job, {
    digestChanged: true,
    actionKind: "bundle" in target ? "bundle" : "osv",
    ...("advisories" in target ? { osvAdvisories: target.advisories } : {}),
    requestId: asked.requestId,
    expiresAt: asked.expiresAt,
  });
  appendLog(
    deps.root,
    job.id,
    `the broker had no open approval request for this job, so the queue asked the owner again (request ${asked.requestId})`,
  );
}
