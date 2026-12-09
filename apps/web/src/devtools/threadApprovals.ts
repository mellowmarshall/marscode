/**
 * Unified thread-native DevTools approval subroutine.
 * Translates thread-attributed Host Guard overrides, scoped 30m task grants, OSV waivers,
 * deploy approvals, and blocking Ship Queue dependency holds into native T3 approvals.
 */
import {
  buildApprovalRespondBody,
  deriveThreadDevtoolsApprovals as deriveSharedDevtoolsApprovals,
  EMPTY_DEVTOOLS_APPROVALS as SHARED_EMPTY_DEVTOOLS_APPROVALS,
  formatSafeCommandArgv,
  isDevtoolsApprovalRequestId,
  sanitizeApprovalDisplayText,
  type ThreadDevtoolsApprovalEntry,
} from "@t3tools/client-runtime/state/devtools-approvals";
import type { EnvironmentId, ProviderApprovalDecision, ThreadId } from "@t3tools/contracts";
import type { PendingGuardRequest } from "@t3tools/guard-protocol/protocol";
import { msg } from "gt-react";

import { m } from "~/i18n/messages";
import { fetchDevtoolsJson } from "./devtoolsClient";
import type { ShipQueueDepRepoSummary, ShipQueueJob } from "./devtoolsShipQueueTypes";
import {
  depScanKey,
  markRepoDepsDeciding,
  markRepoDepsScanning,
  refreshSharedShipQueueDeps,
} from "./devtoolsDepsStore";
import { removePendingGuard } from "./devtoolsStore";
import { refreshSharedJobs } from "./jobs/jobsStore";

export { formatSafeCommandArgv, isDevtoolsApprovalRequestId, sanitizeApprovalDisplayText };

export type ThreadDevtoolsApproval = ThreadDevtoolsApprovalEntry<
  PendingGuardRequest,
  ShipQueueDepRepoSummary
>;

export interface ChildThreadDevtoolsApproval {
  readonly childThreadId: ThreadId;
  readonly childTitle: string;
  readonly entry: ThreadDevtoolsApproval;
}

export const EMPTY_DEVTOOLS_APPROVALS: ReadonlyArray<ThreadDevtoolsApproval> =
  SHARED_EMPTY_DEVTOOLS_APPROVALS as ReadonlyArray<ThreadDevtoolsApproval>;

export function deriveThreadDevtoolsApprovals(input: {
  readonly threadId: string;
  readonly pendingGuards: ReadonlyArray<PendingGuardRequest>;
  readonly shipJobs: ReadonlyArray<ShipQueueJob>;
  readonly depsRepos: ReadonlyArray<ShipQueueDepRepoSummary>;
  readonly scanningRepos?: Readonly<Record<string, string | null>> | undefined;
  readonly decidingRepos?: Readonly<Record<string, string | null>> | undefined;
  readonly nowMs?: number | undefined;
}): ReadonlyArray<ThreadDevtoolsApproval> {
  const derived = deriveSharedDevtoolsApprovals(input);
  return derived.length === 0 ? EMPTY_DEVTOOLS_APPROVALS : derived;
}

export async function respondToDevtoolsApproval(
  environmentId: EnvironmentId,
  entry: ThreadDevtoolsApproval,
  decision: ProviderApprovalDecision,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> {
  const built = buildApprovalRespondBody(entry, decision, undefined, m);
  if (!built.ok) return built;
  const { body } = built;

  const res = await fetchDevtoolsJson<{
    readonly ok?: boolean;
    readonly error?: string;
    readonly data?: { readonly started?: boolean; readonly reason?: string } | null;
  }>(environmentId, "/approvals/respond", { method: "POST", body });

  if (body.kind === "guard") {
    if (!res.ok || res.data?.ok === false) {
      if (res.status === 404) {
        removePendingGuard(environmentId, body.requestId);
        return {
          ok: false,
          error: m(msg("Host guard request expired or was already resolved.")),
        };
      }
      return {
        ok: false,
        error:
          sanitizeApprovalDisplayText(res.data?.error ?? res.error, 240) ||
          m(msg("Failed to resolve host guard request.")),
      };
    }
    removePendingGuard(environmentId, body.requestId);
    return { ok: true };
  }

  if (body.action === "scan") {
    if (!res.ok || res.data?.ok === false) {
      return {
        ok: false,
        error:
          sanitizeApprovalDisplayText(res.data?.error ?? res.error, 240) ||
          m(msg("Failed to start dependency scan.")),
      };
    }
    if (res.data?.data?.started === false) {
      return {
        ok: false,
        error:
          sanitizeApprovalDisplayText(res.data.data.reason, 240) ||
          m(msg("The dependency scan did not start.")),
      };
    }
    if (entry.kind === "dep") {
      markRepoDepsScanning(environmentId, entry.hold.repo, depScanKey(entry.hold));
    }
    void refreshSharedJobs(environmentId);
    return { ok: true };
  }

  if (!res.ok || res.data?.ok === false) {
    return {
      ok: false,
      error:
        sanitizeApprovalDisplayText(res.data?.error ?? res.error, 240) ||
        m(msg("Failed to submit dependency decision.")),
    };
  }
  if (entry.kind === "dep") {
    markRepoDepsDeciding(environmentId, entry.hold.repo, depScanKey(entry.hold));
  }
  refreshSharedShipQueueDeps(environmentId);
  void refreshSharedJobs(environmentId);
  return { ok: true };
}
