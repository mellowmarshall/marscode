// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- Restores job-bound pending requests, decisions, and grants from the approval state file into a broker.
import type * as NodeNet from "node:net";

import type { GuardApprovalStateFile, PersistedPendingRequest } from "./GuardApprovalStateFile.ts";
import type { GuardRequestStatusCache, PendingEntry } from "./GuardBrokerTypes.ts";
import type { GuardGrantStore } from "./GuardGrantStore.ts";
import type { PendingDecision } from "./GuardRequestResolver.ts";

const EXPIRED_ERROR = "override request timed out waiting for owner";

function isPersistable(entry: PendingEntry): boolean {
  const req = entry.request;
  return (
    !entry.settled &&
    Boolean(req.jobId) &&
    Boolean(req.threadId) &&
    !req.deploy &&
    (entry.waiters?.size ?? 0) === 0
  );
}

function toPersisted(entry: PendingEntry): PersistedPendingRequest {
  return {
    request: entry.request,
    coalesceKey: entry.coalesceKey,
    storeGrant: entry.storeGrant,
    ...(entry.taskUpgradeRepo ? { taskUpgradeRepo: entry.taskUpgradeRepo } : {}),
    ...(entry.taskUpgradeScopeDir ? { taskUpgradeScopeDir: entry.taskUpgradeScopeDir } : {}),
  };
}

function recordExpired(store: GuardGrantStore, saved: PersistedPendingRequest): void {
  const req = saved.request;
  store.recordEvent({
    ts: new Date().toISOString(),
    eventType: "expired",
    requestId: req.requestId,
    threadId: req.threadId,
    guard: req.guard,
    scope: req.bundleEligible ? "bundle" : "once",
    argvSha256: req.argvSha256,
    command: req.command,
    summary: req.osvAdvisories
      ? `OSV waiver (${req.osvAdvisories.length} advisories)`
      : (req.bundle?.summary ?? req.command.slice(0, 3).join(" ")),
    reason: EXPIRED_ERROR,
  });
}

export function restoreApprovalState(input: {
  readonly file: GuardApprovalStateFile;
  readonly pending: Map<string, PendingEntry>;
  readonly statuses: GuardRequestStatusCache;
  readonly store: GuardGrantStore;
  readonly finishPending: (
    entry: PendingEntry,
    decision: PendingDecision,
    payload: Record<string, unknown>,
    reason?: string,
  ) => void;
}): void {
  const { file, pending, statuses, store } = input;
  const state = file.load();
  const nowMs = Date.now();
  store.once.restore(state.onceGrants, nowMs);
  store.tasks.restore(state.taskGrants, nowMs);
  statuses.restore(state.statuses, nowMs);
  for (const saved of state.pending) {
    const req = saved.request;
    if (pending.has(req.requestId)) continue;
    const remainingMs = Date.parse(req.expiresAt) - nowMs;
    if (remainingMs <= 0) {
      recordExpired(store, saved);
      statuses.record(req.requestId, "expired", "timed out", req.threadId);
      continue;
    }
    const entry: PendingEntry = {
      request: req,
      coalesceKey: saved.coalesceKey,
      sockets: new Set<NodeNet.Socket>(),
      timer: setTimeout(() => {
        recordExpired(store, saved);
        input.finishPending(
          entry,
          "expired",
          { ok: false, denied: false, error: EXPIRED_ERROR },
          "timed out",
        );
      }, remainingMs),
      storeGrant: saved.storeGrant,
      ...(saved.taskUpgradeRepo ? { taskUpgradeRepo: saved.taskUpgradeRepo } : {}),
      ...(saved.taskUpgradeScopeDir ? { taskUpgradeScopeDir: saved.taskUpgradeScopeDir } : {}),
      settled: false,
    };
    entry.timer.unref?.();
    pending.set(req.requestId, entry);
  }
  file.attach(() => ({
    pending: Array.from(pending.values()).filter(isPersistable).map(toPersisted),
    statuses: statuses.listPersistable(),
    onceGrants: store.once.listPersistable(),
    taskGrants: store.tasks.listPersistable(),
  }));
  const loaded =
    state.pending.length +
    state.statuses.length +
    state.onceGrants.length +
    state.taskGrants.length;
  if (loaded > 0) file.markDirty();
}
