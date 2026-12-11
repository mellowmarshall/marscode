// @effect-diagnostics nodeBuiltinImport:off globalDate:off
import * as NodePath from "node:path";

import { DEP_SCAN_INFLIGHT_S } from "./depsScan.ts";
import { formatFailedAttemptRecovery } from "./depsRollback.ts";
import { SqliteDepsStore } from "./depsStore.ts";
import { cancelRequested } from "./jobStore.ts";
import type { JobRecord, ShipQueueDeps } from "./types.ts";

/** Default owner wait window for a job parked on `waiting_for: "dependencies"` (10 minutes). */
export const DEFAULT_DEPS_WAIT_MS = 10 * 60_000;
const DEPS_RECHECK_MS = 10_000;
const lastDepsCheck = new Map<string, string>();

export interface PriorDepsHold {
  readonly waitingSince?: string | undefined;
  readonly depsExpiresAt?: string | undefined;
}

function elapsedMs(from: string | undefined, to: string): number {
  const a = from ? Date.parse(from) : Number.NaN;
  const b = Date.parse(to);
  return Number.isFinite(a) && Number.isFinite(b) ? b - a : 0;
}

export function clearDepsCheckState(jobId: string): void {
  lastDepsCheck.delete(jobId);
}

export function markDepsChecked(jobId: string, nowIso: string): void {
  lastDepsCheck.set(jobId, nowIso);
}

export function clockNowMs(deps: ShipQueueDeps): number {
  const ms = Date.parse(deps.clock.now());
  return Number.isFinite(ms) ? ms : Date.now();
}

/** Computes the effective ISO deadline for a job parked on `waiting_for: "dependencies"`. */
export function resolveDepsDeadlineIso(job: JobRecord): string | null {
  if (job.deps_expires_at && Number.isFinite(Date.parse(job.deps_expires_at))) {
    return job.deps_expires_at;
  }
  const anchor = job.waiting_since ?? job.submitted_at;
  const anchorMs = Date.parse(anchor);
  if (!Number.isFinite(anchorMs)) return null;
  return new Date(anchorMs + DEFAULT_DEPS_WAIT_MS).toISOString();
}

/** True while a dependency-held job was recently checked and needs no worker action, letting unrelated/exempt jobs run. */
export function isDepsHoldIdle(deps: ShipQueueDeps, job: JobRecord): boolean {
  if (job.state !== "waiting" || job.waiting_for !== "dependencies") return false;
  if (cancelRequested(deps.root, job.id)) return false;
  const now = deps.clock.now();
  const deadlineIso = resolveDepsDeadlineIso(job);
  const nowMs = Date.parse(now);
  const deadlineMs = deadlineIso ? Date.parse(deadlineIso) : Number.NaN;
  if (Number.isFinite(nowMs) && Number.isFinite(deadlineMs) && nowMs >= deadlineMs) return false;
  const last = lastDepsCheck.get(job.id);
  if (last === undefined) return false;
  return elapsedMs(last, now) < DEPS_RECHECK_MS;
}

export function formatDepsHoldLogLine(
  queueRoot: string,
  repoKey: string,
  reason: string,
  deadlineIso: string,
  reheld: boolean,
): string {
  const prefix = reheld ? "job re-held by dependency gate" : "job held by dependency gate";
  if (!reason.startsWith("failed_attempt:")) {
    return `${prefix} (${reason}); decide in MarsCode before ${deadlineIso} or run: ship-queue deps status ${repoKey}`;
  }
  const attemptId = reason.slice("failed_attempt:".length);
  const store = new SqliteDepsStore(queueRoot);
  try {
    const state = store.getRepoState(repoKey);
    const attempt = state?.attempt?.id === attemptId ? state.attempt : undefined;
    const recovery = formatFailedAttemptRecovery({
      repo: repoKey,
      attemptId,
      reportId: attempt?.report?.id ?? state?.report?.id,
      error: attempt?.error,
    });
    return `${prefix} (${reason}, deadline ${deadlineIso}): ${recovery}`;
  } finally {
    store.close();
  }
}

export function readDepsWaitActivity(
  queueRoot: string,
  repoKey: string,
  worktree: string,
  nowSec: number,
): { readonly scanInFlight: boolean; readonly latestReportCreatedMs: number | null } {
  const store = new SqliteDepsStore(queueRoot);
  try {
    const state = store.getRepoState(repoKey);
    const scanStarted = state?.scanStarted;
    const scanInFlight =
      typeof scanStarted === "number" && scanStarted > nowSec - DEP_SCAN_INFLIGHT_S;
    const resolvedWorktree = worktree.trim() ? NodePath.resolve(worktree) : "";
    const checkoutCreated = resolvedWorktree
      ? state?.checkouts?.[resolvedWorktree]?.created
      : undefined;
    const mainCreated = state?.report?.created;
    const newestSec = Math.max(
      typeof checkoutCreated === "number" && Number.isFinite(checkoutCreated) ? checkoutCreated : 0,
      typeof mainCreated === "number" && Number.isFinite(mainCreated) ? mainCreated : 0,
    );
    return { scanInFlight, latestReportCreatedMs: newestSec > 0 ? newestSec * 1000 : null };
  } finally {
    store.close();
  }
}
