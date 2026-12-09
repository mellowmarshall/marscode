// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Dependency scan scheduler and shipping-hold gate evaluation.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { normalizeDepRepoKey } from "./depsEcosystems.ts";
import { type DepsExceptionOptions, isDepsExemptRepo } from "./depsExceptions.ts";
import type { OsvTreeScanResult } from "./depsOsv.ts";
import type { renovateLookup } from "./depsRenovate.ts";
import {
  defaultScanRepo,
  readRepoDependencyFilesAtRef,
  resolveRegisteredRepoPrimary,
} from "./depsRepoFiles.ts";
import { SqliteDepsStore } from "./depsStore.ts";
import {
  ACTIVE_DEP_ATTEMPT_STATES,
  DEP_DAY_S,
  DEP_REPO_NAME_RE,
  depFilesEqual,
  isReportAdvisoriesCoveredByActiveDefer,
  isReportCoveredByActiveDefer,
  type DepReportRecord,
  type DepRepoState,
} from "./depsTypes.ts";
import type { ProcessRunner } from "./types.ts";

export const DEP_RESCAN_INTERVAL_S = 20 * 3600;
export const DEP_RETRY_FAILED_S = 45 * 60;
/** Retry cadence for a report with failed lookups: an incomplete report never admits a job. */
export const DEP_RETRY_INCOMPLETE_S = 4 * 3600;
export const DEP_SCAN_INFLIGHT_S = 3600;
export const DEP_SCAN_DEFAULT_CONCURRENCY = 3;

export interface DepsScanOutcome {
  readonly ok: boolean;
  readonly skipped?: boolean | undefined;
  readonly report?: DepReportRecord | undefined;
  readonly error?: string | undefined;
}

export interface DepsScanOptions {
  readonly queueRoot: string;
  readonly nowEpochSec?: (() => number) | undefined;
  readonly run?: ProcessRunner | undefined;
  readonly runRepoScan?:
    | ((repo: string, checkout?: string) => Promise<DepReportRecord>)
    | undefined;
  readonly lookup?: typeof renovateLookup | undefined;
  readonly osvScan?: ((input: { readonly tree: string }) => Promise<OsvTreeScanResult>) | undefined;
  readonly concurrency?: number | undefined;
  readonly exceptionOptions?: DepsExceptionOptions | undefined;
  readonly onClaim?:
    | ((claim: { readonly started: boolean; readonly reason?: string }) => void)
    | undefined;
}

function nowSec(fn?: () => number): number {
  return fn ? fn() : Math.floor(Date.now() / 1000);
}

function stableDigest(value: unknown): string {
  return NodeCrypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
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

function clearScanStarted(
  store: SqliteDepsStore,
  repo: string,
  fallback: DepRepoState,
  now: number,
): void {
  store.runInImmediateTransaction(() => {
    const latest = store.getRepoState(repo) ?? fallback;
    if (latest.scanStarted === undefined) return;
    const { scanStarted: _cleared, ...withoutStarted } = latest;
    store.saveRepoState(withoutStarted, now);
  });
}

export async function scanShipQueueDepsRepo(
  options: DepsScanOptions,
  input: {
    readonly repo: string;
    readonly checkout?: string | undefined;
    readonly checkoutRef?: string | undefined;
    readonly due?: boolean | undefined;
  },
): Promise<DepsScanOutcome> {
  const repo = normalizeDepRepoKey(input.repo);
  if (!DEP_REPO_NAME_RE.test(repo)) {
    return { ok: false, error: "Invalid repository name" };
  }
  if (input.due && isDepsExemptRepo(repo, options.exceptionOptions)) {
    options.onClaim?.({ started: false, reason: "exempt" });
    return { ok: true, skipped: true };
  }
  const now = nowSec(options.nowEpochSec);
  const store = new SqliteDepsStore(options.queueRoot);
  try {
    store.importLegacyJsonIfNeeded(now);

    const claim = store.runInImmediateTransaction(
      ():
        | {
            readonly status: "skip";
            readonly reason: string;
            readonly report?: DepReportRecord | undefined;
          }
        | { readonly status: "claimed"; readonly current: DepRepoState } => {
        const current = store.getRepoState(repo) ?? { repo, holding: false };
        const lastReport = current.report;
        // A scan that could not run retries soon; one whose lookup failed for some dependency
        // retries on a longer cadence, since a private or git dependency may fail every time.
        const retryAfter =
          lastReport?.status === "incomplete"
            ? DEP_RETRY_INCOMPLETE_S
            : lastReport?.error || lastReport?.status === "unknown"
              ? DEP_RETRY_FAILED_S
              : DEP_RESCAN_INTERVAL_S;
        // A report that never asked upstream (the earlier scanner's) is due at once; a failed scan
        // still waits its retry interval.
        const assessed = Boolean(lastReport?.lookup) || lastReport?.status === "unknown";
        if (input.due && lastReport && assessed && lastReport.created > now - retryAfter) {
          return { status: "skip", reason: "scanned recently", report: lastReport };
        }
        const blocksScan =
          current.attempt !== undefined &&
          ACTIVE_DEP_ATTEMPT_STATES.has(current.attempt.status) &&
          !(current.attempt.auto && current.attempt.status === "failed");
        if (blocksScan) {
          return { status: "skip", reason: "an update attempt is active", report: lastReport };
        }
        if (current.scanStarted && current.scanStarted > now - DEP_SCAN_INFLIGHT_S) {
          return { status: "skip", reason: "a scan is already running", report: lastReport };
        }
        store.saveRepoState({ ...current, scanStarted: now }, now);
        return { status: "claimed", current };
      },
    );

    if (claim.status === "skip") {
      options.onClaim?.({ started: false, reason: claim.reason });
      return { ok: true, skipped: true, ...(claim.report ? { report: claim.report } : {}) };
    }
    options.onClaim?.({ started: true });

    let report: DepReportRecord;
    let scanError: string | undefined;
    try {
      report = options.runRepoScan
        ? await options.runRepoScan(repo, input.checkout)
        : await defaultScanRepo({
            queueRoot: options.queueRoot,
            repo,
            checkout: input.checkout,
            checkoutRef: input.checkoutRef,
            nowEpochSec: now,
            run: options.run,
            lookup: options.lookup,
            osvScan: options.osvScan,
          });
    } catch (err) {
      scanError = err instanceof Error ? err.message : String(err);
      const idSuffix = stableDigest({ repo, errMsg: scanError, at: now }).slice(0, 16);
      report = {
        id: `${repo}:${idSuffix}`,
        status: "unknown",
        created: now,
        files: {},
        updates: [],
        ...(input.checkout
          ? { source: { kind: "checkout" as const, commit: input.checkoutRef?.trim() || "HEAD" } }
          : {}),
        error: scanError,
      };
    }

    if (
      scanError &&
      !input.checkout &&
      resolveRegisteredRepoPrimary(options.queueRoot, repo) === null
    ) {
      clearScanStarted(store, repo, claim.current, now);
      return { ok: false, error: scanError, report };
    }

    store.runInImmediateTransaction(() => {
      const latest = store.getRepoState(repo) ?? claim.current;
      const { scanStarted: _cleared, ...withoutStarted } = latest;
      if (input.checkout) {
        const keptCheckouts: Record<string, DepReportRecord> = {};
        for (const [k, v] of Object.entries(latest.checkouts ?? {})) {
          if (v.created > now - DEP_DAY_S) keptCheckouts[k] = v;
        }
        keptCheckouts[NodePath.resolve(input.checkout)] = report;
        store.saveRepoState({ ...withoutStarted, checkouts: keptCheckouts }, now);
      } else if (
        !latest.attempt ||
        !ACTIVE_DEP_ATTEMPT_STATES.has(latest.attempt.status) ||
        (latest.attempt.auto && latest.attempt.status === "failed")
      ) {
        const shouldDropMerged =
          latest.attempt?.status === "merged" && latest.attempt.report.id !== report.id;
        const shouldDropFailedAuto =
          Boolean(latest.attempt?.auto) &&
          latest.attempt?.status === "failed" &&
          !depFilesEqual(latest.attempt.report.files, report.files);
        // The hold is a pilot the owner turns on: a repo holds once the owner decides a report
        // (depsEngine sets holding), or once a scan finds it clean. Until then the gate admits
        // jobs with reason hold_inactive, whatever a scan found.
        const becameHolding = latest.holding || report.status === "clean";
        const next: DepRepoState = {
          ...withoutStarted,
          ...(shouldDropMerged || shouldDropFailedAuto ? { attempt: undefined } : {}),
          report,
          holding: becameHolding,
          ...(becameHolding ? { holdingSince: latest.holdingSince ?? now } : {}),
        };
        store.saveRepoState(next, now);
      } else {
        store.saveRepoState(withoutStarted, now);
      }
    });

    if (scanError) {
      return { ok: false, error: scanError, report };
    }
    return { ok: true, skipped: false, report };
  } finally {
    store.close();
  }
}

function scanPriorityKey(state: DepRepoState | null): readonly [number, number] {
  if (!state?.report) return [0, 0];
  if (state.report.status === "unknown" || state.report.status === "incomplete") {
    return [1, state.report.created];
  }
  if (state.holding) return [2, state.report.created];
  return [3, state.report.created];
}

export async function scanDueDepsRepos(options: DepsScanOptions): Promise<{
  readonly scanned: ReadonlyArray<string>;
  readonly skipped: ReadonlyArray<string>;
  readonly failed: ReadonlyArray<string>;
}> {
  const reposDir = NodePath.join(options.queueRoot, "repos");
  const scanned: string[] = [];
  const skipped: string[] = [];
  const failed: string[] = [];
  if (!NodeFS.existsSync(reposDir)) return { scanned, skipped, failed };

  const names = NodeFS.readdirSync(reposDir, { withFileTypes: true })
    .filter(
      (e) =>
        e.isDirectory() &&
        DEP_REPO_NAME_RE.test(e.name) &&
        resolveRegisteredRepoPrimary(options.queueRoot, e.name) !== null,
    )
    .map((e) => e.name)
    .toSorted();

  const eligible: string[] = [];
  for (const name of names) {
    if (isDepsExemptRepo(name, options.exceptionOptions)) {
      skipped.push(name);
    } else {
      eligible.push(name);
    }
  }
  if (eligible.length === 0) return { scanned, skipped: skipped.toSorted(), failed };

  const priorities = new Map<string, readonly [number, number]>();
  const store = new SqliteDepsStore(options.queueRoot);
  try {
    for (const name of eligible) {
      priorities.set(name, scanPriorityKey(store.getRepoState(name)));
    }
  } finally {
    store.close();
  }
  const ordered = [...eligible].toSorted((a, b) => {
    const pa = priorities.get(a) ?? [3, 0];
    const pb = priorities.get(b) ?? [3, 0];
    return pa[0] - pb[0] || pa[1] - pb[1] || a.localeCompare(b);
  });

  const requested = options.concurrency ?? DEP_SCAN_DEFAULT_CONCURRENCY;
  const workerCount = Math.max(1, Math.min(6, Math.floor(requested), ordered.length));
  let cursor = 0;

  const worker = async (): Promise<void> => {
    for (;;) {
      const idx = cursor;
      cursor += 1;
      const repo = ordered[idx];
      if (!repo) return;
      try {
        const res = await scanShipQueueDepsRepo(options, { repo, due: true });
        if (!res.ok) failed.push(repo);
        else if (res.skipped) skipped.push(repo);
        else scanned.push(repo);
      } catch {
        failed.push(repo);
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return {
    scanned: scanned.toSorted(),
    skipped: skipped.toSorted(),
    failed: failed.toSorted(),
  };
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
        : { allowed: false, reason: `active_attempt:${attempt.id}` };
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
