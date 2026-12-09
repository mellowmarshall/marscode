/**
 * React hook bindings for thread-native DevTools approvals (`threadApprovals.ts`).
 * Includes descendant subagent roll-up (M6) and lazy jobs-stream subscription for sidebar rows (L12).
 */
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

import { useNowSecond } from "../hooks/useNowSecond";
import { useQuietThreadShells } from "../state/entities";
import { useIsPluginDisabled } from "../plugins/usePlugin";
import type { PendingGuardRequest } from "@t3tools/guard-protocol/protocol";
import { resolveNavigationThreadId } from "./approvalNotification";
import type { ShipQueueDepRepoSummary, ShipQueueJob } from "./devtoolsShipQueueTypes";
import {
  useHasPassiveShipQueueDepHold,
  usePassiveShipQueueDeps,
  useSharedShipQueueDeps,
} from "./devtoolsDepsStore";
import { useDevtoolsSelector, type FleetGuardRequest } from "./devtoolsStore";
import { useSharedJobs } from "./jobs/jobsStore";
import { isShipQueueJobLive } from "./shipQueueJobDisplay";
import {
  expandDepHolds,
  isDepHoldActionable,
  isShipQueueJobEligibleForDepHold,
  resolveDepHoldExpiresAt,
  shipJobMatchesDepHold,
} from "@t3tools/client-runtime/state/devtools-dep-holds";
import {
  deriveThreadDevtoolsApprovals,
  EMPTY_DEVTOOLS_APPROVALS,
  type ChildThreadDevtoolsApproval,
  type ThreadDevtoolsApproval,
} from "./threadApprovals";

export function collectDescendantSubagentIds(
  threads: ReadonlyArray<{
    readonly id: ThreadId;
    readonly environmentId: EnvironmentId;
    readonly deletedAt: string | null;
    readonly archivedAt: string | null;
    readonly lineage: {
      readonly parentThreadId: ThreadId | null;
      readonly relationshipToParent: string | null;
    };
  }>,
  environmentId: EnvironmentId,
  rootThreadId: ThreadId,
): ReadonlySet<ThreadId> {
  const byParent = new Map<ThreadId, ThreadId[]>();
  for (const t of threads) {
    if (
      t.environmentId !== environmentId ||
      t.deletedAt !== null ||
      t.archivedAt !== null ||
      t.lineage.relationshipToParent !== "subagent" ||
      t.lineage.parentThreadId === null
    ) {
      continue;
    }
    const list = byParent.get(t.lineage.parentThreadId);
    if (list) list.push(t.id);
    else byParent.set(t.lineage.parentThreadId, [t.id]);
  }
  const out = new Set<ThreadId>();
  const queue: ThreadId[] = [rootThreadId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const childId of byParent.get(cur) ?? []) {
      if (!out.has(childId)) {
        out.add(childId);
        queue.push(childId);
      }
    }
  }
  return out;
}

export function useThreadDevtoolsApprovals(input: {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId | null;
  readonly enabled?: boolean;
}): ReadonlyArray<ThreadDevtoolsApproval> {
  const active = Boolean(input.enabled !== false && input.environmentId && input.threadId);
  const envId = active ? input.environmentId : null;
  const hostGuardsEnabled = !useIsPluginDisabled("hostGuards", envId);
  const shipQueueEnabled = !useIsPluginDisabled("shipQueue", envId);
  const depApprovalsEnabled = hostGuardsEnabled && shipQueueEnabled;

  const envGuards = useDevtoolsSelector((s) =>
    envId && hostGuardsEnabled ? (s.pendingByEnv.get(envId) ?? null) : null,
  );
  const jobsState = useSharedJobs(depApprovalsEnabled ? envId : null);
  const shipJobs: ReadonlyArray<ShipQueueJob> = depApprovalsEnabled
    ? jobsState.jobs.flatMap((j) => (j.source === "ship-queue" && j.shipJob ? [j.shipJob] : []))
    : [];
  const hasLiveShip = shipJobs.some(isShipQueueJobLive);
  const depsState = useSharedShipQueueDeps(envId, active && depApprovalsEnabled && hasLiveShip);
  const hasExpiryCandidate =
    active &&
    ((envGuards !== null && envGuards.length > 0) ||
      (depApprovalsEnabled && hasLiveShip && (depsState.payload?.repos?.length ?? 0) > 0));
  const nowMs = useNowSecond(hasExpiryCandidate);

  if (!active || !input.threadId) return EMPTY_DEVTOOLS_APPROVALS;
  const pendingGuards = envGuards ? envGuards.map((item) => item.request) : [];
  const depsRepos = depsState.payload?.repos ?? [];
  if (pendingGuards.length === 0 && depsRepos.length === 0) {
    return EMPTY_DEVTOOLS_APPROVALS;
  }

  return deriveThreadDevtoolsApprovals({
    threadId: input.threadId,
    pendingGuards,
    shipJobs,
    depsRepos,
    scanningRepos: depsState.scanningRepos,
    decidingRepos: depsState.decidingRepos,
    nowMs,
  });
}

export function useChildThreadDevtoolsApprovals(
  environmentId: EnvironmentId | null,
  parentThreadId: ThreadId | null,
): ReadonlyArray<ChildThreadDevtoolsApproval> {
  const active = Boolean(environmentId && parentThreadId);
  const envId = active ? environmentId : null;
  const hostGuardsEnabled = !useIsPluginDisabled("hostGuards", envId);
  const shipQueueEnabled = !useIsPluginDisabled("shipQueue", envId);
  const depApprovalsEnabled = hostGuardsEnabled && shipQueueEnabled;
  const threads = useQuietThreadShells();
  const envGuards = useDevtoolsSelector((s) =>
    envId && hostGuardsEnabled ? (s.pendingByEnv.get(envId) ?? null) : null,
  );
  const hasHoldingDep = useHasPassiveShipQueueDepHold(
    envId,
    active && depApprovalsEnabled,
    isDepHoldActionable,
  );
  const depsState = usePassiveShipQueueDeps(envId, active && depApprovalsEnabled && hasHoldingDep);
  const depsRepos = depApprovalsEnabled ? (depsState.payload?.repos ?? []) : [];
  const jobsState = useSharedJobs(active && depApprovalsEnabled && hasHoldingDep ? envId : null);
  const hasExpiryCandidate =
    active &&
    ((envGuards !== null && envGuards.length > 0) || (depApprovalsEnabled && hasHoldingDep));
  const nowMs = useNowSecond(hasExpiryCandidate);

  if (!active || !environmentId || !parentThreadId) return [];
  const pendingGuards = envGuards ? envGuards.map((item) => item.request) : [];
  if (pendingGuards.length === 0 && !hasHoldingDep) return [];

  const childIds = collectDescendantSubagentIds(threads, environmentId, parentThreadId);
  if (childIds.size === 0) return [];
  const titleById = new Map(threads.map((t) => [t.id, t.title] as const));
  const shipJobs: ReadonlyArray<ShipQueueJob> = hasHoldingDep
    ? jobsState.jobs.flatMap((j) => (j.source === "ship-queue" && j.shipJob ? [j.shipJob] : []))
    : [];

  const out: ChildThreadDevtoolsApproval[] = [];
  for (const childId of childIds) {
    const entries = deriveThreadDevtoolsApprovals({
      threadId: childId,
      pendingGuards,
      shipJobs,
      depsRepos,
      scanningRepos: depsState.scanningRepos,
      decidingRepos: depsState.decidingRepos,
      nowMs,
    });
    const childTitle = titleById.get(childId) || childId;
    for (const entry of entries) {
      out.push({ childThreadId: childId, childTitle, entry });
    }
  }
  return out;
}

interface ThreadDevtoolsApprovalStatus {
  readonly hasApproval: boolean;
  readonly earliestExpiresAt: string | null;
}

const NO_DEVTOOLS_APPROVAL_STATUS: ThreadDevtoolsApprovalStatus = {
  hasApproval: false,
  earliestExpiresAt: null,
};

/**
 * Single-pass O(G + J) sidebar approval roll-up across `targetThreadIds`.
 * Scans pending guards and actionable dependency holds to surface the earliest expiry countdown.
 */
function summarizeThreadGroupDevtoolsApprovals(input: {
  readonly targetThreadIds: ReadonlySet<string>;
  readonly pendingGuards: ReadonlyArray<PendingGuardRequest>;
  readonly shipJobs: ReadonlyArray<ShipQueueJob>;
  readonly depsRepos: ReadonlyArray<ShipQueueDepRepoSummary>;
  readonly nowMs?: number | undefined;
}): ThreadDevtoolsApprovalStatus {
  if (input.targetThreadIds.size === 0) return NO_DEVTOOLS_APPROVAL_STATUS;
  const nowMs = input.nowMs ?? Date.now();
  let hasApproval = false;
  let earliestExpiresAt: string | null = null;
  let earliestMs = Number.POSITIVE_INFINITY;

  for (const req of input.pendingGuards) {
    if (!req.threadId || !input.targetThreadIds.has(req.threadId)) continue;
    const expMs = Date.parse(req.expiresAt);
    if (Number.isFinite(expMs) && expMs <= nowMs) continue;
    hasApproval = true;
    if (Number.isFinite(expMs) && expMs < earliestMs) {
      earliestMs = expMs;
      earliestExpiresAt = req.expiresAt;
    }
  }

  if (input.depsRepos.length > 0 && input.shipJobs.length > 0) {
    const matchedLiveJobs = input.shipJobs.filter(
      (job) =>
        Boolean(job.thread_id) &&
        input.targetThreadIds.has(job.thread_id!) &&
        isShipQueueJobEligibleForDepHold(job),
    );
    if (matchedLiveJobs.length > 0) {
      for (const hold of expandDepHolds(input.depsRepos)) {
        if (!isDepHoldActionable(hold)) continue;
        const matchingHoldJobs = matchedLiveJobs.filter((job) => shipJobMatchesDepHold(job, hold));
        if (matchingHoldJobs.length === 0) continue;
        const depExpiresAt = resolveDepHoldExpiresAt(matchingHoldJobs);
        if (depExpiresAt) {
          const expMs = Date.parse(depExpiresAt);
          if (Number.isFinite(expMs) && expMs <= nowMs) continue;
          if (Number.isFinite(expMs) && expMs < earliestMs) {
            earliestMs = expMs;
            earliestExpiresAt = depExpiresAt;
          }
        }
        hasApproval = true;
      }
    }
  }

  return hasApproval ? { hasApproval: true, earliestExpiresAt } : NO_DEVTOOLS_APPROVAL_STATUS;
}

const EMPTY_THREAD_KEY_SET: ReadonlySet<string> = new Set();

export function collectPendingDevtoolsApprovalThreadKeys(input: {
  readonly threads: ReadonlyArray<{
    readonly id: ThreadId;
    readonly environmentId: EnvironmentId;
    readonly lineage: {
      readonly parentThreadId: ThreadId | null;
      readonly relationshipToParent: string | null;
    };
  }>;
  readonly pendingByEnv: ReadonlyMap<EnvironmentId, ReadonlyArray<FleetGuardRequest>>;
  readonly depHoldThreadIdsByEnv: ReadonlyMap<EnvironmentId, ReadonlyArray<string>>;
  readonly nowMs?: number | undefined;
}): ReadonlySet<string> {
  if (input.pendingByEnv.size === 0 && input.depHoldThreadIdsByEnv.size === 0) {
    return EMPTY_THREAD_KEY_SET;
  }
  const nowMs = input.nowMs ?? Date.now();
  const keys = new Set<string>();
  const threadsByEnv = new Map<
    EnvironmentId,
    Array<{
      readonly id: ThreadId;
      readonly lineage: {
        readonly parentThreadId: ThreadId | null;
        readonly relationshipToParent: string | null;
      };
    }>
  >();

  for (const [envId, list] of input.pendingByEnv.entries()) {
    for (const item of list) {
      const tid = item.request.threadId;
      if (!tid) continue;
      const expMs = Date.parse(item.request.expiresAt);
      if (Number.isFinite(expMs) && expMs <= nowMs) continue;
      const threadId = tid as ThreadId;
      keys.add(scopedThreadKey(scopeThreadRef(envId, threadId)));
      let envThreads = threadsByEnv.get(envId);
      if (!envThreads) {
        envThreads = input.threads.filter((t) => t.environmentId === envId);
        threadsByEnv.set(envId, envThreads);
      }
      const matched = envThreads.find((t) => t.id === threadId);
      if (matched) {
        const navThreadId = resolveNavigationThreadId(envThreads, matched);
        keys.add(scopedThreadKey(scopeThreadRef(envId, navThreadId)));
      }
    }
  }

  for (const [envId, ids] of input.depHoldThreadIdsByEnv.entries()) {
    for (const tid of ids) {
      if (!tid) continue;
      keys.add(scopedThreadKey(scopeThreadRef(envId, tid as ThreadId)));
    }
  }

  return keys.size === 0 ? EMPTY_THREAD_KEY_SET : keys;
}

export function usePendingDevtoolsApprovalThreadKeys(
  threads: ReadonlyArray<{
    readonly id: ThreadId;
    readonly environmentId: EnvironmentId;
    readonly lineage: {
      readonly parentThreadId: ThreadId | null;
      readonly relationshipToParent: string | null;
    };
  }>,
): ReadonlySet<string> {
  const pendingByEnv = useDevtoolsSelector((s) => s.pendingByEnv);
  const depHoldThreadIdsByEnv = useDevtoolsSelector((s) => s.depHoldThreadIdsByEnv);
  return collectPendingDevtoolsApprovalThreadKeys({
    threads,
    pendingByEnv,
    depHoldThreadIdsByEnv,
  });
}

/**
 * Lightweight sidebar/list approval indicator with earliest pending expiration timestamp.
 * Passively watches cached dep-hold status (no `/approvals/pending` fetches when idle and no
 * per-row re-renders while no hold exists) and subscribes to jobs ONLY when a hold is active.
 */
export function useThreadDevtoolsApprovalStatus(input: {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId | null;
  readonly enabled?: boolean;
}): ThreadDevtoolsApprovalStatus {
  const envId = input.environmentId && input.threadId ? input.environmentId : null;
  const active = Boolean(input.enabled !== false && envId);
  const hostGuardsEnabled = !useIsPluginDisabled("hostGuards", envId);
  const shipQueueEnabled = !useIsPluginDisabled("shipQueue", envId);
  const depApprovalsEnabled = hostGuardsEnabled && shipQueueEnabled;
  const threads = useQuietThreadShells();

  const envGuards = useDevtoolsSelector((s) =>
    envId && hostGuardsEnabled ? (s.pendingByEnv.get(envId) ?? null) : null,
  );
  const hasHoldingDep = useHasPassiveShipQueueDepHold(
    envId,
    active && depApprovalsEnabled,
    isDepHoldActionable,
  );
  const depsState = usePassiveShipQueueDeps(envId, active && depApprovalsEnabled && hasHoldingDep);
  const depsRepos = depApprovalsEnabled ? (depsState.payload?.repos ?? []) : [];
  const jobsState = useSharedJobs(active && depApprovalsEnabled && hasHoldingDep ? envId : null);
  const hasExpiryCandidate =
    active &&
    ((envGuards !== null && envGuards.length > 0) || (depApprovalsEnabled && hasHoldingDep));
  const nowMs = useNowSecond(hasExpiryCandidate);

  if (!input.environmentId || !input.threadId) return NO_DEVTOOLS_APPROVAL_STATUS;
  const pendingGuards = envGuards ? envGuards.map((item) => item.request) : [];
  if (pendingGuards.length === 0 && (!active || !hasHoldingDep)) {
    return NO_DEVTOOLS_APPROVAL_STATUS;
  }

  const targetThreadIds = new Set<string>([
    input.threadId,
    ...collectDescendantSubagentIds(threads, input.environmentId, input.threadId),
  ]);
  const shipJobs: ReadonlyArray<ShipQueueJob> = hasHoldingDep
    ? jobsState.jobs.flatMap((j) => (j.source === "ship-queue" && j.shipJob ? [j.shipJob] : []))
    : [];

  return summarizeThreadGroupDevtoolsApprovals({
    targetThreadIds,
    pendingGuards,
    shipJobs,
    depsRepos,
    nowMs,
  });
}
