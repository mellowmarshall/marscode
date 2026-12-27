// oxlint-disable effecttsgo/node-builtin-import -- A process named by pid and kernel start time, so a reused pid never passes for a live worker or watcher.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

const DARWIN_START_TICKS_PY = `
import ctypes, struct, sys
pid = int(sys.argv[1])
libproc = ctypes.CDLL("/usr/lib/libproc.dylib")
buf = ctypes.create_string_buffer(256)
if libproc.proc_pidinfo(pid, 3, 0, buf, 256) < 136:
    sys.exit(1)
sec, usec = struct.unpack_from("<QQ", buf.raw, 120)
print(sec * 1_000_000 + usec)
`.trim();

export interface ProcessIdentity {
  readonly pid: number;
  /** Kernel process start timestamp (`/proc/<pid>/stat` ticks on Linux, `pbi_start_tv*` µs on macOS). */
  readonly startTicks: string | null;
}

function darwinProcessStartTicks(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const pythonBin = NodeFS.existsSync("/usr/bin/python3") ? "/usr/bin/python3" : "python3";
  const res = NodeChildProcess.spawnSync(
    pythonBin,
    ["-I", "-c", DARWIN_START_TICKS_PY, String(pid)],
    {
      encoding: "utf8",
      timeout: 1_500,
    },
  );
  const ticks = res.status === 0 ? res.stdout.trim() : "";
  return ticks && /^\d+$/.test(ticks) ? ticks : null;
}

export function processStartTicks(pid: number): string | null {
  try {
    const stat = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
    // The command name can hold spaces and parentheses; fields resume after its last ")".
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const ticks = fields[19];
    return ticks && /^\d+$/.test(ticks) ? ticks : null;
  } catch {
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone CLI has no Effect runtime.
    return process.platform === "darwin" ? darwinProcessStartTicks(pid) : null;
  }
}

export function currentProcessIdentity(): ProcessIdentity {
  return { pid: process.pid, startTicks: processStartTicks(process.pid) };
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function isProcessAlive(identity: ProcessIdentity): boolean {
  if (!Number.isInteger(identity.pid) || identity.pid <= 0 || !pidAlive(identity.pid)) return false;
  if (identity.startTicks === null) return true;
  const now = processStartTicks(identity.pid);
  return now === null || now === identity.startTicks;
}

export function sameProcess(a: ProcessIdentity, b: ProcessIdentity): boolean {
  return (
    a.pid === b.pid &&
    (a.startTicks === null || b.startTicks === null || a.startTicks === b.startTicks)
  );
}

export function parseProcessIdentity(text: string): ProcessIdentity | null {
  try {
    const raw = JSON.parse(text) as { pid?: unknown; startTicks?: unknown };
    if (typeof raw.pid !== "number" || !Number.isInteger(raw.pid) || raw.pid <= 0) return null;
    return { pid: raw.pid, startTicks: typeof raw.startTicks === "string" ? raw.startTicks : null };
  } catch {
    return null;
  }
}
