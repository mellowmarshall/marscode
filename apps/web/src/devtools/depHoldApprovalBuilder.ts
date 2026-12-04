import type { ThreadPendingApproval } from "@t3tools/client-runtime/state/thread-requests";
import { RuntimeRequestId, type ProviderApprovalOption } from "@t3tools/contracts";
import { msg } from "gt-react";

import { m } from "~/i18n/messages";
import { depScanKey } from "./devtoolsDepsStore";
import type { ShipQueueDepRepoSummary, ShipQueueJob } from "./devtoolsShipQueueTypes";
import { isShipQueueJobLive } from "./shipQueueJobDisplay";

export const DEVTOOLS_DEP_REQUEST_PREFIX = "devtools:dep:";

const ACTIVE_DEP_ATTEMPT_STATES = new Set([
  "preparing",
  "ready",
  "failed",
  "merging",
  "cancelling",
]);

export interface DepHoldApprovalEntry {
  readonly kind: "dep";
  readonly requestId: RuntimeRequestId;
  readonly approval: ThreadPendingApproval;
  readonly hold: ShipQueueDepRepoSummary;
  readonly canApprove: boolean;
  readonly canReject: boolean;
  readonly scanning: boolean;
  readonly deciding: boolean;
  readonly busy: boolean;
}

export function shipJobMatchesDepRepo(job: ShipQueueJob, depRepo: string): boolean {
  const target = depRepo.trim().toLowerCase();
  if (!target) return false;
  const jobRepo = (job.repo ?? "").trim().toLowerCase();
  if (!jobRepo) return false;
  const normalizedTarget = target.replaceAll("/", "_");
  const normalizedJob = jobRepo.replaceAll("/", "_");
  return jobRepo === target || normalizedJob === normalizedTarget || jobRepo.endsWith(`/${target}`);
}

export function shipJobMatchesDepHold(job: ShipQueueJob, hold: ShipQueueDepRepoSummary): boolean {
  if (!shipJobMatchesDepRepo(job, hold.repo)) return false;
  if (hold.reportScope === "checkout" && hold.checkoutPath && job.worktree) {
    return job.worktree.replace(/\/+$/, "") === hold.checkoutPath.replace(/\/+$/, "");
  }
  return true;
}

export function isDepHoldActionable(hold: ShipQueueDepRepoSummary): boolean {
  if (hold.holding !== true) return false;
  if (hold.attemptStatus && ACTIVE_DEP_ATTEMPT_STATES.has(hold.attemptStatus)) return false;
  return true;
}

export function expandDepHolds(
  depsRepos: ReadonlyArray<ShipQueueDepRepoSummary>,
): ReadonlyArray<ShipQueueDepRepoSummary> {
  return depsRepos.flatMap((h) => (h.checkoutHolds?.length ? h.checkoutHolds : [h]));
}

export function findActionableDepHoldForJob(
  job: ShipQueueJob,
  depsRepos: ReadonlyArray<ShipQueueDepRepoSummary>,
): ShipQueueDepRepoSummary | null {
  if (!isShipQueueJobLive(job)) return null;
  for (const hold of expandDepHolds(depsRepos)) {
    if (!isDepHoldActionable(hold)) continue;
    if (shipJobMatchesDepHold(job, hold)) return hold;
  }
  return null;
}

function summarizeDepUpdates(
  hold: ShipQueueDepRepoSummary,
  sanitizeText: (raw: string | null | undefined, maxLen?: number) => string,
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
  return m(msg("{count} updates blocking ship: {preview}"), {
    count: hold.updates.length,
    preview: `${preview}${extra}`,
  });
}

export function buildDepHoldApproval(
  hold: ShipQueueDepRepoSummary,
  scanningRepos: Readonly<Record<string, string | null>>,
  decidingRepos: Readonly<Record<string, string | null>>,
  nowMs: number,
  sanitizeText: (raw: string | null | undefined, maxLen?: number) => string,
): DepHoldApprovalEntry {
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
  const reportKey = depScanKey(hold);
  const scanning = scanningRepos[hold.repo] === reportKey;
  const deciding = decidingRepos[hold.repo] === reportKey;
  const repoLabel = sanitizeText(hold.repo, 80);
  const reportLabel = sanitizeText(hold.reportId, 120);

  const detail = reportLabel
    ? m(msg("Dependency hold · {reportId}"), { reportId: reportLabel })
    : m(msg("Dependency hold · {repo}"), { repo: repoLabel });
  const appName = scanning
    ? m(msg("Ship Queue · {repo} (scanning…)"), { repo: repoLabel })
    : deciding
      ? m(msg("Ship Queue · {repo} (updating…)"), { repo: repoLabel })
      : m(msg("Ship Queue · {repo}"), { repo: repoLabel });

  let reason: string;
  if (canApprove || (isCheckout && hold.status === "pending" && hold.updates.length > 0)) {
    reason = summarizeDepUpdates(hold, sanitizeText);
  } else if (hold.error) {
    reason = sanitizeText(hold.error, 260);
  } else if (!isFresh && hold.scannedAt !== null) {
    reason = m(msg("Dependency report is older than 24h; rescan before deciding."));
  } else {
    reason = m(msg("Dependency report is incomplete or unknown; rescan before approving."));
  }

  const options: ProviderApprovalOption[] = [];
  if (canReject) {
    options.push({ decision: "decline", label: m(msg("Reject (24h)")) });
  }
  if (canApprove) {
    options.push({ decision: "accept", label: m(msg("Approve")) });
    options.push({ decision: "cancel", label: m(msg("Rescan")) });
  } else {
    options.push({ decision: "accept", label: scanning ? m(msg("Scanning…")) : m(msg("Rescan")) });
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
      createdAt:
        hold.scannedAt !== null
          ? new Date(hold.scannedAt * 1000).toISOString()
          : new Date(0).toISOString(),
      detail,
      appName,
      reason,
      options,
      responseCapability: "live",
      supportsFeedback: false,
    },
  };
}
