// @effect-diagnostics nodeBuiltinImport:off globalDate:off
import * as NodePath from "node:path";

import { normalizeDepRepoKey } from "./depsEcosystems.ts";
import { type DepsExceptionOptions, isDepsExemptRepo } from "./depsExceptions.ts";
import { readRepoDependencyFilesAtRef } from "./depsRepoFiles.ts";
import { DEP_RETRY_FAILED_S } from "./depsScan.ts";
import { SqliteDepsStore } from "./depsStore.ts";
import {
  ACTIVE_DEP_ATTEMPT_STATES,
  DEP_DAY_S,
  depFilesEqual,
  isReportAdvisoriesCoveredByActiveDefer,
  isReportCoveredByActiveDefer,
  type DepReportRecord,
  type DepRepoState,
} from "./depsTypes.ts";
import type { ProcessRunner } from "./types.ts";

function nowSec(fn?: () => number): number {
  return fn ? fn() : Math.floor(Date.now() / 1000);
}

function findMatchingCheckoutReport(
  state: DepRepoState,
  worktree: string,
  files: Readonly<Record<string, string>>,
  now: number,
): DepReportRecord | null {
  if (!state.checkouts) return null;
  const resolved = worktree.trim() ? NodePath.resolve(worktree) : "";
  const direct = resolved ? state.checkouts[resolved] : undefined;
  if (direct && Number.isFinite(direct.created) && direct.created > now - DEP_DAY_S) {
    if (depFilesEqual(direct.files, files)) return direct;
    if (
      direct.status === "unknown" &&
      Boolean(direct.error) &&
      direct.created > now - DEP_RETRY_FAILED_S
    ) {
      return direct;
    }
  }
  let newest: DepReportRecord | null = null;
  for (const rep of Object.values(state.checkouts)) {
    if (!Number.isFinite(rep.created) || rep.created <= now - DEP_DAY_S) continue;
    if (!depFilesEqual(rep.files, files)) continue;
    if (!newest || rep.created > newest.created) newest = rep;
  }
  return newest;
}

export function evaluateDepsGate(input: {
  readonly queueRoot: string;
  readonly repo: string;
  readonly jobId: string;
  readonly worktree: string;
  readonly files: Readonly<Record<string, string>>;
  readonly nowEpochSec?: (() => number) | undefined;
  readonly exceptionOptions?: DepsExceptionOptions | undefined;
}): { readonly allowed: boolean; readonly reason: string } {
  const now = nowSec(input.nowEpochSec);
  const repoKey = normalizeDepRepoKey(input.repo);
  if (isDepsExemptRepo(repoKey, input.exceptionOptions)) {
    return { allowed: true, reason: "exempt" };
  }
  const store = new SqliteDepsStore(input.queueRoot);
  try {
    store.importLegacyJsonIfNeeded(now);
    const state = store.getRepoState(repoKey);
    if (!state || !state.holding) {
      return { allowed: true, reason: "hold_inactive" };
    }
    const attempt = state.attempt;
    if (
      attempt &&
      ACTIVE_DEP_ATTEMPT_STATES.has(attempt.status) &&
      !(attempt.auto && attempt.status === "failed")
    ) {
      const ok =
        attempt.job === input.jobId &&
        (attempt.status === "ready" ||
          attempt.status === "failed" ||
          attempt.status === "merging") &&
        depFilesEqual(input.files, attempt.expected);
      return ok
        ? { allowed: true, reason: "approved_updater" }
        : {
            allowed: false,
            reason:
              attempt.status === "failed"
                ? `failed_attempt:${attempt.id}`
                : `active_attempt:${attempt.id}`,
          };
    }
    if (
      state.decision &&
      state.decision.until > now &&
      depFilesEqual(state.decision.files, input.files)
    ) {
      return { allowed: true, reason: `decision:${state.decision.kind}` };
    }
    if (
      state.checkoutDecisions?.some((d) => d.until > now && depFilesEqual(d.files, input.files))
    ) {
      return { allowed: true, reason: "checkout_decision:reject" };
    }
    const mainCleanAndFresh =
      state.report?.status === "clean" &&
      Boolean(state.report.lookup) &&
      state.report.created > now - DEP_DAY_S;
    if (mainCleanAndFresh && depFilesEqual(state.report?.files, input.files)) {
      return { allowed: true, reason: "clean_report" };
    }
    const checkoutReport = findMatchingCheckoutReport(state, input.worktree, input.files, now);
    if (checkoutReport) {
      if (
        checkoutReport.status === "clean" &&
        Boolean(checkoutReport.lookup) &&
        depFilesEqual(checkoutReport.files, input.files)
      ) {
        return { allowed: true, reason: "clean_checkout_report" };
      }
      if (isReportCoveredByActiveDefer(state, checkoutReport, now)) {
        return { allowed: true, reason: "checkout_decision:deferred_findings" };
      }
      return { allowed: false, reason: `decision_required:${checkoutReport.id}` };
    }
    if (
      state.report &&
      state.report.created > now - DEP_DAY_S &&
      depFilesEqual(state.report.files, input.files) &&
      isReportCoveredByActiveDefer(state, state.report, now)
    ) {
      return { allowed: true, reason: "decision:deferred_findings" };
    }
    const mainDecided = Boolean(state.decision && state.decision.until > now);
    if (mainCleanAndFresh || mainDecided) {
      return { allowed: false, reason: "checkout_scan_required" };
    }
    return {
      allowed: false,
      reason: state.report?.id ? `decision_required:${state.report.id}` : "scan_required",
    };
  } finally {
    store.close();
  }
}

export async function isJobAdvisoriesDeferred(input: {
  readonly queueRoot: string;
  readonly repo: string;
  readonly worktree: string;
  readonly commitRef: string;
  readonly advisories: ReadonlyArray<string>;
  readonly run: ProcessRunner;
  readonly nowEpochSec?: (() => number) | undefined;
  readonly exceptionOptions?: DepsExceptionOptions | undefined;
}): Promise<boolean> {
  if (input.advisories.length === 0) return false;
  const now = nowSec(input.nowEpochSec);
  const repoKey = normalizeDepRepoKey(input.repo);
  if (isDepsExemptRepo(repoKey, input.exceptionOptions)) return false;
  let files: Readonly<Record<string, string>>;
  try {
    files = (
      await readRepoDependencyFilesAtRef({
        repoDir: input.worktree,
        ref: input.commitRef,
        run: input.run,
      })
    ).files;
  } catch {
    return false;
  }
  const store = new SqliteDepsStore(input.queueRoot);
  try {
    store.importLegacyJsonIfNeeded(now);
    const state = store.getRepoState(repoKey);
    if (!state || !state.holding) return false;
    const checkoutReport = findMatchingCheckoutReport(state, input.worktree, files, now);
    const validCheckout =
      checkoutReport &&
      Number.isFinite(checkoutReport.created) &&
      checkoutReport.created > now - DEP_DAY_S &&
      depFilesEqual(checkoutReport.files, files)
        ? checkoutReport
        : null;
    const validMain =
      state.report &&
      Number.isFinite(state.report.created) &&
      state.report.created > now - DEP_DAY_S &&
      depFilesEqual(state.report.files, files)
        ? state.report
        : null;
    const matchedReport =
      validCheckout && validMain
        ? validCheckout.created >= validMain.created
          ? validCheckout
          : validMain
        : (validCheckout ?? validMain);
    if (!matchedReport) return false;
    return isReportAdvisoriesCoveredByActiveDefer(state, matchedReport, input.advisories, now);
  } catch {
    return false;
  } finally {
    store.close();
  }
}
