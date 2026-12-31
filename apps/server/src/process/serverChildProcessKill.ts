// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Process-tree signaling and post-finish SIGKILL lifecycle cleanup for serverChildProcess.
import * as NodePath from "node:path";

import type { ServerChildProcess } from "./serverChildProcess.ts";

const FORCE_KILL_DELAY_MS = 1_500;

/** Stateless error sink so post-teardown stream/child errors never throw uncaught or pin buffers. */
export const ignoreChildError = () => {};

export function isPosixGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code !== "ESRCH";
  }
}

function signalServerChildTree(
  child: ServerChildProcess,
  pid: number,
  detachedGroup: boolean,
  signal: NodeJS.Signals,
): void {
  if (detachedGroup && NodePath.sep === "/") {
    try {
      process.kill(-pid, signal);
      return;
    } catch (error) {
      // ESRCH means the entire process group is gone; never fall back to child.kill(pid) on a
      // detached group where the leader may have exited and its PID could be reused.
      if ((error as NodeJS.ErrnoException)?.code === "ESRCH") return;
    }
  }
  try {
    child.kill(signal);
  } catch {
    // already exited
  }
}

export function killServerChildTree(
  child: ServerChildProcess,
  detachedGroup: boolean,
): ReturnType<typeof setTimeout> | undefined {
  const pid = child.pid;
  if (pid === undefined) {
    try {
      child.kill("SIGTERM");
    } catch {
      // already exited or failed to start
    }
    return undefined;
  }
  signalServerChildTree(child, pid, detachedGroup, "SIGTERM");
  const forceTimer = setTimeout(() => {
    signalServerChildTree(child, pid, detachedGroup, "SIGKILL");
  }, FORCE_KILL_DELAY_MS);
  forceTimer.unref();
  return forceTimer;
}

/**
 * Buffer-free post-finish lifecycle guard: keeps SIGKILL escalation active if a terminated child
 * spawns after the drain grace window, and cancels any armed SIGKILL timer as soon as safe on exit.
 */
export function attachPostFinishCleanup(
  child: ServerChildProcess,
  detached: boolean,
  existingForceTimer: ReturnType<typeof setTimeout> | undefined,
): void {
  const isPosixDetached = detached && NodePath.sep === "/";
  let timer = existingForceTimer;

  const clearTimerIfSafe = () => {
    if (timer === undefined) return;
    if (isPosixDetached && child.pid !== undefined && isPosixGroupAlive(child.pid)) {
      return;
    }
    clearTimeout(timer);
    timer = undefined;
  };

  const onLateExit = () => {
    child.off("spawn", onLateSpawn);
    child.off("error", onLateError);
    clearTimerIfSafe();
  };

  const onLateError = () => {
    child.off("spawn", onLateSpawn);
    child.off("exit", onLateExit);
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const onLateSpawn = () => {
    child.off("error", onLateError);
    if (timer === undefined) {
      timer = killServerChildTree(child, detached);
    }
  };

  child.once("exit", onLateExit);
  if (timer === undefined && child.pid === undefined) {
    child.once("spawn", onLateSpawn);
    child.once("error", onLateError);
  }
}
