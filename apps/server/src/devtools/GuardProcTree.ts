// oxlint-disable effecttsgo/node-builtin-import -- Linux /proc PID ancestry and start-tick liveness checks for anchored deploy grants.
import * as NodeFS from "node:fs";

const MAX_ANCESTOR_HOPS = 64;

export type PidDescendantChecker = (
  peerPid: number,
  ancestorPid: number,
  ancestorStartTicks?: string,
) => boolean;

export type PidLivenessChecker = (pid: number, startTicks?: string) => boolean;

export function readLinuxProcStat(
  pid: number,
): { readonly ppid: number; readonly startTicks: string } | null {
  try {
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (uid !== undefined && NodeFS.statSync(`/proc/${pid}`).uid !== uid) return null;
    const raw = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeIdx = raw.lastIndexOf(")");
    if (closeIdx === -1) return null;
    const fields = raw
      .slice(closeIdx + 1)
      .trim()
      .split(/\s+/);
    const ppid = Number.parseInt(fields[1] ?? "", 10);
    const startTicks = fields[19] ?? "";
    if (!Number.isInteger(ppid) || ppid < 0 || !startTicks) return null;
    return { ppid, startTicks };
  } catch {
    return null;
  }
}

export function defaultIsLinuxPidAlive(pid: number, startTicks?: string): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  if (!startTicks) return false;
  if (!NodeFS.existsSync("/proc/self/stat")) return false;
  const stat = readLinuxProcStat(pid);
  return stat !== null && stat.startTicks === startTicks;
}

export function defaultIsLinuxPidDescendant(
  peerPid: number,
  ancestorPid: number,
  ancestorStartTicks?: string,
): boolean {
  if (!Number.isInteger(peerPid) || peerPid <= 1) return false;
  if (!Number.isInteger(ancestorPid) || ancestorPid <= 1 || ancestorPid === process.pid) {
    return false;
  }
  if (!ancestorStartTicks) return false;
  if (!NodeFS.existsSync("/proc/self/stat")) return false;
  const seen = new Set<number>();
  let cur = peerPid;
  for (let hop = 0; hop < MAX_ANCESTOR_HOPS && cur > 1 && !seen.has(cur); hop += 1) {
    seen.add(cur);
    const stat = readLinuxProcStat(cur);
    if (!stat) return false;
    if (cur === ancestorPid) {
      return stat.startTicks === ancestorStartTicks;
    }
    cur = stat.ppid;
  }
  return false;
}
