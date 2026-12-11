// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Native dependency hold engine: content-bound pre-approval validation and atomic SQLite idempotency.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  formatExistingDecision,
  isFailedApproveForReport,
  locateAndValidateReport,
  type DepsDecideResult,
} from "./depsDecisionRules.ts";
import { normalizeDepRepoKey } from "./depsEcosystems.ts";
import { type DepsExceptionOptions, isDepsExemptRepo } from "./depsExceptions.ts";
import {
  computeReportDigest,
  readRegisteredRepoDependencyFiles,
  readRepoDependencyFilesAtRef,
  resolveRegisteredRepoPrimary,
} from "./depsRepoFiles.ts";
import { guardProtocolOwnerApproval, type DepsEngineOptions } from "./depsRollback.ts";
import { isSqliteUniqueConstraintError, SqliteDepsStore } from "./depsStore.ts";
import {
  DEP_DAY_S,
  DEP_REPORT_ID_RE,
  DEP_REPO_NAME_RE,
  depFilesEqual,
  reportDeferredFindingKeys,
  summarizeDepRepoState,
  type DepRepoState,
  type DepRepoSummary,
  type RecordedReportDecision,
} from "./depsTypes.ts";
import { isEnded, listJobIds, readJob } from "./jobStore.ts";

function nowSec(fn?: () => number): number {
  return fn ? fn() : Math.floor(Date.now() / 1000);
}

const EMPTY_ACTIVE_WORKTREES: ReadonlySet<string> = new Set();

function listOpenWorktreesByRepo(queueRoot: string): ReadonlyMap<string, ReadonlySet<string>> {
  const byRepo = new Map<string, Set<string>>();
  for (const id of listJobIds(queueRoot, { open: true })) {
    const job = readJob(queueRoot, id);
    if (!job || isEnded(job) || !job.worktree?.trim()) continue;
    const repoKey = normalizeDepRepoKey(job.repo);
    let set = byRepo.get(repoKey);
    if (!set) {
      set = new Set<string>();
      byRepo.set(repoKey, set);
    }
    set.add(NodePath.resolve(job.worktree));
  }
  return byRepo;
}

/** Reads every repo's dependency summary directly from SQLite (importing legacy state.json if present). */
export function listShipQueueDeps(
  queueRoot: string,
  nowEpochSec?: () => number,
  exceptionOptions?: DepsExceptionOptions,
): { readonly queueRoot: string; readonly repos: ReadonlyArray<DepRepoSummary> } {
  const store = new SqliteDepsStore(queueRoot);
  try {
    const now = nowSec(nowEpochSec);
    const states = store.listRepoStates(now);
    const activeByRepo = listOpenWorktreesByRepo(queueRoot);
    return {
      queueRoot,
      repos: states.map((s) => {
        const summary = summarizeDepRepoState(
          s,
          now,
          activeByRepo.get(s.repo) ?? EMPTY_ACTIVE_WORKTREES,
        );
        if (!isDepsExemptRepo(s.repo, exceptionOptions)) return summary;
        return { ...summary, exempt: true, active: false, holding: false };
      }),
    };
  } finally {
    store.close();
  }
}

/**
 * Decides a dependency report idempotently per `reportId`.
 * Validates report existence, age, `origin/main` drift, and content digest BEFORE owner approval,
 * then commits fresh state atomically inside `BEGIN IMMEDIATE`.
 */
export async function decideShipQueueDeps(
  options: DepsEngineOptions,
  input: {
    readonly reportId: string;
    readonly decision: "approve" | "reject";
    readonly cwd: string;
    readonly reason?: string | undefined;
    readonly threadId?: string | undefined;
    readonly actor?: string | undefined;
    readonly preserveHolding?: boolean | undefined;
    readonly auto?: boolean | undefined;
  },
): Promise<DepsDecideResult> {
  if (!DEP_REPORT_ID_RE.test(input.reportId)) {
    return { ok: false, error: "Invalid dependency report ID", errorCode: "invalid_input" };
  }
  const repo = normalizeDepRepoKey(input.reportId.split(":", 1)[0] ?? "");
  if (!DEP_REPO_NAME_RE.test(repo)) {
    return { ok: false, error: "Invalid repository name", errorCode: "invalid_input" };
  }

  const now = nowSec(options.nowEpochSec);
  const store = new SqliteDepsStore(options.queueRoot);
  try {
    store.importLegacyJsonIfNeeded(now);

    const preState = store.getRepoState(repo);
    const existing = store.getDecisionByReportId(input.reportId);
    if (
      existing &&
      !(input.decision === "reject" && isFailedApproveForReport(existing, preState))
    ) {
      return formatExistingDecision(existing, input.decision, preState);
    }

    const checked = locateAndValidateReport(preState, input.reportId, input.decision, now);
    if (!checked.ok) return checked.result;
    const { report, isCheckoutReport, checkoutPath } = checked;

    const fileReader =
      options.readCurrentFiles ??
      (isCheckoutReport && checkoutPath && NodeFS.existsSync(checkoutPath)
        ? async (_r: string, ref: string) =>
            (await readRepoDependencyFilesAtRef({ repoDir: checkoutPath, ref, run: options.run }))
              .files
        : resolveRegisteredRepoPrimary(options.queueRoot, repo)
          ? (r: string, ref: string) =>
              readRegisteredRepoDependencyFiles({
                queueRoot: options.queueRoot,
                repo: r,
                ref,
                run: options.run,
              })
          : undefined);

    if (fileReader && report.files && Object.keys(report.files).length > 0) {
      // Main reports always validate against live `origin/main` to catch post-scan drift.
      const ref =
        !isCheckoutReport && report.source?.kind !== "checkout"
          ? "origin/main"
          : (report.source?.commit ?? "HEAD");
      let currentFiles: Readonly<Record<string, string>>;
      try {
        currentFiles = await fileReader(repo, ref);
      } catch (err) {
        return {
          ok: false,
          error: `cannot verify current dependency files at ${ref}: ${err instanceof Error ? err.message : String(err)}`,
          errorCode: "files_changed",
        };
      }
      if (!depFilesEqual(currentFiles, report.files)) {
        return {
          ok: false,
          error: "report dependency files differ from current main; scan again before deciding",
          errorCode: "files_changed",
        };
      }
    }

    const reportDigest = computeReportDigest(report);
    const approveFn = options.requestOwnerApproval ?? guardProtocolOwnerApproval;
    const reason =
      input.reason?.trim() || `Dependency decision (${input.decision} ${input.reportId})`;
    const approval = await approveFn({
      action: "decide",
      reportId: input.reportId,
      repo,
      decision: input.decision,
      reportDigest,
      command: ["ship-queue", "deps", "decide", input.reportId, input.decision, reportDigest],
      cwd: input.cwd,
      reason,
      threadId: input.threadId,
    });
    if (!approval.ok) {
      return {
        ok: false,
        error: approval.error ?? "host guard refused the human decision",
        errorCode: "approval_denied",
      };
    }

    const actor = input.actor ?? approval.approvedBy ?? "human";
    const commitNow = nowSec(options.nowEpochSec);
    try {
      return store.runInImmediateTransaction((): DepsDecideResult => {
        const latestState = store.getRepoState(repo);
        const raced = store.getDecisionByReportId(input.reportId);
        const supersedesFailedApprove =
          raced !== null &&
          input.decision === "reject" &&
          isFailedApproveForReport(raced, latestState);
        if (raced && !supersedesFailedApprove) {
          return formatExistingDecision(raced, input.decision, latestState);
        }

        const fresh = locateAndValidateReport(
          latestState,
          input.reportId,
          input.decision,
          commitNow,
        );
        if (!fresh.ok) return fresh.result;
        if (computeReportDigest(fresh.report) !== reportDigest) {
          return {
            ok: false,
            error: "report changed while awaiting owner approval; scan and decide again",
            errorCode: "files_changed",
          };
        }

        let nextState: DepRepoState;
        let attemptId: string | null = null;
        let message: string;
        if (input.decision === "reject") {
          const deferredKeys = reportDeferredFindingKeys(fresh.report);
          const deferredField = deferredKeys.length > 0 ? { deferredKeys } : {};
          if (fresh.isCheckoutReport) {
            const kept = (fresh.state.checkoutDecisions ?? []).filter((d) => d.until > commitNow);
            nextState = {
              ...fresh.state,
              holding: true,
              checkoutDecisions: [
                ...kept,
                {
                  kind: "reject",
                  until: commitNow + DEP_DAY_S,
                  files: fresh.report.files ?? {},
                  report: fresh.report.id,
                  ...deferredField,
                },
              ],
            };
            message = "Deferred for 24 hours, for this checkout's dependency set only.";
          } else {
            const { attempt: _dropped, ...rest } = fresh.state;
            nextState = {
              ...rest,
              holding: true,
              decision: {
                kind: "reject",
                until: commitNow + DEP_DAY_S,
                files: fresh.report.files ?? {},
                ...deferredField,
              },
            };
            message = "Deferred for 24 hours. Normal shipping checks still apply.";
          }
        } else {
          const token = options.makeAttemptToken
            ? options.makeAttemptToken()
            : NodeCrypto.randomBytes(8).toString("hex");
          attemptId = `${repo}:${token}`;
          const { decision: _dropped, ...rest } = fresh.state;
          const nextHolding = input.preserveHolding ? fresh.state.holding : true;
          nextState = {
            ...rest,
            holding: nextHolding,
            attempt: {
              id: attemptId,
              status: "preparing",
              created: commitNow,
              report: fresh.report,
              ...(input.auto ? { auto: true } : {}),
            },
          };
          message = nextHolding
            ? `Approved ${attemptId}; shipping stays blocked.`
            : `Auto-approved ${attemptId}; preparing update in background.`;
        }

        const decisionRecord: RecordedReportDecision = {
          reportId: input.reportId,
          repo,
          decision: input.decision,
          attemptId,
          decidedAt: commitNow,
          actor,
          reason,
          message,
        };
        store.appendAudit({
          repo,
          action: input.decision,
          targetId: input.reportId,
          reason,
          actor,
          nowEpochSec: commitNow,
        });
        if (supersedesFailedApprove) store.upsertDecisionRow(decisionRecord);
        else store.insertDecisionRow(decisionRecord);
        store.saveRepoState(nextState, commitNow);
        return {
          ok: true,
          idempotent: false,
          ...(attemptId ? { attemptId } : {}),
          message,
        };
      });
    } catch (err) {
      if (isSqliteUniqueConstraintError(err)) {
        const winner = store.getDecisionByReportId(input.reportId);
        if (winner) return formatExistingDecision(winner, input.decision, store.getRepoState(repo));
      }
      throw err;
    }
  } finally {
    store.close();
  }
}
