// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Bridges non-Effect server callers onto the active Linux ProcessLauncher so they never fork the server process.
import * as NodeChildProcess from "node:child_process";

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
 * Spawns a child process through the active Linux ProcessLauncher helper when available so the
 * main server process is never forked directly. Falls back to `node:child_process.spawn` outside
 * a running Linux ProcessLauncher (macOS, Windows, standalone CLIs, or unit tests).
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
  const target = detachedGroup ? -pid : pid;
  const send = (signal: NodeJS.Signals) => {
    try {
      process.kill(target, signal);
    } catch {
      try {
        child.kill(signal);
      } catch {
        // already exited
      }
    }
  };
  send("SIGTERM");
  const forceTimer = setTimeout(() => {
    send("SIGKILL");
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
  const hasStdin = options.stdin !== undefined;

  return new Promise((resolve) => {
    let settled = false;
    let exited = false;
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

    const child = spawnServerChild(command, args, {
      cwd: options.cwd,
      env: options.env,
      detached,
      stdio: [hasStdin ? "pipe" : "ignore", "pipe", "pipe"],
      spawner: options.spawner,
    });

    const cleanupTimers = () => {
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
      if (forceKillTimer !== undefined) clearTimeout(forceKillTimer);
      if (drainGraceTimer !== undefined) clearTimeout(drainGraceTimer);
      options.signal?.removeEventListener("abort", onAbort);
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      cleanupTimers();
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

    const stdout = child.stdout;
    if (stdout) {
      stdout.on("data", (chunk: Buffer | string) => {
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
      });
      stdout.once("end", () => {
        stdoutEnded = true;
        maybeFinish();
      });
      stdout.once("close", () => {
        stdoutEnded = true;
        maybeFinish();
      });
      stdout.once("error", () => {
        stdoutEnded = true;
        maybeFinish();
      });
    } else {
      stdoutEnded = true;
    }

    const stderr = child.stderr;
    if (stderr) {
      stderr.on("data", (chunk: Buffer | string) => {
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
      });
      stderr.once("end", () => {
        stderrEnded = true;
        maybeFinish();
      });
      stderr.once("close", () => {
        stderrEnded = true;
        maybeFinish();
      });
      stderr.once("error", () => {
        stderrEnded = true;
        maybeFinish();
      });
    } else {
      stderrEnded = true;
    }

    child.once("error", (err: unknown) => {
      spawnError = err instanceof Error ? err.message : String(err);
      errnoCode = extractErrnoCode(err);
      finish();
    });

    child.once("exit", (code: number | null, sig: NodeJS.Signals | null) => {
      exited = true;
      exitCode = code;
      signalCode = sig;
      if (forceKillTimer !== undefined) {
        clearTimeout(forceKillTimer);
        forceKillTimer = undefined;
      }
      if (stdoutEnded && stderrEnded) {
        finish();
      } else {
        scheduleDrainGrace();
      }
    });

    if (hasStdin && child.stdin) {
      child.stdin.on("error", () => {
        // Child may exit before consuming stdin.
      });
      child.stdin.write(options.stdin, "utf8");
      child.stdin.end();
    }
  });
}
