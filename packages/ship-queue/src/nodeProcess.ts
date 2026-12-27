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

const activeChildren = new Set<ActiveChild>();
let cleanupInstalled = false;
let shuttingDown = false;

function killProcessTree(
  child: NodeChildProcess.ChildProcess,
  signal: NodeJS.Signals,
  useProcessGroup = true,
): void {
  const pid = child.pid;
  if (useProcessGroup && pid && process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Fall back to direct child kill when not a process-group leader.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Process already exited.
  }
}

function isTreeAlive(entry: ActiveChild): boolean {
  const pid = entry.child.pid;
  if (!pid) return false;
  const target = entry.useProcessGroup && process.platform !== "win32" ? -pid : pid;
  try {
    process.kill(target, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

const onProcessExit = (): void => {
  for (const entry of activeChildren) {
    killProcessTree(entry.child, "SIGKILL", entry.useProcessGroup);
  }
};

function handleTerminationSignal(signal: "SIGTERM" | "SIGINT"): void {
  const targets = [...activeChildren];
  for (const entry of targets) {
    killProcessTree(entry.child, "SIGTERM", entry.useProcessGroup);
  }
  const ownHandler = signal === "SIGTERM" ? onSigterm : onSigint;
  const hasOtherHandlers = process.listeners(signal).some((fn) => fn !== ownHandler);
  if (hasOtherHandlers || shuttingDown) return;
  shuttingDown = true;
  const exitCode = signal === "SIGINT" ? 130 : 143;
  const finish = () => {
    for (const entry of targets) {
      killProcessTree(entry.child, "SIGKILL", entry.useProcessGroup);
    }
    process.exit(exitCode);
  };
  if (!targets.some(isTreeAlive)) {
    finish();
    return;
  }
  const deadline = setTimeout(finish, SHUTDOWN_GRACE_MS);
  const poll = setInterval(() => {
    if (!targets.some(isTreeAlive)) {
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
    const untrack = trackActiveChild({ child, useProcessGroup });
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
        killProcessTree(child, "SIGTERM", useProcessGroup);
        killTimer = setTimeout(() => {
          killProcessTree(child, "SIGKILL", useProcessGroup);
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
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimers();
      if (timedOut && useProcessGroup) {
        killProcessTree(child, "SIGKILL", useProcessGroup);
      }
      untrack();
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
