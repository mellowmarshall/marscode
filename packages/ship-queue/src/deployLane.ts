// oxlint-disable effecttsgo/global-timers -- One deploy at a time per repo, across processes and across the jobs of one worker process.
import { claimLock, lockHolder, releaseLock, type IsAlive } from "./processLocks.ts";
import { sameProcess, type ProcessIdentity } from "./processIdentity.ts";

const LANE_POLL_MS = 1_000;
const LANE_WAIT_TIMEOUT_MS = 60 * 60_000;

const lanesHeldHere = new Set<string>();
const approvedDeploysHere = new Map<string, number>();

/** `claimLock` admits its own process again, so jobs of one worker also need the in-process claim. */
export function claimDeployLane(
  lockPath: string,
  self: ProcessIdentity,
  isAlive: IsAlive,
): boolean {
  if (lanesHeldHere.has(lockPath)) return false;
  if (!claimLock(lockPath, self, isAlive)) return false;
  lanesHeldHere.add(lockPath);
  return true;
}

export function releaseDeployLane(lockPath: string, self: ProcessIdentity): void {
  lanesHeldHere.delete(lockPath);
  releaseLock(lockPath, self);
}

/** Deploy grants are revoked per repo, so they must outlive every approved deploy of that repo. */
export function beginApprovedDeploy(lockPath: string): void {
  approvedDeploysHere.set(lockPath, (approvedDeploysHere.get(lockPath) ?? 0) + 1);
}

export function endApprovedDeploy(lockPath: string): void {
  const left = (approvedDeploysHere.get(lockPath) ?? 0) - 1;
  if (left > 0) approvedDeploysHere.set(lockPath, left);
  else approvedDeploysHere.delete(lockPath);
}

export function hasApprovedDeploy(lockPath: string): boolean {
  return approvedDeploysHere.has(lockPath);
}

function deployLaneBusy(lockPath: string, self: ProcessIdentity, isAlive: IsAlive): boolean {
  if (lanesHeldHere.has(lockPath)) return true;
  const holder = lockHolder(lockPath);
  return holder !== null && !sameProcess(holder, self) && isAlive(holder);
}

/** Resolves when no deploy holds the lane; `onWait` runs once, only when there is a wait. */
export async function waitForDeployLane(input: {
  readonly lockPath: string;
  readonly self: ProcessIdentity;
  readonly isAlive: IsAlive;
  readonly onWait: () => void;
  readonly pollMs?: number | undefined;
  readonly timeoutMs?: number | undefined;
}): Promise<"free" | "waited" | "timeout"> {
  const busy = () => deployLaneBusy(input.lockPath, input.self, input.isAlive);
  if (!busy()) return "free";
  input.onWait();
  const deadline = performance.now() + (input.timeoutMs ?? LANE_WAIT_TIMEOUT_MS);
  while (busy()) {
    if (performance.now() >= deadline) return "timeout";
    await new Promise<void>((resolve) => {
      setTimeout(resolve, input.pollMs ?? LANE_POLL_MS);
    });
  }
  return "waited";
}
