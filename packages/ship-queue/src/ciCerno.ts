// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off - Cerno-supervised execution and output-driven progress reporting for CI and post-merge steps.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { jobDir } from "./jobStore.ts";
import type { ProcessResult, StepSuperviseOptions } from "./types.ts";

const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const KILL_GRACE_MS = 5_000;
const TIMEOUT_EXIT_CODE = 124;
const CANCEL_EXIT_CODE = 143;
const CANCEL_POLL_MS = 2_000;
export const DEFAULT_PROGRESS_INTERVAL_MS = 60_000;
export const DEFAULT_CERNO_STALL_TIMEOUT_SEC = 180;

/** Live streaming output log inside `jobs/<id>/` so T3's CernoProcessBridge pairs it to `ship:<id>`. */
export function ciLiveLogPath(queueRoot: string, jobId: string): string {
  return NodePath.join(jobDir(queueRoot, jobId), "ci-live.log");
}

/** Removes a job's transient live step log once a CI or post-merge pass finishes. */
export function clearCiLiveLog(queueRoot: string, jobId: string): void {
  try {
    NodeFS.rmSync(ciLiveLogPath(queueRoot, jobId), { force: true });
  } catch {
    // ignore cleanup errors
  }
}

function isExecutableFile(filePath: string): boolean {
  try {
    const st = NodeFS.statSync(filePath);
    if (!st.isFile()) return false;
    NodeFS.accessSync(filePath, NodeFS.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolves the local `cerno` binary (`SHIP_QUEUE_CERNO=0` disables; checks override, `~/.local/bin/cerno`, then `PATH`). */
export function resolveCernoBinary(
  env: NodeJS.ProcessEnv = process.env,
  homeDir = NodeOS.homedir(),
): string | null {
  if (env.SHIP_QUEUE_CERNO?.trim() === "0") return null;
  const explicit = env.SHIP_QUEUE_CERNO_BIN?.trim();
  if (explicit) return isExecutableFile(explicit) ? explicit : null;
  const localDefault = NodePath.join(homeDir, ".local", "bin", "cerno");
  if (isExecutableFile(localDefault)) return localDefault;
  const pathVal = env.PATH ?? "";
  for (const dir of pathVal.split(NodePath.delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    const cand = NodePath.join(trimmed, "cerno");
    if (isExecutableFile(cand)) return cand;
  }
  return null;
}

function killProcessTree(child: NodeChildProcess.ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone CLI has no Effect runtime.
  if (pid && process.platform !== "win32") {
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

function formatByteDelta(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function prepareLiveLogFile(liveLogPath: string): void {
  NodeFS.mkdirSync(NodePath.dirname(liveLogPath), { recursive: true, mode: 0o700 });
  const fd = NodeFS.openSync(
    liveLogPath,
    NodeFS.constants.O_WRONLY | NodeFS.constants.O_CREAT | NodeFS.constants.O_TRUNC,
    0o600,
  );
  NodeFS.closeSync(fd);
}

function readBoundedLogFile(liveLogPath: string): string {
  let fd: number | undefined;
  try {
    fd = NodeFS.openSync(liveLogPath, NodeFS.constants.O_RDONLY);
    const size = NodeFS.fstatSync(fd).size;
    if (size <= 0) return "";
    const toRead = Math.min(size, MAX_OUTPUT_BYTES);
    const buf = Buffer.allocUnsafe(toRead);
    const bytesRead = NodeFS.readSync(fd, buf, 0, toRead, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) {
      try {
        NodeFS.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function fileSizeSafe(filePath: string): number {
  try {
    return NodeFS.statSync(filePath).size;
  } catch {
    return 0;
  }
}

export interface CernoMonitorEvent {
  readonly event: string;
  readonly level?: string | undefined;
  readonly signal?: string | undefined;
  readonly exit_code?: number | undefined;
  readonly idle_sec?: number | undefined;
  readonly wchan?: string | undefined;
  readonly has_remote_socket?: boolean | undefined;
  readonly has_timed_wait?: boolean | undefined;
  readonly cpu_active?: boolean | undefined;
  readonly bytes_processed?: number | undefined;
  readonly elapsed_sec?: number | undefined;
}

export function parseCernoMonitorLine(line: string): CernoMonitorEvent | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    if (typeof rec.event !== "string") return null;
    return rec as unknown as CernoMonitorEvent;
  } catch {
    return null;
  }
}

/** True when cerno's stall event proves a local untimed zero-CPU deadlock safe to terminate early. */
export function isConfirmedLocalDeadlock(ev: CernoMonitorEvent): boolean {
  return (
    ev.event === "stall" &&
    ev.has_remote_socket === false &&
    ev.has_timed_wait === false &&
    ev.cpu_active === false
  );
}

export interface SupervisedSpawnInput {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly replaceEnv?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  readonly stdin?: string | undefined;
  readonly supervise: StepSuperviseOptions;
}

interface StepLifecycle {
  readonly isTimedOut: () => boolean;
  readonly isCancelled: () => boolean;
  readonly terminate: () => void;
  readonly clear: () => void;
}

/** Shared timeout, cancel polling, and output-driven progress timer (never logs on 0 new bytes). */
function attachStepLifecycle(
  child: NodeChildProcess.ChildProcess,
  input: SupervisedSpawnInput,
  readBytes: () => number,
): StepLifecycle {
  const { supervise } = input;
  const startedMs = Date.now();
  let lastLoggedBytes = 0;
  let timedOut = false;
  let cancelled = false;
  let killTimer: ReturnType<typeof setTimeout> | null = null;
  let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  let cancelTimer: ReturnType<typeof setInterval> | null = null;
  let progressTimer: ReturnType<typeof setInterval> | null = null;

  const terminate = () => {
    killProcessTree(child, "SIGTERM");
    if (killTimer === null) {
      killTimer = setTimeout(() => killProcessTree(child, "SIGKILL"), KILL_GRACE_MS);
      killTimer.unref();
    }
  };

  if (input.timeoutMs !== undefined && input.timeoutMs > 0) {
    timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, input.timeoutMs);
    timeoutTimer.unref();
  }
  if (supervise.isCancelled) {
    cancelTimer = setInterval(() => {
      if (!cancelled && supervise.isCancelled?.()) {
        cancelled = true;
        terminate();
      }
    }, CANCEL_POLL_MS);
    cancelTimer.unref();
  }
  const progressMs = supervise.progressIntervalMs ?? DEFAULT_PROGRESS_INTERVAL_MS;
  if (progressMs > 0) {
    progressTimer = setInterval(() => {
      const size = readBytes();
      if (size <= lastLoggedBytes) return;
      const delta = size - lastLoggedBytes;
      lastLoggedBytes = size;
      supervise.log(
        `${supervise.label} running (${Math.round((Date.now() - startedMs) / 1000)}s, +${formatByteDelta(delta)} output)`,
      );
    }, progressMs);
    progressTimer.unref();
  }

  return {
    isTimedOut: () => timedOut,
    isCancelled: () => cancelled,
    terminate,
    clear: () => {
      if (timeoutTimer !== null) clearTimeout(timeoutTimer);
      if (killTimer !== null) clearTimeout(killTimer);
      if (cancelTimer !== null) clearInterval(cancelTimer);
      if (progressTimer !== null) clearInterval(progressTimer);
      timeoutTimer = null;
      killTimer = null;
      cancelTimer = null;
      progressTimer = null;
    },
  };
}

function buildCernoSpawnArgs(input: SupervisedSpawnInput): {
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
} {
  const stallSec = Math.max(
    1,
    Math.round(input.supervise.stallTimeoutSec ?? DEFAULT_CERNO_STALL_TIMEOUT_SEC),
  );
  const hostXdg = process.env.XDG_RUNTIME_DIR?.trim();
  const baseEnv: NodeJS.ProcessEnv = input.replaceEnv
    ? { ...input.env }
    : { ...process.env, ...input.env };
  const needsXdgUnset = Boolean(input.replaceEnv && hostXdg && !baseEnv.XDG_RUNTIME_DIR);
  const spawnEnv: NodeJS.ProcessEnv = needsXdgUnset
    ? { ...baseEnv, XDG_RUNTIME_DIR: hostXdg }
    : baseEnv;
  const envBin = isExecutableFile("/usr/bin/env") ? "/usr/bin/env" : "env";
  const innerArgv = needsXdgUnset
    ? [envBin, "-u", "XDG_RUNTIME_DIR", input.command, ...input.args]
    : [input.command, ...input.args];
  return {
    args: [
      "watch",
      "--monitor",
      "--log",
      input.supervise.liveLogPath,
      "--stall-timeout",
      String(stallSec),
      "--",
      ...innerArgv,
    ],
    env: spawnEnv,
  };
}

function spawnStreamingFallback(input: SupervisedSpawnInput): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const { supervise } = input;
    prepareLiveLogFile(supervise.liveLogPath);
    const logStream = NodeFS.createWriteStream(supervise.liveLogPath, {
      flags: "a",
      mode: 0o600,
    });
    logStream.on("error", () => {});

    const child = NodeChildProcess.spawn(input.command, [...input.args], {
      cwd: input.cwd,
      env: input.replaceEnv ? { ...input.env } : { ...process.env, ...input.env },
      // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone CLI has no Effect runtime.
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });

    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let totalBytes = 0;
    const lifecycle = attachStepLifecycle(child, input, () => totalBytes);

    child.stdout.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (outBytes < MAX_OUTPUT_BYTES) out.push(chunk);
      outBytes += chunk.length;
      logStream.write(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (errBytes < MAX_OUTPUT_BYTES) err.push(chunk);
      errBytes += chunk.length;
      logStream.write(chunk);
    });
    child.on("error", (error) => {
      lifecycle.clear();
      logStream.end();
      reject(error);
    });
    child.on("close", (code, signal) => {
      lifecycle.clear();
      logStream.end();
      const stderrText = Buffer.concat(err).toString("utf8");
      const note = lifecycle.isTimedOut()
        ? `ship-queue: process timed out after ${input.timeoutMs}ms\n`
        : lifecycle.isCancelled()
          ? "ship-queue: step terminated on job cancellation\n"
          : "";
      const sep = note && stderrText && !stderrText.endsWith("\n") ? "\n" : "";
      resolve({
        exitCode: lifecycle.isTimedOut()
          ? TIMEOUT_EXIT_CODE
          : lifecycle.isCancelled()
            ? CANCEL_EXIT_CODE
            : (code ?? (signal ? 128 : 1)),
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: `${stderrText}${sep}${note}`,
      });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input.stdin ?? "");
  });
}

function spawnWithCerno(cernoBin: string, input: SupervisedSpawnInput): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const { supervise } = input;
    prepareLiveLogFile(supervise.liveLogPath);
    const { args, env } = buildCernoSpawnArgs(input);
    const child = NodeChildProcess.spawn(cernoBin, [...args], {
      cwd: input.cwd,
      env,
      // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone CLI has no Effect runtime.
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdoutCarry = "";
    const cernoStderr: Buffer[] = [];
    let cernoStderrBytes = 0;
    let stallWarnedAtBytes = -1;
    let confirmedFailLogged = false;
    let reportedExitCode: number | undefined;
    let deadlockNote = "";
    let settled = false;
    const lifecycle = attachStepLifecycle(child, input, () => fileSizeSafe(supervise.liveLogPath));

    const handleEventLine = (line: string) => {
      const ev = parseCernoMonitorLine(line);
      if (!ev) return;
      if (ev.event === "exited" && typeof ev.exit_code === "number") {
        reportedExitCode = ev.exit_code;
        return;
      }
      if (ev.event === "mid_stream_fail" && ev.level === "confirmed" && !confirmedFailLogged) {
        confirmedFailLogged = true;
        supervise.log(`cerno: ${supervise.label} reported failure in live output`);
        return;
      }
      if (ev.event !== "stall") return;
      const idleSec = Math.round(ev.idle_sec ?? 0);
      const wchan = ev.wchan?.trim() || "sleep";
      if (isConfirmedLocalDeadlock(ev) && !deadlockNote) {
        deadlockNote = `ship-queue: cerno detected silent local deadlock after ${idleSec}s (wchan=${wchan}); terminated step\n`;
        supervise.log(deadlockNote.trim());
        lifecycle.terminate();
        return;
      }
      const seenBytes = ev.bytes_processed ?? fileSizeSafe(supervise.liveLogPath);
      if (stallWarnedAtBytes !== seenBytes) {
        stallWarnedAtBytes = seenBytes;
        const kind = ev.has_remote_socket
          ? "remote"
          : ev.has_timed_wait
            ? "timed-wait"
            : ev.cpu_active
              ? "cpu-active"
              : "idle";
        supervise.log(
          `cerno stall warning: ${supervise.label} silent for ${idleSec}s (wchan=${wchan}, ${kind})`,
        );
      }
    };

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutCarry += chunk.toString("utf8");
      const lines = stdoutCarry.split("\n");
      stdoutCarry = lines.pop() ?? "";
      for (const line of lines) handleEventLine(line);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (cernoStderrBytes < 65_536) cernoStderr.push(chunk);
      cernoStderrBytes += chunk.length;
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      lifecycle.clear();
      reject(error);
    });
    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      lifecycle.clear();
      if (stdoutCarry.trim()) handleEventLine(stdoutCarry);
      const rawLog = readBoundedLogFile(supervise.liveLogPath);
      const extraErr = Buffer.concat(cernoStderr).toString("utf8");
      const exitCode = deadlockNote
        ? TIMEOUT_EXIT_CODE
        : lifecycle.isTimedOut()
          ? TIMEOUT_EXIT_CODE
          : lifecycle.isCancelled()
            ? CANCEL_EXIT_CODE
            : (reportedExitCode ?? code ?? (signal ? 128 : 1));
      const notes = [
        extraErr.trimEnd(),
        deadlockNote.trimEnd(),
        lifecycle.isTimedOut() ? `ship-queue: process timed out after ${input.timeoutMs}ms` : "",
        lifecycle.isCancelled() ? "ship-queue: step terminated on job cancellation" : "",
      ].filter(Boolean);
      const stderr =
        notes.length > 0
          ? `${notes.join("\n")}\n`
          : exitCode === 255 || exitCode === 99
            ? rawLog.trimEnd().split("\n").slice(-5).join("\n")
            : "";
      resolve({ exitCode, stdout: rawLog, stderr });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input.stdin ?? "");
  });
}

/**
 * Runs a CI or post-merge step under `cerno watch --monitor --log <liveLogPath>` when available,
 * falling back cleanly to direct streaming execution when `cerno` is absent or fails to spawn.
 * Replaces blind wall-clock heartbeats with output-driven progress and real deadlock/stall detection.
 */
export async function runSupervisedSpawn(input: SupervisedSpawnInput): Promise<ProcessResult> {
  const cernoBin =
    input.supervise.cernoBin !== undefined ? input.supervise.cernoBin : resolveCernoBinary();
  if (!cernoBin) return spawnStreamingFallback(input);
  try {
    return await spawnWithCerno(cernoBin, input);
  } catch (err) {
    input.supervise.log(
      `cerno unavailable for ${input.supervise.label} (${err instanceof Error ? err.message : String(err)}); falling back to direct streaming`,
    );
    return spawnStreamingFallback(input);
  }
}
