// oxlint-disable effecttsgo/node-builtin-import -- Shared subprocess, Docker binary fallback, and local process inspection helpers for Fleet and Reaper.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { runServerProcess } from "../../process/serverChildProcess.ts";

export interface ExecFileSafeResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode?: number | undefined;
  readonly errnoCode?: string | undefined;
}

function dockerBinaryCandidates(homeDir?: string): ReadonlyArray<string> {
  const candidates = ["docker", "/usr/local/bin/docker", "/opt/homebrew/bin/docker"];
  const home = homeDir?.trim();
  if (home) {
    candidates.push(
      NodePath.join(home, ".orbstack/bin/docker"),
      NodePath.join(home, ".local/bin/docker"),
    );
  }
  return [...new Set(candidates)];
}

export async function execFileSafe(
  bin: string,
  args: ReadonlyArray<string>,
  timeoutMs: number,
  maxBuffer = 2 * 1024 * 1024,
): Promise<ExecFileSafeResult> {
  const res = await runServerProcess(bin, args, {
    timeoutMs,
    maxStdoutBytes: maxBuffer,
    maxStderrBytes: maxBuffer,
    failOnStdoutOverflow: true,
  });
  const ok =
    !res.timedOut &&
    !res.aborted &&
    !res.outputExceeded &&
    res.error === undefined &&
    res.exitCode === 0;
  const exitCode = ok
    ? 0
    : typeof res.exitCode === "number" && res.exitCode !== 0
      ? res.exitCode
      : 1;
  const fallbackErr = res.timedOut
    ? `Command timed out after ${timeoutMs}ms`
    : res.outputExceeded
      ? "maxBuffer exceeded"
      : (res.error ?? "");
  return {
    ok,
    stdout: res.stdout,
    stderr: res.stderr || fallbackErr,
    exitCode,
    ...(res.errnoCode ? { errnoCode: res.errnoCode } : {}),
  };
}

export interface DockerRunnerOptions {
  readonly homeDir?: string | undefined;
  readonly execFile?: typeof execFileSafe | undefined;
}

/**
 * Runs `docker` trying `PATH` first, then standard macOS/user install locations on `ENOENT`.
 * Caches the first candidate that exists and self-heals if that path later disappears.
 */
export function createDockerCommandRunner(options: DockerRunnerOptions = {}) {
  const run = options.execFile ?? execFileSafe;
  const candidates = dockerBinaryCandidates(options.homeDir);
  let resolvedBin: string | null = null;

  return async (
    args: ReadonlyArray<string>,
    timeoutMs: number,
    maxBuffer = 2 * 1024 * 1024,
  ): Promise<ExecFileSafeResult> => {
    const ordered = resolvedBin
      ? [resolvedBin, ...candidates.filter((c) => c !== resolvedBin)]
      : candidates;
    let last: ExecFileSafeResult = {
      ok: false,
      stdout: "",
      stderr: "docker not found",
      exitCode: 1,
      errnoCode: "ENOENT",
    };
    for (const candidate of ordered) {
      const res = await run(candidate, args, timeoutMs, maxBuffer);
      last = res;
      if (res.errnoCode === "ENOENT") {
        if (resolvedBin === candidate) resolvedBin = null;
        continue;
      }
      resolvedBin = candidate;
      return res;
    }
    return last;
  };
}

export async function readLinuxProcStartTicks(
  pid: number,
  platform: NodeJS.Platform,
): Promise<string | null> {
  if (platform !== "linux") return null;
  try {
    const stat = await NodeFSP.readFile(`/proc/${pid}/stat`, "utf8");
    const closeParen = stat.lastIndexOf(")");
    if (closeParen === -1) return null;
    const fields = stat
      .slice(closeParen + 2)
      .trim()
      .split(/\s+/);
    // field index 19 after comm is field 22 (starttime in clock ticks since boot)
    return fields[19] ?? null;
  } catch {
    return null;
  }
}

export async function collectProtectedSelfPids(
  platform: NodeJS.Platform = "linux",
): Promise<ReadonlySet<number>> {
  const protectedPids = new Set<number>([process.pid]);
  if (process.ppid > 1) protectedPids.add(process.ppid);

  // Walk full ancestor chain so neither T3 server nor Electron/AppImage can ever be targeted.
  let cur = process.ppid;
  for (let depth = 0; depth < 32 && cur > 1; depth += 1) {
    protectedPids.add(cur);
    let ppid = 0;
    if (platform === "linux") {
      try {
        const stat = await NodeFSP.readFile(`/proc/${cur}/stat`, "utf8");
        const closeParen = stat.lastIndexOf(")");
        if (closeParen === -1) break;
        const fields = stat
          .slice(closeParen + 2)
          .trim()
          .split(/\s+/);
        ppid = Number(fields[1]);
      } catch {
        break;
      }
    } else if (platform === "darwin") {
      const res = await execFileSafe("ps", ["-o", "ppid=", "-p", String(cur)], 1_000);
      if (!res.ok) break;
      ppid = Number(res.stdout.trim());
    } else {
      break;
    }
    if (!Number.isInteger(ppid) || ppid <= 1 || protectedPids.has(ppid)) break;
    cur = ppid;
  }
  return protectedPids;
}

export async function readLinuxProcessMeta(pid: number): Promise<{
  readonly uid: number | null;
  readonly cmdline: string;
  readonly cwd: string | undefined;
  readonly memBytes: number;
} | null> {
  try {
    const [statusRaw, cmdRaw, statmRaw, cwd] = await Promise.all([
      NodeFSP.readFile(`/proc/${pid}/status`, "utf8").catch(() => ""),
      NodeFSP.readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => ""),
      NodeFSP.readFile(`/proc/${pid}/statm`, "utf8").catch(() => ""),
      NodeFSP.readlink(`/proc/${pid}/cwd`).catch(() => undefined),
    ]);
    const uidMatch = /^Uid:\s+(\d+)/m.exec(statusRaw);
    const uid = uidMatch ? Number(uidMatch[1]) : null;
    const cmdline = cmdRaw.replace(/\0+/g, " ").trim();
    const rssPages = Number(statmRaw.trim().split(/\s+/)[1] ?? "0");
    const memBytes = Number.isFinite(rssPages) && rssPages > 0 ? rssPages * 4096 : 0;
    return { uid, cmdline, cwd, memBytes };
  } catch {
    return null;
  }
}
