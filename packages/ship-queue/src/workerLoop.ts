// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Queue worker poll loop, signal shutdown, and transient systemd scope reaping.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { claimLock, releaseLock, versionWorkerLockPath, workerLockPath } from "./processLocks.ts";
import type { ShipQueueDeps } from "./types.ts";
import { dispatchRepoDrains, hasOpenJobsForWorker, runDueWork } from "./worker.ts";
import { reapOwnWorkerScopeChildren, resolveOwnWorkerScope } from "./workerScope.ts";
import { readCurrentWorkerVersion } from "./workerVersion.ts";

const WORK_TICK_MS = 2_000;

export interface WorkerLoopIo {
  readonly stdout: (text: string) => void;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly reapScope?: (() => Promise<unknown>) | undefined;
}

/** One worker per pinned version (zero global drain lock across versions), recorded with its start time. */
export async function runWork(
  deps: ShipQueueDeps,
  io: WorkerLoopIo,
  once: boolean,
  tickMs: number = WORK_TICK_MS,
): Promise<number> {
  const ownScope = resolveOwnWorkerScope({ env: io.env });
  const lockOpts = ownScope ? { scopeUnit: ownScope.unitName } : undefined;
  const selfVersion = deps.workerVersion?.version;
  const primaryLock = selfVersion
    ? versionWorkerLockPath(deps.root, selfVersion)
    : workerLockPath(deps.root);
  if (!claimLock(primaryLock, deps.self, deps.isProcessAlive, lockOpts)) {
    io.stdout("ship-queue: a worker is already running\n");
    return 0;
  }
  const legacyLock = workerLockPath(deps.root);
  if (selfVersion) {
    // Best-effort legacy lock pointer; never blocks a newer version worker when an older one is draining.
    claimLock(legacyLock, deps.self, deps.isProcessAlive, lockOpts);
  }
  const activeRepos = new Map<string, Promise<void>>();
  const inFlightTasks = new Set<Promise<void>>();
  let fatalErr: unknown = null;
  let stopRequested = false;
  let wakeTick: (() => void) | null = null;
  const onStopSignal = () => {
    stopRequested = true;
    wakeTick?.();
  };
  if (!once) {
    process.on("SIGTERM", onStopSignal);
    process.on("SIGINT", onStopSignal);
  }
  try {
    if (once) {
      const res = await runDueWork(deps);
      for (const id of res.ended) io.stdout(`ended job=${id}\n`);
      return 0;
    }
    for (;;) {
      if (stopRequested || !NodeFS.existsSync(deps.root)) return 0;
      dispatchRepoDrains(deps, activeRepos, {
        allTasks: inFlightTasks,
        onEnded: (id) => io.stdout(`ended job=${id}\n`),
        onError: (err) => {
          fatalErr ??= err;
        },
      });
      if (fatalErr !== null) throw fatalErr;
      const currentVersion = readCurrentWorkerVersion(deps.root)?.version;
      if (
        activeRepos.size === 0 &&
        inFlightTasks.size === 0 &&
        !hasOpenJobsForWorker(deps.root, selfVersion, currentVersion)
      ) {
        return 0;
      }
      if (stopRequested) return 0;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          wakeTick = null;
          resolve();
        }, tickMs);
        wakeTick = () => {
          clearTimeout(timer);
          wakeTick = null;
          resolve();
        };
      });
    }
  } catch (err) {
    // A detached worker has no terminal; its own failures land beside the queue.
    if (NodeFS.existsSync(deps.root)) {
      NodeFS.appendFileSync(
        NodePath.join(deps.root, "worker.log"),
        `${deps.clock.now()} worker ${deps.self.pid}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
      );
    }
    return 1;
  } finally {
    if (!once) {
      process.off("SIGTERM", onStopSignal);
      process.off("SIGINT", onStopSignal);
    }
    try {
      const pending = [...new Set([...inFlightTasks, ...activeRepos.values()])];
      if (pending.length > 0) await Promise.allSettled(pending);
      if (io.reapScope) await io.reapScope();
      else if (ownScope) await reapOwnWorkerScopeChildren({ env: io.env });
    } finally {
      releaseLock(primaryLock, deps.self);
      if (selfVersion) releaseLock(legacyLock, deps.self);
    }
  }
}
