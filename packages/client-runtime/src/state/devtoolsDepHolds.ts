import { RuntimeRequestId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { mFallback, msg, type M } from "gt-i18n";
import type { ThreadPendingApproval, ThreadPendingApprovalOption } from "./threadRequests.ts";

export const DEVTOOLS_DEP_REQUEST_PREFIX = "devtools:dep:";
const DEFAULT_DEP_HOLD_WAIT_MS = 10 * 60_000;

const ACTIVE_DEP_ATTEMPT_STATES = new Set([
  "preparing",
  "ready",
  "failed",
  "merging",
  "cancelling",
]);

export interface ShipQueueJobWire {
  readonly id?: string | undefined;
  readonly key?: string | undefined;
  readonly repo?: string | undefined;
  readonly worktree?: string | undefined;
  readonly thread_id?: string | undefined;
  readonly state?: string | undefined;
  readonly display_state?: string | undefined;
  readonly waiting_for?: string | undefined;
  readonly waiting_since?: string | undefined;
  readonly submitted_at?: string | undefined;
  readonly deps_expires_at?: string | undefined;
}

export interface ShipQueueDepVulnerabilityWire {
  readonly id: string;
  readonly aliases?: ReadonlyArray<string> | undefined;
  readonly packageName: string;
  readonly packageVersion?: string | undefined;
  readonly summary?: string | undefined;
}

export interface ShipQueueDepUpdateWire {
  readonly packageFile: string;
  readonly depName: string;
  readonly currentValue: string;
  readonly newValue: string;
  readonly releaseTimestamp: string | null;
  readonly isVulnerabilityAlert?: boolean | undefined;
}

export interface ShipQueueDepRepoSummaryWire {
  readonly repo: string;
  readonly reportId: string | null;
  readonly reportScope?: "main" | "checkout" | undefined;
  readonly checkoutPath?: string | undefined;
  readonly status: string;
  readonly scannedAt: number | null;
  readonly active: boolean;
  readonly holding: boolean;
  readonly attemptStatus: string | null;
  readonly error: string | null;
  readonly updates: ReadonlyArray<ShipQueueDepUpdateWire>;
  readonly vulnerabilityCount?: number | undefined;
  readonly vulnerabilities?: ReadonlyArray<ShipQueueDepVulnerabilityWire> | undefined;
  readonly checkoutHolds?: ReadonlyArray<ShipQueueDepRepoSummaryWire> | undefined;
}

export interface DepHoldApprovalEntry<
  THold extends ShipQueueDepRepoSummaryWire = ShipQueueDepRepoSummaryWire,
> {
  readonly kind: "dep";
  readonly requestId: RuntimeRequestId;
  readonly approval: ThreadPendingApproval;
  readonly hold: THold;
  readonly canApprove: boolean;
  readonly canReject: boolean;
  readonly scanning: boolean;
  readonly deciding: boolean;
  readonly busy: boolean;
}

function isShipQueueJobLive(job: Pick<ShipQueueJobWire, "state" | "display_state">): boolean {
  const raw = (job.state ?? job.display_state ?? "").toLowerCase();
  return /^(queued|pending|running|active|waiting|ci|pushed|parked|needs-root|deploy)/.test(raw);
}

/** True when a live job can be blocked by a dependency hold (excludes jobs explicitly parked on another gate). */
export function isShipQueueJobEligibleForDepHold(
  job: Pick<ShipQueueJobWire, "state" | "display_state" | "waiting_for">,
): boolean {
  if (!isShipQueueJobLive(job)) return false;
  const waitingFor = job.waiting_for?.trim().toLowerCase();
  return !waitingFor || waitingFor === "dependencies";
}

/** Resolves the earliest dependency-hold expiry deadline across matching live ship-queue jobs. */
export function resolveDepHoldExpiresAt(
  jobs: ReadonlyArray<
    Pick<ShipQueueJobWire, "deps_expires_at" | "waiting_for" | "waiting_since" | "submitted_at">
  >,
): string | undefined {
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
        candidateIso = DateTime.formatIso(DateTime.makeUnsafe(anchorMs + DEFAULT_DEP_HOLD_WAIT_MS));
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

function depHoldScanKey(
  hold: Pick<ShipQueueDepRepoSummaryWire, "reportId" | "scannedAt" | "status" | "error">,
): string {
  return `${hold.reportId ?? ""}:${hold.status}:${hold.scannedAt ?? ""}:${hold.error ?? ""}`;
}

export function shipJobMatchesDepRepo(
  job: Pick<ShipQueueJobWire, "repo">,
  depRepo: string,
): boolean {
  const target = depRepo.trim().toLowerCase();
  if (!target) return false;
  const jobRepo = (job.repo ?? "").trim().toLowerCase();
  if (!jobRepo) return false;
  const normalizedTarget = target.replaceAll("/", "_");
  const normalizedJob = jobRepo.replaceAll("/", "_");
  return jobRepo === target || normalizedJob === normalizedTarget || jobRepo.endsWith(`/${target}`);
}

export function shipJobMatchesDepHold(
  job: Pick<ShipQueueJobWire, "repo" | "worktree">,
  hold: Pick<ShipQueueDepRepoSummaryWire, "repo" | "reportScope" | "checkoutPath">,
): boolean {
  if (!shipJobMatchesDepRepo(job, hold.repo)) return false;
  if (hold.reportScope === "checkout" && hold.checkoutPath && job.worktree) {
    return job.worktree.replace(/\/+$/, "") === hold.checkoutPath.replace(/\/+$/, "");
  }
  return true;
}

export function isDepHoldActionable(
  hold: Pick<ShipQueueDepRepoSummaryWire, "holding" | "attemptStatus">,
): boolean {
  if (hold.holding !== true) return false;
  if (hold.attemptStatus && ACTIVE_DEP_ATTEMPT_STATES.has(hold.attemptStatus)) return false;
  return true;
}

export function expandDepHolds<THold extends ShipQueueDepRepoSummaryWire>(
  depsRepos: ReadonlyArray<THold>,
): ReadonlyArray<THold> {
  return depsRepos.flatMap((h) =>
    h.checkoutHolds && h.checkoutHolds.length > 0 ? (h.checkoutHolds as ReadonlyArray<THold>) : [h],
  );
}

export function findActionableDepHoldForJob<THold extends ShipQueueDepRepoSummaryWire>(
  job: ShipQueueJobWire,
  depsRepos: ReadonlyArray<THold>,
): THold | null {
  if (!isShipQueueJobEligibleForDepHold(job)) return null;
  for (const hold of expandDepHolds(depsRepos)) {
    if (!isDepHoldActionable(hold)) continue;
    if (shipJobMatchesDepHold(job, hold)) return hold;
  }
  return null;
}

function summarizeDepVulnerabilities(
  hold: ShipQueueDepRepoSummaryWire,
  sanitizeText: (raw: string | null | undefined, maxLen?: number) => string,
  resolve: M,
): string | null {
  const vulns = hold.vulnerabilities;
  if (!vulns || vulns.length === 0) return null;
  const shown = vulns.slice(0, 2).map((v) => {
    const cve = v.aliases?.find((a) => a.startsWith("CVE-"));
    const pkg = sanitizeText(v.packageName, 48);
    const id = sanitizeText(cve ?? v.id, 48);
    return `${pkg} (${id})`;
  });
  const extra = vulns.length > 2 ? ` +${vulns.length - 2}` : "";
  return resolve(msg`Advisories: ${{ list: `${shown.join(", ")}${extra}` }}`);
}

function summarizeDepUpdates(
  hold: ShipQueueDepRepoSummaryWire,
  sanitizeText: (raw: string | null | undefined, maxLen?: number) => string,
  resolve: M,
): string {
  const preview = hold.updates
    .slice(0, 3)
    .map((u) => {
      const name = sanitizeText(u.depName, 64);
      const cur = sanitizeText(u.currentValue, 32);
      const next = sanitizeText(u.newValue, 32);
      return `${name} ${cur}→${next}`;
    })
    .join(", ");
  const extra = hold.updates.length > 3 ? ` +${hold.updates.length - 3}` : "";
  return resolve(
    msg`${{ count: hold.updates.length }} updates blocking ship: ${{ preview: `${preview}${extra}` }}`,
  );
}

export function buildDepHoldApprovalEntry<THold extends ShipQueueDepRepoSummaryWire>(
  hold: THold,
  scanningRepos: Readonly<Record<string, string | null>>,
  decidingRepos: Readonly<Record<string, string | null>>,
  nowMs: number,
  sanitizeText: (raw: string | null | undefined, maxLen?: number) => string,
  resolve: M = mFallback,
  expiresAt?: string | undefined,
): DepHoldApprovalEntry<THold> {
  const requestId = RuntimeRequestId.make(
    `${DEVTOOLS_DEP_REQUEST_PREFIX}${hold.repo}:${hold.reportId ?? "missing"}`,
  );
  const isFresh = hold.scannedAt !== null && nowMs / 1000 - hold.scannedAt < 86_400;
  const isCheckout = hold.reportScope === "checkout";
  const canReject =
    Boolean(hold.reportId) &&
    isFresh &&
    (!isCheckout || !hold.error || hold.status === "incomplete");
  const canApprove =
    !isCheckout && canReject && hold.status === "pending" && hold.updates.length > 0;
  const reportKey = depHoldScanKey(hold);
  const scanning = scanningRepos[hold.repo] === reportKey;
  const deciding = decidingRepos[hold.repo] === reportKey;
  const repoLabel = sanitizeText(hold.repo, 80);
  const reportLabel = sanitizeText(hold.reportId, 120);

  const detail = reportLabel
    ? isCheckout
      ? resolve(msg`Branch dependency hold · ${{ reportId: reportLabel }}`)
      : resolve(msg`Dependency hold · ${{ reportId: reportLabel }}`)
    : resolve(msg`Dependency hold · ${{ repo: repoLabel }}`);
  const appName = scanning
    ? resolve(msg`Ship Queue · ${{ repo: repoLabel }} (scanning…)`)
    : deciding
      ? resolve(msg`Ship Queue · ${{ repo: repoLabel }} (updating…)`)
      : resolve(msg`Ship Queue · ${{ repo: repoLabel }}`);

  const vulnNote = summarizeDepVulnerabilities(hold, sanitizeText, resolve);
  let reason: string;
  if (canApprove || (isCheckout && hold.status === "pending" && hold.updates.length > 0)) {
    const base = summarizeDepUpdates(hold, sanitizeText, resolve);
    const parts = [base, vulnNote];
    if (isCheckout) {
      parts.push(resolve(msg("Update in this branch and rescan, or defer 24h to ship.")));
    }
    reason = parts.filter(Boolean).join(" · ");
  } else if (hold.error) {
    reason = [sanitizeText(hold.error, 260), vulnNote].filter(Boolean).join(" · ");
  } else if (!isFresh && hold.scannedAt !== null) {
    reason = resolve(msg("Dependency report is older than 24h; rescan before deciding."));
  } else if (vulnNote) {
    reason = vulnNote;
  } else {
    reason = resolve(msg("Dependency report is incomplete or unknown; rescan before approving."));
  }

  const options: ThreadPendingApprovalOption[] = [];
  if (canApprove) {
    if (canReject) {
      options.push({
        decision: "decline",
        label: resolve(msg("Defer (24h)")),
        tooltip: resolve(msg("Defer dependency updates for 24h and let shipping continue.")),
      });
    }
    options.push({
      decision: "accept",
      label: resolve(msg("Approve")),
      tooltip: resolve(msg("Prepare and merge the dependency update PR before shipping.")),
    });
    options.push({
      decision: "cancel",
      label: scanning ? resolve(msg("Scanning…")) : resolve(msg("Rescan")),
    });
  } else if (canReject) {
    options.push({
      decision: "decline",
      label: isCheckout ? resolve(msg("Defer (24h) & ship")) : resolve(msg("Defer (24h)")),
      tone: "warning",
      inlinePrimary: true,
      tooltip: isCheckout
        ? resolve(
            msg("Defer branch dependency updates for 24 hours and continue shipping this PR."),
          )
        : resolve(msg("Defer dependency updates for 24h and let shipping continue.")),
    });
    options.push({
      decision: "cancel",
      label: scanning ? resolve(msg("Scanning…")) : resolve(msg("Rescan")),
      tone: "muted",
      inlinePrimary: true,
      tooltip: isCheckout
        ? resolve(msg("Rescan this branch checkout after updating dependency files."))
        : resolve(msg("Rescan repository dependency files.")),
    });
  } else {
    options.push({
      decision: "accept",
      label: scanning ? resolve(msg("Scanning…")) : resolve(msg("Rescan")),
    });
  }

  return {
    kind: "dep",
    requestId,
    hold,
    canApprove,
    canReject,
    scanning,
    deciding,
    busy: scanning || deciding,
    approval: {
      requestId,
      requestKind: "permission",
      createdAt: DateTime.formatIso(
        DateTime.makeUnsafe(hold.scannedAt !== null ? hold.scannedAt * 1000 : 0),
      ),
      ...(expiresAt ? { expiresAt } : {}),
      detail,
      appName,
      reason,
      options,
      responseCapability: "live",
      supportsFeedback: false,
    },
  };
}
