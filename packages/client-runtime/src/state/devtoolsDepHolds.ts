import { RuntimeRequestId, type ProviderApprovalOption } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";
import type { ThreadPendingApproval } from "./threadRequests.ts";

export const DEVTOOLS_DEP_REQUEST_PREFIX = "devtools:dep:";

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

export function isShipQueueJobLive(
  job: Pick<ShipQueueJobWire, "state" | "display_state">,
): boolean {
  const raw = (job.state ?? job.display_state ?? "").toLowerCase();
  return /^(queued|pending|running|active|waiting|ci|pushed|parked|needs-root|deploy)/.test(raw);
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
  if (!isShipQueueJobLive(job)) return null;
  for (const hold of expandDepHolds(depsRepos)) {
    if (!isDepHoldActionable(hold)) continue;
    if (shipJobMatchesDepHold(job, hold)) return hold;
  }
  return null;
}

function summarizeDepUpdates(
  hold: ShipQueueDepRepoSummaryWire,
  sanitizeText: (raw: string | null | undefined, maxLen?: number) => string,
  resolve: MFunctionType,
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
  return resolve(msg("{count} updates blocking ship: {preview}"), {
    count: hold.updates.length,
    preview: `${preview}${extra}`,
  });
}

export function buildDepHoldApprovalEntry<THold extends ShipQueueDepRepoSummaryWire>(
  hold: THold,
  scanningRepos: Readonly<Record<string, string | null>>,
  decidingRepos: Readonly<Record<string, string | null>>,
  nowMs: number,
  sanitizeText: (raw: string | null | undefined, maxLen?: number) => string,
  resolve: MFunctionType = mFallback,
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
    ? resolve(msg("Dependency hold · {reportId}"), { reportId: reportLabel })
    : resolve(msg("Dependency hold · {repo}"), { repo: repoLabel });
  const appName = scanning
    ? resolve(msg("Ship Queue · {repo} (scanning…)"), { repo: repoLabel })
    : deciding
      ? resolve(msg("Ship Queue · {repo} (updating…)"), { repo: repoLabel })
      : resolve(msg("Ship Queue · {repo}"), { repo: repoLabel });

  let reason: string;
  if (canApprove || (isCheckout && hold.status === "pending" && hold.updates.length > 0)) {
    reason = summarizeDepUpdates(hold, sanitizeText, resolve);
  } else if (hold.error) {
    reason = sanitizeText(hold.error, 260);
  } else if (!isFresh && hold.scannedAt !== null) {
    reason = resolve(msg("Dependency report is older than 24h; rescan before deciding."));
  } else {
    reason = resolve(msg("Dependency report is incomplete or unknown; rescan before approving."));
  }

  const options: ProviderApprovalOption[] = [];
  if (canReject) {
    options.push({ decision: "decline", label: resolve(msg("Reject (24h)")) });
  }
  if (canApprove) {
    options.push({ decision: "accept", label: resolve(msg("Approve")) });
    options.push({ decision: "cancel", label: resolve(msg("Rescan")) });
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
      detail,
      appName,
      reason,
      options,
      responseCapability: "live",
      supportsFeedback: false,
    },
  };
}
