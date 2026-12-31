// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Bridges non-Effect server callers onto the active Linux ProcessLauncher so they never fork the server process.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as LaunchedChild from "./launchedChild.ts";
import * as ProcessLauncher from "./ProcessLauncher.ts";

export type ServerChildProcess = NodeChildProcess.ChildProcess | LaunchedChild.LaunchedChild;

export interface SpawnServerChildOptions extends LaunchedChild.LaunchOptions {
  readonly windowsHide?: boolean | undefined;
  readonly spawner?: ChildProcessSpawner.ChildProcessSpawner["Service"] | undefined;
}

export interface RunServerProcessOptions {
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly stdin?: string | undefined;
  readonly detached?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxStdoutBytes?: number | undefined;
  readonly maxStderrBytes?: number | undefined;
  readonly failOnStdoutOverflow?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly spawner?: ChildProcessSpawner.ChildProcessSpawner["Service"] | undefined;
}

export interface RunServerProcessResult {
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly outputExceeded: boolean;
  readonly error?: string | undefined;
  readonly errnoCode?: string | undefined;
}

const DEFAULT_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const FORCE_KILL_DELAY_MS = 1_500;
const POST_TERMINATE_DRAIN_GRACE_MS = 2_000;

/**
 * Spawns through the active Linux ProcessLauncher helper when available, falling back to
 * `node:child_process.spawn` otherwise. `options.signal` cancels via `LaunchedChild.kill` when
 * routed through the launcher.
 */
export function spawnServerChild(
  command: string,
  args: ReadonlyArray<string>,
  options: SpawnServerChildOptions,
): ServerChildProcess {
  const spawner = options.spawner ?? ProcessLauncher.activeProcessLauncherSpawner();
  if (spawner !== undefined) {
    return LaunchedChild.makeLaunch(spawner)(command, args, {
      cwd: options.cwd,
      env: options.env,
      signal: options.signal,
      detached: options.detached,
      stdio: options.stdio,
    });
  }
  return NodeChildProcess.spawn(command, [...args], {
    cwd: options.cwd,
    env: options.env,
    signal: options.signal,
    detached: options.detached,
    stdio: [...options.stdio],
    shell: false,
    ...(options.windowsHide === undefined ? {} : { windowsHide: options.windowsHide }),
  });
}

function extractErrnoCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const record = error as {
    readonly code?: unknown;
    readonly cause?: unknown;
    readonly reason?: unknown;
  };
  if (typeof record.code === "string" && record.code.length > 0) return record.code;
  if (record.cause && typeof record.cause === "object") {
    const nested = extractErrnoCode(record.cause);
    if (nested) return nested;
  }
  if (record.reason && typeof record.reason === "object") {
    const reason = record.reason as { readonly _tag?: unknown; readonly cause?: unknown };
    const fromReasonCause = extractErrnoCode(reason.cause);
    if (fromReasonCause) return fromReasonCause;
    if (reason._tag === "NotFound") return "ENOENT";
    if (reason._tag === "PermissionDenied") return "EACCES";
  }
  return undefined;
}

function isPosixGroupAlive(pgid: number): boolean {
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

function killServerChildTree(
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
 * Runs a bounded non-shell command through the active Linux ProcessLauncher when available,
 * capturing stdout/stderr with strict byte caps, timeout, abort, and process-group cleanup.
 */
export function runServerProcess(
  command: string,
  args: ReadonlyArray<string>,
  options: RunServerProcessOptions = {},
): Promise<RunServerProcessResult> {
  if (options.signal?.aborted) {
    return Promise.resolve({
      exitCode: null,
      signalCode: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      aborted: true,
      outputExceeded: false,
      error: "Process aborted",
    });
  }

  const maxStdoutBytes =
    typeof options.maxStdoutBytes === "number" &&
    Number.isFinite(options.maxStdoutBytes) &&
    options.maxStdoutBytes > 0
      ? options.maxStdoutBytes
      : DEFAULT_MAX_BUFFER_BYTES;
  const maxStderrBytes =
    typeof options.maxStderrBytes === "number" &&
    Number.isFinite(options.maxStderrBytes) &&
    options.maxStderrBytes > 0
      ? options.maxStderrBytes
      : maxStdoutBytes;
  const detached = options.detached === true;
  const isPosixDetached = detached && NodePath.sep === "/";
  const hasStdin = options.stdin !== undefined;

  return new Promise((resolve) => {
    let settled = false;
    let exited = false;
    let terminated = false;
    let stdoutEnded = false;
    let stderrEnded = false;
    let exitCode: number | null = null;
    let signalCode: NodeJS.Signals | null = null;
    let timedOut = false;
    let aborted = false;
    let outputExceeded = false;
    let spawnError: string | undefined;
    let errnoCode: string | undefined;
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
    let drainGraceTimer: ReturnType<typeof setTimeout> | undefined;

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;

    let child: ServerChildProcess;
    try {
      child = spawnServerChild(command, args, {
        cwd: options.cwd,
        env: options.env,
        detached,
        stdio: [hasStdin ? "pipe" : "ignore", "pipe", "pipe"],
        spawner: options.spawner,
      });
    } catch (err) {
      resolve({
        exitCode: null,
        signalCode: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        aborted: false,
        outputExceeded: false,
        error: err instanceof Error ? err.message : String(err),
        errnoCode: extractErrnoCode(err),
      });
      return;
    }

    const clearForceKillIfSafe = () => {
      if (forceKillTimer === undefined) return;
      if (!exited) return;
      if (
        isPosixDetached &&
        terminated &&
        child.pid !== undefined &&
        isPosixGroupAlive(child.pid)
      ) {
        return;
      }
      clearTimeout(forceKillTimer);
      forceKillTimer = undefined;
    };

    const onStdoutData = (chunk: Buffer | string) => {
      if (settled || outputExceeded) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (stdoutBytes + buf.byteLength > maxStdoutBytes) {
        if (options.failOnStdoutOverflow === true) {
          outputExceeded = true;
          terminate();
          return;
        }
        const remaining = maxStdoutBytes - stdoutBytes;
        if (remaining > 0) {
          stdoutChunks.push(buf.subarray(0, remaining));
          stdoutBytes += remaining;
        }
        return;
      }
      stdoutChunks.push(buf);
      stdoutBytes += buf.byteLength;
    };

    const onStdoutDone = () => {
      stdoutEnded = true;
      maybeFinish();
    };

    const onStderrData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (stderrBytes + buf.byteLength > maxStderrBytes) {
        const remaining = maxStderrBytes - stderrBytes;
        if (remaining > 0) {
          stderrChunks.push(buf.subarray(0, remaining));
          stderrBytes += remaining;
        }
        return;
      }
      stderrChunks.push(buf);
      stderrBytes += buf.byteLength;
    };

    const onStderrDone = () => {
      stderrEnded = true;
      maybeFinish();
    };

    const onStdinError = () => {
      // Child may exit before consuming stdin.
    };

    const onSpawn = () => {
      if (terminated && !exited && forceKillTimer === undefined) {
        forceKillTimer = killServerChildTree(child, detached);
      }
    };

    const onChildError = (err: unknown) => {
      spawnError = err instanceof Error ? err.message : String(err);
      errnoCode = extractErrnoCode(err);
      finish();
    };

    const onChildExit = (code: number | null, sig: NodeJS.Signals | null) => {
      exited = true;
      exitCode = code;
      signalCode = sig;
      clearForceKillIfSafe();
      if (stdoutEnded && stderrEnded) {
        finish();
      } else {
        scheduleDrainGrace();
      }
    };

    const cleanupResources = () => {
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
      if (drainGraceTimer !== undefined) clearTimeout(drainGraceTimer);
      clearForceKillIfSafe();
      options.signal?.removeEventListener("abort", onAbort);
      child.off("spawn", onSpawn);
      child.off("error", onChildError);
      child.off("exit", onChildExit);
      if (child.stdout) {
        child.stdout.off("data", onStdoutData);
        child.stdout.off("end", onStdoutDone);
        child.stdout.off("close", onStdoutDone);
        child.stdout.off("error", onStdoutDone);
        if (!stdoutEnded && !child.stdout.destroyed) {
          child.stdout.destroy();
        }
      }
      if (child.stderr) {
        child.stderr.off("data", onStderrData);
        child.stderr.off("end", onStderrDone);
        child.stderr.off("close", onStderrDone);
        child.stderr.off("error", onStderrDone);
        if (!stderrEnded && !child.stderr.destroyed) {
          child.stderr.destroy();
        }
      }
      if (child.stdin) {
        child.stdin.off("error", onStdinError);
        if (!child.stdin.destroyed) {
          child.stdin.destroy();
        }
      }
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      cleanupResources();
      resolve({
        exitCode,
        signalCode,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
        aborted,
        outputExceeded,
        ...(spawnError === undefined ? {} : { error: spawnError }),
        ...(errnoCode === undefined ? {} : { errnoCode }),
      });
    };

    const maybeFinish = () => {
      if (exited && stdoutEnded && stderrEnded) {
        finish();
      }
    };

    const scheduleDrainGrace = () => {
      if (drainGraceTimer !== undefined || settled) return;
      drainGraceTimer = setTimeout(() => {
        finish();
      }, POST_TERMINATE_DRAIN_GRACE_MS);
      drainGraceTimer.unref();
    };

    const terminate = () => {
      terminated = true;
      if (forceKillTimer === undefined) {
        forceKillTimer = killServerChildTree(child, detached);
      }
      scheduleDrainGrace();
    };

    const onAbort = () => {
      aborted = true;
      terminate();
    };

    const timeoutTimer =
      typeof options.timeoutMs === "number" &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            terminate();
          }, options.timeoutMs)
        : undefined;
    timeoutTimer?.unref();

    options.signal?.addEventListener("abort", onAbort, { once: true });

    if (child.stdout) {
      child.stdout.on("data", onStdoutData);
      child.stdout.once("end", onStdoutDone);
      child.stdout.once("close", onStdoutDone);
      child.stdout.once("error", onStdoutDone);
    } else {
      stdoutEnded = true;
    }

    if (child.stderr) {
      child.stderr.on("data", onStderrData);
      child.stderr.once("end", onStderrDone);
      child.stderr.once("close", onStderrDone);
      child.stderr.once("error", onStderrDone);
    } else {
      stderrEnded = true;
    }

    child.once("spawn", onSpawn);
    child.once("error", onChildError);
    child.once("exit", onChildExit);

    if (hasStdin && child.stdin) {
      child.stdin.on("error", onStdinError);
      child.stdin.write(options.stdin, "utf8");
      child.stdin.end();
    }
  });
}
