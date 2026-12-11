// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off - Reads ship-queue SQLite/job files and watches queue directories.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  SERVER_APPROVAL_REQUEST_ID_PREFIX,
  type ProviderApprovalDecision,
  type ProviderApprovalOption,
  type RuntimeRequestId,
} from "@t3tools/contracts";
import { listShipQueueDeps } from "@t3tools/ship-queue/depsEngine";
import type { DepRepoSummary } from "@t3tools/ship-queue/depsTypes";
import { cancelRequested, isEnded, listJobIds, readJob } from "@t3tools/ship-queue/jobStore";
import * as Schema from "effect/Schema";

import type { GuardGrantBroker } from "./GuardGrantBroker.ts";
import {
  parseUtcOptional,
  sanitizeApprovalText,
  type NativeApprovalSpec,
} from "./ServerApprovalPresentation.ts";

const SERVER_DEP_REQUEST_PREFIX = `${SERVER_APPROVAL_REQUEST_ID_PREFIX}dep:`;
const DEFAULT_DEP_HOLD_WAIT_MS = 10 * 60_000;
const IN_FLIGHT_DEP_ATTEMPT_STATES = new Set(["preparing", "ready", "merging", "cancelling"]);

type ShipQueueJobRecord = NonNullable<ReturnType<typeof readJob>>;

export class ServerApprovalActionError extends Schema.TaggedError<
  ServerApprovalActionError,
  { readonly brand: unique symbol }
>()("ServerApprovalActionError", {
  message: Schema.String,
}) {}

export interface DesiredDepHold {
  readonly hold: DepRepoSummary;
  readonly expiresAtIso?: string | undefined;
  readonly requestedThreadId?: string | undefined;
  readonly matchingJobIds: ReadonlyArray<string>;
}

export type MappedDepDecision =
  | { readonly action: "noop" }
  | {
      readonly action: "scan";
      readonly hold: DepRepoSummary;
      readonly repo: string;
      readonly checkout?: string;
    }
  | {
      readonly action: "approve" | "reject" | "branch_upgrade";
      readonly hold: DepRepoSummary;
      readonly repo: string;
      readonly reportId: string;
    };

function depHoldKey(
  hold: Pick<
    DepRepoSummary,
    | "repo"
    | "reportId"
    | "reportScope"
    | "checkoutPath"
    | "scannedAt"
    | "attemptId"
    | "attemptStatus"
  >,
): string {
  const scope = hold.reportScope === "checkout" ? "checkout" : "main";
  const report = hold.reportId ?? "missing";
  const scannedAt = hold.scannedAt ?? 0;
  const checkoutTag =
    hold.reportScope === "checkout" && hold.checkoutPath
      ? `:${NodeCrypto.createHash("sha256").update(hold.checkoutPath).digest("hex").slice(0, 10)}`
      : "";
  const failedAttemptTag =
    hold.attemptStatus === "failed" ? `:failed:${hold.attemptId ?? "unknown"}` : "";
  return `${SERVER_DEP_REQUEST_PREFIX}${hold.repo}:${scope}${checkoutTag}:${report}:${scannedAt}${failedAttemptTag}`;
}

export function presentDepHoldRequest(
  hold: DepRepoSummary,
  nowMs: number,
  requestId: RuntimeRequestId,
  expiresAtIso?: string,
  options?: { readonly allowBranchUpgrade?: boolean | undefined },
): {
  readonly spec: NativeApprovalSpec;
  readonly canApprove: boolean;
  readonly canReject: boolean;
} {
  const isFresh = hold.scannedAt !== null && nowMs / 1000 - hold.scannedAt < 86_400;
  const isCheckout = hold.reportScope === "checkout";
  const isFailedAttempt = hold.attemptStatus === "failed";
  const isFailedSameReport =
    isFailedAttempt && (!hold.attemptReportId || hold.attemptReportId === hold.reportId);
  const isFailedBlockingAttempt = isFailedAttempt && (!hold.attemptAuto || isFailedSameReport);
  const hasUpdates = hold.updates.length > 0;
  const hasVulns = (hold.vulnerabilities?.length ?? 0) > 0;
  const hasFindings = hasUpdates || hasVulns;
  const canReject =
    Boolean(hold.reportId) &&
    isFresh &&
    (!isCheckout || !hold.error || hold.status === "incomplete");
  const canApproveThread =
    !isFailedBlockingAttempt &&
    options?.allowBranchUpgrade === true &&
    canReject &&
    hold.status === "pending" &&
    hasFindings &&
    (isCheckout || !hasUpdates);
  const canApproveMain =
    !isFailedBlockingAttempt && !isCheckout && canReject && hold.status === "pending" && hasUpdates;
  const canApprove = canApproveMain || canApproveThread;
  const repoLabel = sanitizeApprovalText(hold.repo, 80);
  const reportLabel = sanitizeApprovalText(hold.reportId, 120);

  const prompt = reportLabel
    ? `Dependency hold · ${reportLabel}`
    : `Dependency hold · ${repoLabel}`;

  const vulnList =
    hold.vulnerabilities && hold.vulnerabilities.length > 0
      ? (() => {
          const shown = hold.vulnerabilities.slice(0, 2).map((v) => {
            const cve = v.aliases?.find((a) => a.startsWith("CVE-"));
            return `${sanitizeApprovalText(v.packageName, 48)} (${sanitizeApprovalText(cve ?? v.id, 48)})`;
          });
          const extra =
            hold.vulnerabilities.length > 2 ? ` +${hold.vulnerabilities.length - 2}` : "";
          return `Advisories: ${shown.join(", ")}${extra}`;
        })()
      : null;

  let reason: string;
  if (isFailedBlockingAttempt) {
    const attemptErr = sanitizeApprovalText(hold.attemptError, 180);
    const prefix = attemptErr ? `Update attempt failed: ${attemptErr}` : "Update attempt failed";
    const actionHint = canReject ? "Defer 24h to ship or retry scan." : "Retry scan to refresh.";
    reason = [prefix, vulnList, actionHint].filter(Boolean).join(" · ");
  } else if (hold.status === "pending" && hasFindings && isFresh && !hold.error) {
    const updateLine = hasUpdates
      ? (() => {
          const preview = hold.updates
            .slice(0, 3)
            .map(
              (u) =>
                `${sanitizeApprovalText(u.depName, 64)} ${sanitizeApprovalText(u.currentValue, 32)}→${sanitizeApprovalText(u.newValue, 32)}`,
            )
            .join(", ");
          const extra = hold.updates.length > 3 ? ` +${hold.updates.length - 3}` : "";
          return `${hold.updates.length} updates blocking ship: ${preview}${extra}`;
        })()
      : null;
    const actionHint = canApprove
      ? "Update to fix, or defer 24h to ship."
      : hasUpdates
        ? "Update in a branch and resubmit, or defer 24h to ship."
        : "Defer 24h to ship, or fix in a branch and resubmit.";
    reason = [updateLine, vulnList, actionHint].filter(Boolean).join(" · ");
  } else if (hold.error) {
    reason = [sanitizeApprovalText(hold.error, 260), vulnList].filter(Boolean).join(" · ");
  } else if (!isFresh && hold.scannedAt !== null) {
    reason = "Dependency report is older than 24h; retry scan before deciding.";
  } else if (vulnList) {
    reason = vulnList;
  } else {
    reason = "Dependency report is incomplete or unknown; retry scan before approving.";
  }

  const scanNeedsRetry =
    isFailedAttempt || Boolean(hold.error) || !isFresh || hold.status !== "pending";
  const approvalOptions: ProviderApprovalOption[] = [];
  if (canApprove) {
    if (canReject) {
      approvalOptions.push({
        decision: "decline",
        label: "Defer (24h)",
        tone: "warning",
        inlinePrimary: true,
      });
    }
    approvalOptions.push({
      decision: "accept",
      label: "Update",
      tone: "success",
      inlinePrimary: true,
    });
  } else if (canReject) {
    approvalOptions.push({
      decision: "decline",
      label: "Defer (24h)",
      tone: "warning",
      inlinePrimary: true,
    });
    if (scanNeedsRetry) {
      approvalOptions.push({
        decision: "acceptAlways",
        label: "Retry scan",
        tone: "muted",
        inlinePrimary: true,
      });
    }
  } else {
    approvalOptions.push({
      decision: "acceptAlways",
      label: "Retry scan",
      tone: "muted",
      inlinePrimary: true,
    });
  }

  const expiresAt = parseUtcOptional(expiresAtIso);
  return {
    spec: {
      requestId,
      requestKind: "command",
      appName: `Ship Queue · ${repoLabel}`,
      prompt,
      reason,
      options: approvalOptions,
      ...(expiresAt ? { expiresAt } : {}),
    },
    canApprove,
    canReject,
  };
}

export function mapNativeDepDecision(
  hold: DepRepoSummary,
  canApprove: boolean,
  canReject: boolean,
  decision: ProviderApprovalDecision,
): MappedDepDecision {
  if (decision === "cancel") return { action: "noop" };
  if (decision === "acceptAlways") {
    return {
      action: "scan",
      hold,
      repo: hold.repo,
      ...(hold.reportScope === "checkout" && hold.checkoutPath
        ? { checkout: hold.checkoutPath }
        : {}),
    };
  }
  if (decision === "decline" && canReject && hold.reportId) {
    return { action: "reject", hold, repo: hold.repo, reportId: hold.reportId };
  }
  if ((decision === "accept" || decision === "acceptForSession") && canApprove && hold.reportId) {
    return {
      action:
        hold.reportScope === "checkout" || hold.updates.length === 0 ? "branch_upgrade" : "approve",
      hold,
      repo: hold.repo,
      reportId: hold.reportId,
    };
  }
  return { action: "noop" };
}

function isLiveDepJob(queueRoot: string, job: ShipQueueJobRecord): boolean {
  if (isEnded(job) || cancelRequested(queueRoot, job.id)) return false;
  const waitingFor = job.waiting_for?.trim().toLowerCase();
  return !waitingFor || waitingFor === "dependencies";
}

function jobMatchesDepHold(job: ShipQueueJobRecord, hold: DepRepoSummary): boolean {
  const target = hold.repo.trim().toLowerCase();
  const jobRepo = (job.repo ?? "").trim().toLowerCase();
  if (!target || !jobRepo) return false;
  const repoMatch =
    jobRepo === target ||
    jobRepo.replaceAll("/", "_") === target.replaceAll("/", "_") ||
    jobRepo.endsWith(`/${target}`);
  if (!repoMatch) return false;
  if (hold.reportScope === "checkout" && hold.checkoutPath && job.worktree) {
    return job.worktree.replace(/\/+$/, "") === hold.checkoutPath.replace(/\/+$/, "");
  }
  return true;
}

function resolveHoldExpiryIso(jobs: ReadonlyArray<ShipQueueJobRecord>): string | undefined {
  let earliestMs = Number.POSITIVE_INFINITY;
  let earliestIso: string | undefined;
  for (const job of jobs) {
    let candidateIso: string | undefined;
    if (job.deps_expires_at && Number.isFinite(Date.parse(job.deps_expires_at))) {
      candidateIso = job.deps_expires_at;
    } else if (job.waiting_for?.trim().toLowerCase() === "dependencies") {
      const anchor = job.waiting_since ?? job.submitted_at;
      const anchorMs = anchor ? Date.parse(anchor) : Number.NaN;
      if (Number.isFinite(anchorMs)) {
        candidateIso = new Date(anchorMs + DEFAULT_DEP_HOLD_WAIT_MS).toISOString();
      }
    }
    if (!candidateIso) continue;
    const ms = Date.parse(candidateIso);
    if (Number.isFinite(ms) && ms < earliestMs) {
      earliestMs = ms;
      earliestIso = candidateIso;
    }
  }
  return earliestIso;
}

function expandActionableDepHolds(
  repos: ReadonlyArray<DepRepoSummary>,
): ReadonlyArray<DepRepoSummary> {
  const expanded = repos.flatMap((repo) =>
    repo.checkoutHolds && repo.checkoutHolds.length > 0 ? repo.checkoutHolds : [repo],
  );
  return expanded.filter(
    (hold) =>
      hold.holding === true &&
      !(hold.attemptStatus && IN_FLIGHT_DEP_ATTEMPT_STATES.has(hold.attemptStatus)),
  );
}

function listOpenDepJobs(queueRoot: string): ReadonlyArray<ShipQueueJobRecord> {
  const jobs: ShipQueueJobRecord[] = [];
  for (const id of listJobIds(queueRoot, { open: true })) {
    const job = readJob(queueRoot, id);
    if (job && isLiveDepJob(queueRoot, job)) jobs.push(job);
  }
  return jobs;
}

export function dismissEndedShipQueueGuards(queueRoot: string, broker: GuardGrantBroker): void {
  for (const req of broker.listPending()) {
    if (req.guard !== "ship-queue" || !req.jobId) continue;
    const job = readJob(queueRoot, req.jobId);
    if (job !== null && (isEnded(job) || cancelRequested(queueRoot, req.jobId))) {
      broker.dismissPending(req.requestId, "ship-queue job ended");
    }
  }
}

export function matchingOpenDepJobs(
  queueRoot: string,
  hold: DepRepoSummary,
): ReadonlyArray<ShipQueueJobRecord> {
  return listOpenDepJobs(queueRoot).filter((job) => jobMatchesDepHold(job, hold));
}

export function collectDesiredDepHolds(
  queueRoot: string,
  nowMs: number,
): Map<string, DesiredDepHold> {
  const desired = new Map<string, DesiredDepHold>();
  let repos: ReadonlyArray<DepRepoSummary>;
  let openJobs: ReadonlyArray<ShipQueueJobRecord>;
  try {
    repos = listShipQueueDeps(queueRoot).repos;
    openJobs = listOpenDepJobs(queueRoot);
  } catch {
    return desired;
  }
  for (const hold of expandActionableDepHolds(repos)) {
    const matchingJobs = openJobs.filter((job) => jobMatchesDepHold(job, hold));
    const waitingJobs = matchingJobs.filter(
      (job) =>
        job.waiting_for?.trim().toLowerCase() === "dependencies" || Boolean(job.deps_expires_at),
    );
    if (hold.reportScope === "checkout" && waitingJobs.length === 0) continue;
    const effectiveJobs = waitingJobs.length > 0 ? waitingJobs : matchingJobs;
    const expiresAtIso = resolveHoldExpiryIso(effectiveJobs);
    if (expiresAtIso && Date.parse(expiresAtIso) <= nowMs) continue;
    const jobWithThread = effectiveJobs.find((job) => Boolean(job.thread_id?.trim()));
    const holdKey = depHoldKey(hold);
    desired.set(holdKey, {
      hold,
      expiresAtIso,
      requestedThreadId: jobWithThread?.thread_id,
      matchingJobIds: matchingJobs.map((job) => job.id),
    });
  }
  return desired;
}

export function watchShipQueueDepDirs(
  queueRoot: string,
  onSync: () => void,
): { readonly trigger: () => void; readonly refreshDirs: () => void; readonly close: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  const watchers = new Map<string, NodeFS.FSWatcher>();
  const trigger = () => {
    if (closed) return;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (!closed) onSync();
    }, 200);
  };
  const ensureWatch = (dir: string, jobDir = false) => {
    if (closed || watchers.has(dir)) return;
    try {
      if (NodeFS.existsSync(dir)) {
        const watcher = NodeFS.watch(dir, (_event, filename) => {
          if (jobDir && filename !== null) {
            const name = String(filename);
            if (!name.startsWith("job.json") && name !== "cancel") return;
          }
          trigger();
        });
        watcher.on("error", () => {
          watchers.delete(dir);
          try {
            watcher.close();
          } catch {
            // ignore
          }
        });
        watchers.set(dir, watcher);
      }
    } catch {
      // Directory may not exist yet; refreshDirs retries on later events.
    }
  };
  const refreshDirs = () => {
    if (closed) return;
    const baseDirs = new Set<string>([
      queueRoot,
      NodePath.join(queueRoot, "jobs"),
      NodePath.join(queueRoot, "jobs", "open"),
      NodePath.join(queueRoot, "dependencies"),
    ]);
    const jobDirs = new Set<string>();
    try {
      for (const id of listJobIds(queueRoot, { open: true })) {
        jobDirs.add(NodePath.join(queueRoot, "jobs", id));
      }
    } catch {
      // Queue root may not exist yet.
    }
    for (const [dir, watcher] of watchers.entries()) {
      if (!baseDirs.has(dir) && !jobDirs.has(dir)) {
        watchers.delete(dir);
        try {
          watcher.close();
        } catch {
          // ignore
        }
      }
    }
    for (const dir of baseDirs) ensureWatch(dir, false);
    for (const dir of jobDirs) ensureWatch(dir, true);
  };
  refreshDirs();

  return {
    trigger,
    refreshDirs,
    close: () => {
      closed = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      for (const watcher of watchers.values()) {
        try {
          watcher.close();
        } catch {
          // ignore close errors
        }
      }
      watchers.clear();
    },
  };
}
