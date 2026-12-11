import { formatFailedAttemptRecovery } from "./depsRollback.ts";
import {
  ACTIVE_DEP_ATTEMPT_STATES,
  DEP_DAY_S,
  type DepReportRecord,
  type DepRepoState,
  type RecordedReportDecision,
} from "./depsTypes.ts";

export interface DepsDecideResult {
  readonly ok: boolean;
  readonly idempotent?: boolean | undefined;
  readonly attemptId?: string | undefined;
  readonly message?: string | undefined;
  readonly error?: string | undefined;
  readonly errorCode?:
    | "invalid_input"
    | "stale_report"
    | "conflict"
    | "active_attempt"
    | "already_merged"
    | "files_changed"
    | "approval_denied"
    | undefined;
}

export function isFailedApproveForReport(
  existing: RecordedReportDecision,
  state: DepRepoState | null,
): boolean {
  return (
    existing.decision === "approve" &&
    existing.attemptId !== null &&
    state?.attempt?.id === existing.attemptId &&
    state.attempt.status === "failed"
  );
}

export function formatExistingDecision(
  existing: RecordedReportDecision,
  decision: "approve" | "reject",
  state: DepRepoState | null,
): DepsDecideResult {
  if (isFailedApproveForReport(existing, state)) {
    return {
      ok: false,
      ...(existing.attemptId ? { attemptId: existing.attemptId } : {}),
      errorCode: "active_attempt",
      error: formatFailedAttemptRecovery({
        repo: existing.repo,
        attemptId: existing.attemptId!,
        reportId: state?.report?.id ?? existing.reportId,
        error: state?.attempt?.error,
      }),
    };
  }
  if (existing.decision === decision) {
    return {
      ok: true,
      idempotent: true,
      ...(existing.attemptId ? { attemptId: existing.attemptId } : {}),
      message: existing.message,
    };
  }
  if (
    existing.decision === "approve" &&
    existing.attemptId !== null &&
    state?.attempt?.id === existing.attemptId &&
    ACTIVE_DEP_ATTEMPT_STATES.has(state.attempt.status)
  ) {
    return {
      ok: false,
      error: `Report ${existing.reportId} was already decided as 'approve' (attempt ${existing.attemptId} is ${state.attempt.status}); cancel it with 'ship-queue deps rollback ${existing.attemptId} --reason "<reason>"' or wait for it to finish`,
      errorCode: "conflict",
    };
  }
  return {
    ok: false,
    error: `Report ${existing.reportId} was already decided as '${existing.decision}'; scan again before changing decision`,
    errorCode: "conflict",
  };
}

export function locateAndValidateReport(
  state: DepRepoState | null,
  reportId: string,
  decision: "approve" | "reject",
  now: number,
):
  | {
      readonly ok: true;
      readonly state: DepRepoState;
      readonly report: DepReportRecord;
      readonly isCheckoutReport: boolean;
      readonly checkoutPath?: string | undefined;
    }
  | { readonly ok: false; readonly result: DepsDecideResult } {
  if (!state) {
    return {
      ok: false,
      result: {
        ok: false,
        error: "report is missing, replaced, or older than 24 hours; scan again",
        errorCode: "stale_report",
      },
    };
  }

  let report: DepReportRecord | undefined =
    state.report?.id === reportId ? state.report : undefined;
  let isCheckoutReport = false;
  let checkoutPath: string | undefined;
  if (!report && state.checkouts) {
    for (const [candidatePath, candidate] of Object.entries(state.checkouts)) {
      if (candidate.id === reportId) {
        report = candidate;
        isCheckoutReport = true;
        checkoutPath = candidatePath;
        break;
      }
    }
  }

  if (!report || !Number.isFinite(report.created) || report.created < now - DEP_DAY_S) {
    return {
      ok: false,
      result: {
        ok: false,
        error: "report is missing, replaced, or older than 24 hours; scan again",
        errorCode: "stale_report",
      },
    };
  }
  if (
    state.attempt &&
    ACTIVE_DEP_ATTEMPT_STATES.has(state.attempt.status) &&
    !(state.attempt.auto && state.attempt.status === "failed") &&
    !(decision === "reject" && state.attempt.status === "failed")
  ) {
    return {
      ok: false,
      result: {
        ok: false,
        error:
          state.attempt.status === "failed"
            ? formatFailedAttemptRecovery({
                repo: state.repo,
                attemptId: state.attempt.id,
                reportId: report.id,
                error: state.attempt.error,
              })
            : `an update attempt (${state.attempt.id}) is ${state.attempt.status}; cancel it with 'ship-queue deps rollback ${state.attempt.id} --reason "<reason>"'`,
        errorCode: "active_attempt",
      },
    };
  }
  if (state.attempt?.status === "merged" && state.attempt.report?.id === report.id) {
    return {
      ok: false,
      result: {
        ok: false,
        error: "this report was already merged; scan again, do not approve or reject it again",
        errorCode: "already_merged",
      },
    };
  }
  if (report.status === "unknown" || report.error) {
    if (report.status !== "incomplete") {
      return {
        ok: false,
        result: {
          ok: false,
          error: "the scan failed; there is no report to decide. Scan again",
          errorCode: "invalid_input",
        },
      };
    }
  }
  if (decision === "approve") {
    if (isCheckoutReport || report.source?.kind === "checkout") {
      return {
        ok: false,
        result: {
          ok: false,
          error: "checkout reports support reject only; scan main for an update approval",
          errorCode: "invalid_input",
        },
      };
    }
    if (
      report.status !== "pending" ||
      !Array.isArray(report.updates) ||
      report.updates.length === 0 ||
      (Array.isArray(report.incomplete) && report.incomplete.length > 0)
    ) {
      return {
        ok: false,
        result: {
          ok: false,
          error: "there is no complete update list to approve",
          errorCode: "invalid_input",
        },
      };
    }
  }
  return { ok: true, state, report, isCheckoutReport, checkoutPath };
}
