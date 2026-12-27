// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, t3code/no-global-process-runtime -- Node child-process runner for the headless CLI's process port.
import * as NodeChildProcess from "node:child_process";

import { runSupervisedSpawn } from "./ciCerno.ts";
import type { ProcessRunner } from "./types.ts";

const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const KILL_GRACE_MS = 5_000;
const SHUTDOWN_GRACE_MS = 150;
const SHUTDOWN_POLL_MS = 15;
const TIMEOUT_EXIT_CODE = 124;

interface ActiveChild {
  readonly child: NodeChildProcess.ChildProcess;
  readonly useProcessGroup: boolean;
}

interface ProcessTableRow {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
}

interface KillTargetSet {
  readonly pids: Set<number>;
  readonly pgids: Set<number>;
}

const activeChildren = new Set<ActiveChild>();
let cleanupInstalled = false;
let shuttingDown = false;
let shutdownExitCode = 143;

function listProcessTable(): ReadonlyArray<ProcessTableRow> {
  if (process.platform === "win32") return [];
  const res = NodeChildProcess.spawnSync("ps", ["-eo", "pid=,ppid=,pgid="], {
    encoding: "utf8",
    timeout: 2_000,
    maxBuffer: 2 * 1024 * 1024,
  });
  if (res.status !== 0 || !res.stdout) return [];
  const rows: ProcessTableRow[] = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 3) continue;
    const pid = Number.parseInt(parts[0]!, 10);
    const ppid = Number.parseInt(parts[1]!, 10);
    const pgid = Number.parseInt(parts[2]!, 10);
    if (
      Number.isSafeInteger(pid) &&
      pid > 1 &&
      Number.isSafeInteger(ppid) &&
      Number.isSafeInteger(pgid)
    ) {
      rows.push({ pid, ppid, pgid });
    }
  }
  return rows;
}

function mergeDescendantTargets(
  targets: KillTargetSet,
  seeds: ReadonlyArray<{ readonly pid: number; readonly useProcessGroup: boolean }>,
): void {
  const table = listProcessTable();
  const byPid = new Map<number, ProcessTableRow>();
  const childrenByPpid = new Map<number, number[]>();
  const membersByPgid = new Map<number, number[]>();
  for (const row of table) {
    byPid.set(row.pid, row);
    const kids = childrenByPpid.get(row.ppid);
    if (kids) kids.push(row.pid);
    else childrenByPpid.set(row.ppid, [row.pid]);
    if (row.pgid > 1) {
      const members = membersByPgid.get(row.pgid);
      if (members) members.push(row.pid);
      else membersByPgid.set(row.pgid, [row.pid]);
    }
  }
  const selfPgid = byPid.get(process.pid)?.pgid;

  const queue: number[] = [];
  const visited = new Set<number>();
  const enqueue = (pid: number) => {
    if (pid <= 1 || pid === process.pid || visited.has(pid)) return;
    visited.add(pid);
    queue.push(pid);
  };

  for (const seed of seeds) {
    if (seed.pid > 1 && seed.pid !== process.pid) {
      targets.pids.add(seed.pid);
      enqueue(seed.pid);
      if (seed.useProcessGroup && seed.pid !== selfPgid) {
        targets.pgids.add(seed.pid);
      }
    }
  }
  for (const pid of targets.pids) enqueue(pid);
  for (const pgid of targets.pgids) {
    if (pgid === selfPgid) continue;
    for (const member of membersByPgid.get(pgid) ?? []) enqueue(member);
  }

  for (let i = 0; i < queue.length; i += 1) {
    const pid = queue[i]!;
    targets.pids.add(pid);
    const row = byPid.get(pid);
    if (row && row.pgid > 1 && row.pgid !== selfPgid) {
      targets.pgids.add(row.pgid);
      for (const member of membersByPgid.get(row.pgid) ?? []) enqueue(member);
    }
    for (const childPid of childrenByPpid.get(pid) ?? []) enqueue(childPid);
  }
}

function sendSignalSafe(target: number, signal: NodeJS.Signals): void {
  try {
    process.kill(target, signal);
  } catch {
    // Process or process group already exited.
  }
}

function killTargetSet(
  targets: KillTargetSet,
  signal: NodeJS.Signals,
  fallbackChildren: ReadonlyArray<ActiveChild> = [],
): void {
  if (process.platform !== "win32") {
    for (const pgid of targets.pgids) sendSignalSafe(-pgid, signal);
    for (const pid of targets.pids) sendSignalSafe(pid, signal);
  }
  for (const entry of fallbackChildren) {
    try {
      entry.child.kill(signal);
    } catch {
      // Already exited.
    }
  }
}

function isTargetPidOrGroupAlive(target: number): boolean {
  try {
    process.kill(target, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function isAnyTargetAlive(targets: KillTargetSet): boolean {
  if (process.platform === "win32") return false;
  for (const pgid of targets.pgids) {
    if (isTargetPidOrGroupAlive(-pgid)) return true;
  }
  for (const pid of targets.pids) {
    if (isTargetPidOrGroupAlive(pid)) return true;
  }
  return false;
}

function seedsOf(entries: ReadonlyArray<ActiveChild>) {
  return entries
    .filter((entry): entry is ActiveChild & { readonly child: { readonly pid: number } } =>
      Boolean(entry.child.pid),
    )
    .map((entry) => ({ pid: entry.child.pid, useProcessGroup: entry.useProcessGroup }));
}

const onProcessExit = (): void => {
  if (activeChildren.size === 0) return;
  const entries = [...activeChildren];
  const targets: KillTargetSet = { pids: new Set(), pgids: new Set() };
  mergeDescendantTargets(targets, seedsOf(entries));
  killTargetSet(targets, "SIGKILL", entries);
  mergeDescendantTargets(targets, seedsOf(entries));
  killTargetSet(targets, "SIGKILL", entries);
};

function handleTerminationSignal(signal: "SIGTERM" | "SIGINT"): void {
  const ownHandler = signal === "SIGTERM" ? onSigterm : onSigint;
  const hasOtherHandlers = process.listeners(signal).some((fn) => fn !== ownHandler);
  if (hasOtherHandlers || shuttingDown) return;
  shuttingDown = true;
  shutdownExitCode = signal === "SIGINT" ? 130 : 143;

  const entries = [...activeChildren];
  const targets: KillTargetSet = { pids: new Set(), pgids: new Set() };
  mergeDescendantTargets(targets, seedsOf(entries));
  killTargetSet(targets, "SIGTERM", entries);

  const exitCode = shutdownExitCode;
  const finish = () => {
    mergeDescendantTargets(targets, seedsOf(entries));
    killTargetSet(targets, "SIGKILL", entries);
    mergeDescendantTargets(targets, seedsOf(entries));
    killTargetSet(targets, "SIGKILL", entries);
    process.exit(exitCode);
  };
  if (!isAnyTargetAlive(targets)) {
    finish();
    return;
  }
  const deadline = setTimeout(finish, SHUTDOWN_GRACE_MS);
  const poll = setInterval(() => {
    mergeDescendantTargets(targets, seedsOf(entries));
    killTargetSet(targets, "SIGTERM", entries);
    if (!isAnyTargetAlive(targets)) {
      clearTimeout(deadline);
      clearInterval(poll);
      finish();
    }
  }, SHUTDOWN_POLL_MS);
}

const onSigterm = (): void => handleTerminationSignal("SIGTERM");
const onSigint = (): void => handleTerminationSignal("SIGINT");

function trackActiveChild(entry: ActiveChild): () => void {
  activeChildren.add(entry);
  if (!cleanupInstalled) {
    cleanupInstalled = true;
    process.on("SIGTERM", onSigterm);
    process.on("SIGINT", onSigint);
    process.on("exit", onProcessExit);
  }
  return () => {
    activeChildren.delete(entry);
    if (activeChildren.size === 0 && cleanupInstalled && !shuttingDown) {
      cleanupInstalled = false;
      process.off("SIGTERM", onSigterm);
      process.off("SIGINT", onSigint);
      process.off("exit", onProcessExit);
    }
  };
}

export const nodeProcessRunner: ProcessRunner = (input) => {
  if (shuttingDown) {
    return new Promise(() => {});
  }
  if (input.supervise) {
    return runSupervisedSpawn({ ...input, supervise: input.supervise });
  }
  return new Promise((resolve, reject) => {
    const hasTimeout = input.timeoutMs !== undefined && input.timeoutMs > 0;
    const useProcessGroup = hasTimeout && process.platform !== "win32";
    const child = NodeChildProcess.spawn(input.command, [...input.args], {
      cwd: input.cwd,
      env: input.replaceEnv ? { ...input.env } : { ...process.env, ...input.env },
      detached: useProcessGroup,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const entry: ActiveChild = { child, useProcessGroup };
    const untrack = trackActiveChild(entry);
    const timeoutTargets: KillTargetSet = { pids: new Set(), pgids: new Set() };
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const clearTimers = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (killTimer !== null) {
        clearTimeout(killTimer);
        killTimer = null;
      }
    };

    if (hasTimeout) {
      timer = setTimeout(() => {
        timedOut = true;
        mergeDescendantTargets(timeoutTargets, seedsOf([entry]));
        killTargetSet(timeoutTargets, "SIGTERM", [entry]);
        killTimer = setTimeout(() => {
          mergeDescendantTargets(timeoutTargets, seedsOf([entry]));
          killTargetSet(timeoutTargets, "SIGKILL", [entry]);
        }, KILL_GRACE_MS);
        killTimer.unref();
      }, input.timeoutMs);
      timer.unref();
    }

    child.stdout.on("data", (chunk: Buffer) => {
      if (outBytes < MAX_OUTPUT_BYTES) out.push(chunk);
      outBytes += chunk.length;
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (errBytes < MAX_OUTPUT_BYTES) err.push(chunk);
      errBytes += chunk.length;
    });
    child.on("error", (error) => {
      clearTimers();
      untrack();
      if (shuttingDown) return;
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimers();
      if (timedOut) {
        mergeDescendantTargets(timeoutTargets, seedsOf([entry]));
        killTargetSet(timeoutTargets, "SIGKILL", [entry]);
      }
      untrack();
      if (shuttingDown) return;
      const stderrText = Buffer.concat(err).toString("utf8");
      const timeoutNote = timedOut
        ? `${stderrText && !stderrText.endsWith("\n") ? "\n" : ""}ship-queue: process timed out after ${input.timeoutMs}ms\n`
        : "";
      resolve({
        exitCode: timedOut ? TIMEOUT_EXIT_CODE : (code ?? (signal ? 128 : 1)),
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: `${stderrText}${timeoutNote}`,
      });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input.stdin ?? "");
  });
};
