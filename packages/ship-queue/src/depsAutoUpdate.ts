// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Bounded automatic dependency approval and end-to-end scheduler pass.
import * as NodePath from "node:path";

import {
  submitReadyDepAttempts,
  type DepsAutoSubmitOptions,
  type SubmittedDepAttempt,
} from "./depsAutoSubmit.ts";
import { normalizeDepRepoKey } from "./depsEcosystems.ts";
import { decideShipQueueDeps } from "./depsEngine.ts";
import { type DepsExceptionOptions, isDepsExemptRepo } from "./depsExceptions.ts";
import { recordDepAttemptOutcome } from "./depsGate.ts";
import { processPendingDepAttempts, type DepsPrepareOptions } from "./depsPrepare.ts";
import { resolveRegisteredRepoPrimary } from "./depsRepoFiles.ts";
import { SqliteDepsStore } from "./depsStore.ts";
import {
  ACTIVE_DEP_ATTEMPT_STATES,
  DEP_DAY_S,
  depFilesEqual,
  type DepReportRecord,
  type DepRepoState,
} from "./depsTypes.ts";
import { isEnded, listJobIds, readJob } from "./jobStore.ts";

export interface DepsAutoUpdateOptions extends DepsPrepareOptions, DepsAutoSubmitOptions {
  readonly maxActiveAutoUpdates?: number | undefined;
  readonly exceptionOptions?: DepsExceptionOptions | undefined;
}

export interface DepsAutoUpdateResult {
  readonly skippedInFlight?: boolean | undefined;
  readonly autoApproved: ReadonlyArray<string>;
  readonly prepared: ReadonlyArray<string>;
  readonly submitted: ReadonlyArray<SubmittedDepAttempt>;
  readonly failed: ReadonlyArray<{ readonly repo: string; readonly error: string }>;
}

const inFlightRoots = new Set<string>();

function nowSec(fn?: () => number): number {
  return fn ? fn() : Math.floor(Date.now() / 1000);
}

function openShipJobsByRepo(queueRoot: string): {
  readonly reposWithOpenJob: ReadonlySet<string>;
  readonly activeAutoJobs: number;
} {
  const reposWithOpenJob = new Set<string>();
  let activeAutoJobs = 0;
  for (const id of listJobIds(queueRoot, { open: true })) {
    const job = readJob(queueRoot, id);
    if (!job || isEnded(job)) continue;
    reposWithOpenJob.add(normalizeDepRepoKey(job.repo));
    if (job.auto_deps) activeAutoJobs += 1;
  }
  return { reposWithOpenJob, activeAutoJobs };
}

function isReportEligibleForAutoApprove(
  state: DepRepoState,
  now: number,
  store: SqliteDepsStore,
): state is DepRepoState & { readonly report: DepReportRecord } {
  const report = state.report;
  if (!report) return false;
  if (report.status !== "pending") return false;
  if (!Array.isArray(report.updates) || report.updates.length === 0) return false;
  if (Array.isArray(report.incomplete) && report.incomplete.length > 0) return false;
  if (report.error) return false;
  if (!Number.isFinite(report.created) || report.created <= now - DEP_DAY_S) return false;
  if (state.decision && state.decision.until > now) return false;
  if (state.attempt && ACTIVE_DEP_ATTEMPT_STATES.has(state.attempt.status)) {
    if (state.attempt.status !== "failed") return false;
    if (state.attempt.report.id === report.id) return false;
    if (depFilesEqual(state.attempt.report.files, report.files)) return false;
  }
  if (store.getDecisionByReportId(report.id)) return false;
  return true;
}

function reconcileEndedAttemptJobs(queueRoot: string, now: number): void {
  const store = new SqliteDepsStore(queueRoot);
  let toReconcile: Array<{
    readonly repo: string;
    readonly jobId: string;
    readonly outcome: "merged" | "failed";
    readonly error?: string | undefined;
  }> = [];
  try {
    for (const s of store.listRepoStates(now)) {
      const attempt = s.attempt;
      if (!attempt?.job || (attempt.status !== "ready" && attempt.status !== "merging")) {
        continue;
      }
      const job = readJob(queueRoot, attempt.job);
      if (!job) {
        toReconcile.push({
          repo: s.repo,
          jobId: attempt.job,
          outcome: "failed",
          error: "job record missing",
        });
      } else if (isEnded(job)) {
        toReconcile.push({
          repo: s.repo,
          jobId: attempt.job,
          outcome: job.state === "done" ? "merged" : "failed",
          ...(job.reason ? { error: job.reason } : {}),
        });
      }
    }
  } finally {
    store.close();
  }
  for (const item of toReconcile) {
    recordDepAttemptOutcome({
      queueRoot,
      repo: item.repo,
      jobId: item.jobId,
      outcome: item.outcome,
      ...(item.error ? { error: item.error } : {}),
      nowEpochSec: () => now,
    });
  }
}

export async function autoApproveDueDepReports(options: DepsAutoUpdateOptions): Promise<{
  readonly approved: ReadonlyArray<string>;
  readonly failed: ReadonlyArray<{ readonly repo: string; readonly error: string }>;
}> {
  const maxActive = Math.max(1, options.maxActiveAutoUpdates ?? 1);
  const now = nowSec(options.nowEpochSec);
  reconcileEndedAttemptJobs(options.queueRoot, now);
  const { reposWithOpenJob, activeAutoJobs } = openShipJobsByRepo(options.queueRoot);
  const approved: string[] = [];
  const failed: Array<{ readonly repo: string; readonly error: string }> = [];

  const store = new SqliteDepsStore(options.queueRoot);
  let activeAutoAttempts = 0;
  let candidates: Array<DepRepoState & { readonly report: DepReportRecord }> = [];
  try {
    store.importLegacyJsonIfNeeded(now);
    const states = store.listRepoStates(now);
    for (const s of states) {
      if (
        s.attempt?.auto &&
        (s.attempt.status === "preparing" ||
          s.attempt.status === "ready" ||
          s.attempt.status === "merging")
      ) {
        activeAutoAttempts += 1;
      }
    }
    const slots = Math.max(0, maxActive - Math.max(activeAutoAttempts, activeAutoJobs));
    if (slots === 0) return { approved, failed };

    candidates = states
      .filter((s): s is DepRepoState & { readonly report: DepReportRecord } => {
        if (isDepsExemptRepo(s.repo, options.exceptionOptions)) return false;
        if (reposWithOpenJob.has(normalizeDepRepoKey(s.repo))) return false;
        if (resolveRegisteredRepoPrimary(options.queueRoot, s.repo) === null) return false;
        return isReportEligibleForAutoApprove(s, now, store);
      })
      .toSorted((a, b) => {
        const aSec = a.report.updates.some((u) => u.isVulnerabilityAlert);
        const bSec = b.report.updates.some((u) => u.isVulnerabilityAlert);
        if (aSec !== bSec) return aSec ? -1 : 1;
        if (a.holding !== b.holding) return a.holding ? -1 : 1;
        if (a.report.created !== b.report.created) return a.report.created - b.report.created;
        return a.repo.localeCompare(b.repo);
      })
      .slice(0, slots);
  } finally {
    store.close();
  }

  for (const state of candidates) {
    const primary = resolveRegisteredRepoPrimary(options.queueRoot, state.repo);
    if (!primary) continue;
    const res = await decideShipQueueDeps(
      {
        queueRoot: options.queueRoot,
        nowEpochSec: options.nowEpochSec,
        run: options.run,
        requestOwnerApproval: async () => ({ ok: true, approvedBy: "auto-deps" }),
      },
      {
        reportId: state.report.id,
        decision: "approve",
        cwd: primary,
        reason: `Automatic dependency update (${state.report.updates.length} updates)`,
        actor: "auto-deps",
        preserveHolding: true,
        auto: true,
      },
    );
    if (res.ok && res.attemptId) {
      approved.push(res.attemptId);
    } else if (!res.ok && res.errorCode !== "files_changed" && res.errorCode !== "stale_report") {
      failed.push({ repo: state.repo, error: res.error ?? "auto-approve failed" });
    }
  }
  return { approved, failed };
}

export async function runDueDepAutoUpdates(
  options: DepsAutoUpdateOptions,
): Promise<DepsAutoUpdateResult> {
  const key = NodePath.resolve(options.queueRoot);
  if (inFlightRoots.has(key)) {
    return { skippedInFlight: true, autoApproved: [], prepared: [], submitted: [], failed: [] };
  }
  inFlightRoots.add(key);
  try {
    const approvedRes = await autoApproveDueDepReports(options);
    const preparedRes = await processPendingDepAttempts(options);
    const submittedRes = await submitReadyDepAttempts(options);
    const failed = [
      ...approvedRes.failed,
      ...preparedRes.failed.map((attemptId) => ({
        repo: attemptId.split(":", 1)[0] ?? attemptId,
        error: `prepare failed for ${attemptId}`,
      })),
      ...submittedRes.failed,
    ];
    return {
      autoApproved: approvedRes.approved,
      prepared: preparedRes.prepared,
      submitted: submittedRes.submitted,
      failed,
    };
  } finally {
    inFlightRoots.delete(key);
  }
}
