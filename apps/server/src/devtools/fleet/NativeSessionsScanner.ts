// oxlint-disable effecttsgo/node-builtin-import -- Native local hot/runaway process scanner with strict self-protection and PID-reuse guards.
import * as NodeFSP from "node:fs/promises";

import { runServerProcess } from "../../process/serverChildProcess.ts";
import * as NodePath from "node:path";

import {
  defaultSystemdUserServiceDeps,
  resolveVerifiedUserService,
  stopUserService,
  type SystemdUserServiceDeps,
} from "./FleetSystemdUnits.ts";
import type { FleetSessionItem } from "./FleetTypes.ts";
import { collectProtectedSelfPids, readLinuxProcStartTicks } from "./LocalProcessInspect.ts";

const PS_TIMEOUT_MS = 2_000;
const HIGH_CPU_PCT = 15;
const RUNAWAY_CPU_PCT = 80;
const HIGH_MEM_BYTES = 256 * 1024 * 1024;
const MAX_RETURNED_SESSIONS = 40;

const PROTECTED_COMM_RE =
  /^(?:systemd|init|sshd|tailscaled|dbus-daemon|pipewire|wireplumber|pulseaudio|gnome-shell|kwin|mutter|xwayland|sway|hyprland|t3code|t3-resource-monitor|electron|antigravity|dockerd|containerd|fusermount3?|t3 code(?: \([^)]+\))?(?: helper.*)?|marscode(?: \([^)]+\))?(?: helper.*)?)$/i;

const PROTECTED_CMD_RE =
  /(?:T3-Code\.AppImage|T3 Code(?:\s+\([^)]+\))?\.app|T3 Code(?:\s+\([^)]+\))? Helper|MarsCode(?:\s+\([^)]+\))?\.app|MarsCode(?:\s+\([^)]+\))? Helper|MarsCode(?:-[^/\s]+)?\.AppImage|apps\/server\/dist\/bin\.mjs|t3-resource-monitor|antigravity\s+acp|acp-mcp-bridge)/i;

export function isProtectedSessionProcess(comm: string, args: string): boolean {
  return PROTECTED_CMD_RE.test(args) || PROTECTED_COMM_RE.test(comm);
}

export interface ParsedPsProcess {
  readonly pid: number;
  readonly ppid: number;
  readonly cpuPct: number;
  readonly memBytes: number;
  readonly ageSeconds: number;
  readonly state: string;
  readonly comm: string;
  readonly args: string;
  /** Unclipped command line (up to 4 KiB) for matching wrapped agent shells such as Claude snapshots. */
  readonly fullArgs?: string | undefined;
}

export function parseEtimeSeconds(etime: string): number {
  const trimmed = etime.trim();
  const daySplit = trimmed.split("-");
  let days = 0;
  let timePart = trimmed;
  if (daySplit.length === 2) {
    days = Number(daySplit[0]) || 0;
    timePart = daySplit[1] ?? "";
  }
  const parts = timePart.split(":").map((p) => Number(p) || 0);
  if (parts.length === 3) {
    return days * 86_400 + parts[0]! * 3_600 + parts[1]! * 60 + parts[2]!;
  }
  if (parts.length === 2) {
    return days * 86_400 + parts[0]! * 60 + parts[1]!;
  }
  return days * 86_400 + (parts[0] ?? 0);
}

function extractBasenameFromArgs(args: string): string {
  const trimmed = args.trim();
  if (!trimmed) return "";
  const firstToken = trimmed.split(/\s+/)[0] ?? "";
  return NodePath.basename(firstToken);
}

/**
 * Parses `ps -o pid=,ppid=,pcpu=,rss=,etime=,stat=,args=`.
 * Avoids `comm=` before `args=` so macOS app paths containing spaces
 * (e.g. `/Applications/T3 Code.app/...`) never corrupt field boundaries.
 */
export function parsePsOutput(output: string): ReadonlyArray<ParsedPsProcess> {
  const out: ParsedPsProcess[] = [];
  for (const rawLine of output.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = /^(\d+)\s+(\d+)\s+([0-9.]+)\s+(\d+)\s+([0-9:-]+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    const cpuPct = Number(m[3]);
    const rssKb = Number(m[4]);
    const fullArgs = (m[7] ?? "").slice(0, 4096);
    const args = fullArgs.slice(0, 300);
    if (!Number.isInteger(pid) || pid <= 1) continue;
    out.push({
      pid,
      ppid: Number.isInteger(ppid) ? ppid : 0,
      cpuPct: Number.isFinite(cpuPct) ? Math.round(cpuPct * 10) / 10 : 0,
      memBytes: Number.isFinite(rssKb) && rssKb > 0 ? rssKb * 1024 : 0,
      ageSeconds: parseEtimeSeconds(m[5] ?? ""),
      state: m[6] ?? "",
      comm: extractBasenameFromArgs(args),
      args,
      ...(fullArgs.length > args.length ? { fullArgs } : {}),
    });
  }
  return out;
}

/** `ps` for this user's processes in the format parsePsOutput reads; empty on failure. */
export async function runUserPs(): Promise<string> {
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "";
  const args = uid
    ? ["-u", uid, "-o", "pid=,ppid=,pcpu=,rss=,etime=,stat=,args=", "-ww"]
    : ["-eo", "pid=,ppid=,pcpu=,rss=,etime=,stat=,args=", "-ww"];
  const res = await runServerProcess("ps", args, {
    timeoutMs: PS_TIMEOUT_MS,
    maxStdoutBytes: 4 * 1024 * 1024,
    maxStderrBytes: 4 * 1024 * 1024,
    failOnStdoutOverflow: true,
    env: { ...process.env, LC_ALL: "C" },
  });
  return !res.timedOut && !res.outputExceeded && res.error === undefined && res.exitCode === 0
    ? res.stdout
    : "";
}

/** Parses `ps -u <uid> -o pid=,comm= -ww` on macOS so `.app` paths with spaces keep full basenames. */
export function parseDarwinCommOutput(output: string): ReadonlyMap<number, string> {
  const map = new Map<number, string>();
  for (const rawLine of output.split("\n")) {
    const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(rawLine);
    if (!m) continue;
    const pid = Number(m[1]);
    if (!Number.isInteger(pid) || pid <= 1) continue;
    const name = NodePath.posix.basename(m[2]!.trim());
    if (name) map.set(pid, name);
  }
  return map;
}

async function runDarwinCommPs(): Promise<string> {
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "";
  const args = uid ? ["-u", uid, "-o", "pid=,comm=", "-ww"] : ["-eo", "pid=,comm=", "-ww"];
  const res = await runServerProcess("ps", args, {
    timeoutMs: PS_TIMEOUT_MS,
    maxStdoutBytes: 2 * 1024 * 1024,
    maxStderrBytes: 2 * 1024 * 1024,
    failOnStdoutOverflow: true,
    env: { ...process.env, LC_ALL: "C" },
  });
  return !res.timedOut && !res.outputExceeded && res.error === undefined && res.exitCode === 0
    ? res.stdout
    : "";
}

export class NativeSessionsScanner {
  private readonly platform: NodeJS.Platform;
  private latestById = new Map<
    string,
    { readonly pid: number; readonly startTicks: string | null; readonly item: FleetSessionItem }
  >();
  private latestList: ReadonlyArray<FleetSessionItem> = [];
  private latestProcessTable: ReadonlyArray<ParsedPsProcess> = [];
  private readonly systemd: SystemdUserServiceDeps;

  constructor(
    platform: NodeJS.Platform = "linux",
    systemd: SystemdUserServiceDeps = defaultSystemdUserServiceDeps,
  ) {
    this.platform = platform;
    this.systemd = systemd;
  }

  private forget(sessionId: string): void {
    this.latestById.delete(sessionId);
    this.latestList = this.latestList.filter((s) => s.id !== sessionId);
  }

  getLatest(): ReadonlyArray<FleetSessionItem> {
    return this.latestList;
  }

  /** Every process of this user from the last successful scan; a new array per scan. */
  getLatestProcessTable(): ReadonlyArray<ParsedPsProcess> {
    return this.latestProcessTable;
  }

  async scan(): Promise<ReadonlyArray<FleetSessionItem>> {
    const [psOut, darwinCommOut, ancestorProtected] = await Promise.all([
      runUserPs(),
      this.platform === "darwin" ? runDarwinCommPs() : Promise.resolve(""),
      collectProtectedSelfPids(this.platform),
    ]);
    if (!psOut) return this.latestList;

    const darwinCommByPid =
      this.platform === "darwin" && darwinCommOut ? parseDarwinCommOutput(darwinCommOut) : null;
    const rawProcs = parsePsOutput(psOut);
    const procs = darwinCommByPid
      ? rawProcs.map((p) => {
          const fullComm = darwinCommByPid.get(p.pid);
          return fullComm ? { ...p, comm: fullComm } : p;
        })
      : rawProcs;
    this.latestProcessTable = procs;
    // Protect T3 ancestors and named runtime/ACP helpers, while still surfacing runaway
    // child build/test processes (e.g. vitest, tsc, cargo) so users can inspect or stop them.
    const protectedPids = new Set<number>(ancestorProtected);
    for (const p of procs) {
      if (isProtectedSessionProcess(p.comm, p.args)) {
        protectedPids.add(p.pid);
      }
    }

    const candidates = procs
      .filter((p) => {
        if (protectedPids.has(p.pid)) return false;
        if (p.comm === "ps") return false;
        return p.cpuPct >= HIGH_CPU_PCT || p.memBytes >= HIGH_MEM_BYTES;
      })
      .toSorted((a, b) => b.cpuPct - a.cpuPct || b.memBytes - a.memBytes)
      .slice(0, MAX_RETURNED_SESSIONS);

    const nextMap = new Map<
      string,
      { readonly pid: number; readonly startTicks: string | null; readonly item: FleetSessionItem }
    >();
    const items: FleetSessionItem[] = [];
    const canCloseOnPlatform = this.platform === "linux";

    const inspected = await Promise.all(
      candidates.map(async (p) => {
        const [startTicks, linuxComm, cwd] = await Promise.all([
          readLinuxProcStartTicks(p.pid, this.platform),
          this.platform === "linux"
            ? NodeFSP.readFile(`/proc/${p.pid}/comm`, "utf8")
                .then((s) => s.trim())
                .catch(() => "")
            : Promise.resolve(""),
          this.platform === "linux"
            ? NodeFSP.readlink(`/proc/${p.pid}/cwd`).catch(() => undefined)
            : Promise.resolve(undefined),
        ]);
        return { p, startTicks, linuxComm, cwd };
      }),
    );

    for (const { p, startTicks, linuxComm, cwd } of inspected) {
      const displayName = linuxComm || p.comm || `pid-${p.pid}`;
      if (PROTECTED_COMM_RE.test(displayName)) continue;

      const id = startTicks ? `proc:${p.pid}:${startTicks}` : `proc:${p.pid}`;
      const project = cwd ? NodePath.basename(cwd) : undefined;
      const runaway = p.cpuPct >= RUNAWAY_CPU_PCT && p.ageSeconds >= 60;
      const orphaned = p.ppid === 1 && p.cpuPct >= HIGH_CPU_PCT;
      const closeAllowed = canCloseOnPlatform && startTicks !== null;
      const item: FleetSessionItem = {
        id,
        kind: "process",
        name: displayName,
        ...(project && project !== "/" ? { project } : {}),
        age_s: p.ageSeconds,
        mem_bytes: p.memBytes,
        cpu_pct: p.cpuPct,
        high: p.cpuPct >= HIGH_CPU_PCT || p.memBytes >= HIGH_MEM_BYTES,
        ...(runaway ? { runaway: true } : {}),
        ...(orphaned ? { orphaned: true } : {}),
        close_allowed: closeAllowed,
        ...(!closeAllowed
          ? { close_blocked_reason: "Closing processes is supported on Linux only" }
          : {}),
        command: p.args,
        pid: p.pid,
        ...(cwd ? { cwd } : {}),
      };
      nextMap.set(id, { pid: p.pid, startTicks, item });
      items.push(item);
    }

    this.latestById = nextMap;
    this.latestList = items;
    return items;
  }

  async closeSession(
    sessionId: string,
  ): Promise<{ readonly ok: boolean; readonly message: string }> {
    if (this.platform !== "linux") {
      return { ok: false, message: "Closing processes is supported on Linux only" };
    }
    const entry = this.latestById.get(sessionId);
    if (!entry || entry.startTicks === null) {
      return { ok: false, message: `Session ${sessionId} not found in active scan` };
    }
    const protectedPids = await collectProtectedSelfPids(this.platform);
    if (protectedPids.has(entry.pid)) {
      return { ok: false, message: "Refusing to close protected T3 process" };
    }
    const currentTicks = await readLinuxProcStartTicks(entry.pid, this.platform);
    if (currentTicks !== entry.startTicks) {
      return {
        ok: false,
        message: `Process PID ${entry.pid} exited or was reused before close`,
      };
    }
    // A user service's main process restarts after SIGTERM; stop the verified unit instead.
    const unit = await resolveVerifiedUserService(entry.pid, this.systemd);
    if (unit !== null) {
      const stopped = await stopUserService(unit, this.systemd);
      if (stopped.ok) this.forget(sessionId);
      return stopped.ok
        ? { ok: true, message: `${stopped.message} (${entry.item.name}, PID ${entry.pid})` }
        : stopped;
    }
    try {
      process.kill(entry.pid, "SIGTERM");
      this.forget(sessionId);
      return { ok: true, message: `Sent SIGTERM to ${entry.item.name} (PID ${entry.pid})` };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : `Failed to stop PID ${entry.pid}`,
      };
    }
  }
}
