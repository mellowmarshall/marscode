// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers -- Cross-process per-host maintenance lock and active CI job drain for ship-queue.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { readCiHostEntries } from "./ciHosts.ts";
import { isEnded, listJobIds, readJob, updateJob } from "./jobStore.ts";
import {
  currentProcessIdentity,
  isProcessAlive,
  sameProcess,
  type ProcessIdentity,
} from "./processIdentity.ts";
import { claimLock, lockHolder, releaseLock, type IsAlive } from "./processLocks.ts";

export const DEFAULT_HOST_MAINTENANCE_MAX_AGE_MS = 30 * 60_000;
export const DEFAULT_HOST_IDLE_WAIT_MS = 10 * 60_000;
export const DEFAULT_HOST_IDLE_POLL_MS = 1_000;
const LOCK_HEARTBEAT_MS = 60_000;

const SAFE_HOST_RE = /^[A-Za-z0-9._-]+$/;
/** Prevents reentrant same-process acquisition (`claimLock` allows same-PID re-entry). */
const activeInProcessLocks = new Set<string>();

export function hostMaintenanceLockPath(queueRoot: string, hostName: string): string {
  const safe = SAFE_HOST_RE.test(hostName) ? hostName : hostName.replace(/[^A-Za-z0-9._-]/g, "_");
  return NodePath.join(queueRoot, "hosts", `${safe}.maint.lock`);
}

function isLockFresh(lockPath: string, nowMs: number, maxAgeMs: number): boolean {
  try {
    const st = NodeFS.statSync(lockPath);
    return nowMs - st.mtimeMs <= maxAgeMs;
  } catch {
    return false;
  }
}

/**
 * True when a live process currently holds a non-expired maintenance lock on `hostName`.
 * Used by `ciRouter` and `ciSteps` so new CI jobs never route onto a host mid-sync or mid-provision.
 */
export function isHostUnderMaintenance(
  queueRoot: string,
  hostName: string,
  options?: {
    readonly isAlive?: IsAlive | undefined;
    readonly nowMs?: number | undefined;
    readonly maxAgeMs?: number | undefined;
  },
): boolean {
  const lockPath = hostMaintenanceLockPath(queueRoot, hostName);
  const holder = lockHolder(lockPath);
  if (!holder) return false;
  const checkAlive = options?.isAlive ?? isProcessAlive;
  if (!checkAlive(holder)) return false;
  const nowMs = options?.nowMs ?? Date.now();
  const maxAgeMs = options?.maxAgeMs ?? DEFAULT_HOST_MAINTENANCE_MAX_AGE_MS;
  return isLockFresh(lockPath, nowMs, maxAgeMs);
}

/**
 * Returns open, non-ended job IDs that currently hold `ci_lease` on `hostName` (and `"local"` when
 * `isLocal` is true), ignoring jobs whose recorded worker process is already dead.
 */
export function listActiveCiJobsOnHost(
  queueRoot: string,
  hostName: string,
  options?: {
    readonly isLocal?: boolean | undefined;
    readonly excludeJobId?: string | undefined;
    readonly isAlive?: IsAlive | undefined;
  },
): ReadonlyArray<string> {
  const checkAlive = options?.isAlive ?? isProcessAlive;
  const active: string[] = [];
  for (const id of listJobIds(queueRoot, { open: true })) {
    if (options?.excludeJobId && id === options.excludeJobId) continue;
    const job = readJob(queueRoot, id);
    if (!job || isEnded(job)) continue;
    const leasedHost = job.ci_lease?.host;
    if (!leasedHost) continue;
    const matches =
      leasedHost === hostName || (Boolean(options?.isLocal) && leasedHost === "local");
    if (!matches) continue;
    if (job.worker && !checkAlive(job.worker)) continue;
    active.push(id);
  }
  return active;
}

/**
 * Dekker-style lease claim: records `ci_lease` for `hostName` and immediately re-checks the host's
 * maintenance lock (plus the manifest local host name when `hostName === "local"`). Because
 * maintenance claims `.maint.lock` BEFORE scanning `ci_lease`, at least one side observes the
 * other's write, closing the route-to-lease TOCTOU window.
 */
export function claimCiLeaseUnlessMaintenance(
  queueRoot: string,
  jobId: string,
  hostName: string,
  options?: {
    readonly nowIso?: string | undefined;
    readonly manifestPath?: string | undefined;
    readonly isAlive?: IsAlive | undefined;
    readonly nowMs?: number | undefined;
    readonly maxAgeMs?: number | undefined;
  },
): boolean {
  const nowIso = options?.nowIso ?? new Date().toISOString();
  updateJob(queueRoot, jobId, {
    ci_wait: undefined,
    ci_lease: { host: hostName, routed_at: nowIso },
  });
  const checkNames = [hostName];
  if (hostName === "local") {
    const localName = readCiHostEntries({ overridePath: options?.manifestPath }).find(
      (h) => h.ssh === null,
    )?.name;
    if (localName && localName !== "local") checkNames.push(localName);
  }
  const underMaint = checkNames.some((name) =>
    isHostUnderMaintenance(queueRoot, name, {
      isAlive: options?.isAlive,
      nowMs: options?.nowMs,
      maxAgeMs: options?.maxAgeMs,
    }),
  );
  if (underMaint) {
    updateJob(queueRoot, jobId, { ci_lease: undefined });
    return false;
  }
  return true;
}

export type HostMaintenanceLockResult<T> =
  | { readonly acquired: true; readonly value: T }
  | {
      readonly acquired: false;
      readonly reason: "locked" | "busy" | "busy_timeout";
      readonly activeJobIds?: ReadonlyArray<string> | undefined;
    };

export interface WithHostMaintenanceLockInput {
  readonly queueRoot: string;
  readonly hostName: string;
  /** True when `hostName` is the manifest's local (`ssh: null`) host; also drains `"local"` leases. */
  readonly isLocal?: boolean | undefined;
  /** Max ms to wait for active CI jobs on `hostName` to finish (0 = skip immediately if busy). */
  readonly waitForIdleMs?: number | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly maxAgeMs?: number | undefined;
  readonly excludeJobId?: string | undefined;
  readonly self?: ProcessIdentity | undefined;
  readonly isAlive?: IsAlive | undefined;
  readonly nowMs?: (() => number) | undefined;
  readonly sleepMs?: ((ms: number) => Promise<void>) | undefined;
  readonly onWaiting?: ((activeJobIds: ReadonlyArray<string>) => void) | undefined;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function touchOwnedLock(lockPath: string, self: ProcessIdentity): void {
  const holder = lockHolder(lockPath);
  if (!holder || !sameProcess(holder, self)) return;
  const now = new Date();
  try {
    NodeFS.utimesSync(lockPath, now, now);
  } catch {
    // Best-effort heartbeat; lock may have just been released.
  }
}

/**
 * Moves an expired lock aside under a serialized `.reap` lock, re-checking freshness and content
 * after rename so a freshly heartbeated or newly acquired live lock is never unlinked.
 */
function reapExpiredLock(
  lockPath: string,
  self: ProcessIdentity,
  isAlive: IsAlive,
  nowMs: number,
  maxAgeMs: number,
): boolean {
  const reapGuard = `${lockPath}.reap`;
  if (!claimLock(reapGuard, self, isAlive)) return false;
  try {
    let beforeRaw: string;
    try {
      if (isLockFresh(lockPath, nowMs, maxAgeMs)) return false;
      beforeRaw = NodeFS.readFileSync(lockPath, "utf8");
    } catch {
      return false;
    }
    const aside = `${lockPath}.expired.${NodeCrypto.randomUUID()}`;
    try {
      NodeFS.renameSync(lockPath, aside);
    } catch {
      return false;
    }
    try {
      const movedRaw = NodeFS.readFileSync(aside, "utf8");
      if (movedRaw !== beforeRaw || isLockFresh(aside, nowMs, maxAgeMs)) {
        try {
          NodeFS.linkSync(aside, lockPath);
        } catch {
          // Another caller already linked its own lock.
        }
        return false;
      }
      return true;
    } finally {
      NodeFS.rmSync(aside, { force: true });
    }
  } finally {
    releaseLock(reapGuard, self);
  }
}

function tryClaimWithTtl(
  lockPath: string,
  self: ProcessIdentity,
  isAlive: IsAlive,
  nowMs: number,
  maxAgeMs: number,
): boolean {
  if (claimLock(lockPath, self, isAlive)) return true;
  if (reapExpiredLock(lockPath, self, isAlive, nowMs, maxAgeMs)) {
    return claimLock(lockPath, self, isAlive);
  }
  return false;
}

/**
 * Acquires the per-host cross-process maintenance lock FIRST (blocking new CI job dispatches onto
 * `hostName`), drains any active CI jobs on `hostName` up to `waitForIdleMs`, executes `fn`, and
 * always releases the lock on exit.
 */
export async function withHostMaintenanceLock<T>(
  input: WithHostMaintenanceLockInput,
  fn: () => Promise<T>,
): Promise<HostMaintenanceLockResult<T>> {
  const lockPath = hostMaintenanceLockPath(input.queueRoot, input.hostName);
  const lockKey = NodePath.resolve(lockPath);
  const self = input.self ?? currentProcessIdentity();
  const checkAlive = input.isAlive ?? isProcessAlive;
  const nowFn = input.nowMs ?? (() => Date.now());
  const maxAgeMs = input.maxAgeMs ?? DEFAULT_HOST_MAINTENANCE_MAX_AGE_MS;
  const waitForIdleMs = Math.max(0, input.waitForIdleMs ?? DEFAULT_HOST_IDLE_WAIT_MS);
  const pollMs = Math.max(10, input.pollIntervalMs ?? DEFAULT_HOST_IDLE_POLL_MS);
  const sleep = input.sleepMs ?? defaultSleep;

  if (activeInProcessLocks.has(lockKey)) {
    return { acquired: false, reason: "locked" };
  }
  if (!tryClaimWithTtl(lockPath, self, checkAlive, nowFn(), maxAgeMs)) {
    return { acquired: false, reason: "locked" };
  }
  activeInProcessLocks.add(lockKey);

  const heartbeat = setInterval(() => touchOwnedLock(lockPath, self), LOCK_HEARTBEAT_MS);
  heartbeat.unref();

  try {
    const queryOpts = {
      isLocal: input.isLocal,
      excludeJobId: input.excludeJobId,
      isAlive: checkAlive,
    };
    let active = listActiveCiJobsOnHost(input.queueRoot, input.hostName, queryOpts);
    if (active.length > 0) {
      if (waitForIdleMs === 0) {
        return { acquired: false, reason: "busy", activeJobIds: active };
      }
      input.onWaiting?.(active);
      const deadline = nowFn() + waitForIdleMs;
      while (active.length > 0 && nowFn() < deadline) {
        const remaining = Math.max(1, deadline - nowFn());
        await sleep(Math.min(pollMs, remaining));
        active = listActiveCiJobsOnHost(input.queueRoot, input.hostName, queryOpts);
      }
      if (active.length > 0) {
        return { acquired: false, reason: "busy_timeout", activeJobIds: active };
      }
    }

    touchOwnedLock(lockPath, self);
    const value = await fn();
    return { acquired: true, value };
  } finally {
    clearInterval(heartbeat);
    activeInProcessLocks.delete(lockKey);
    releaseLock(lockPath, self);
  }
}
