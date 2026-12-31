// oxlint-disable effecttsgo/node-builtin-import -- Tracks live shared multi-thread provider (pid, starttime) pairs from /proc (Linux) or libproc (macOS) for GuardGrantBroker peer verification.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export interface TrustedSharedProvider {
  readonly pid: number;
  readonly startTime: string;
}

export interface TrustedProviderRegistryShape {
  readonly registerSharedProvider: (pid: number) => () => void;
  readonly snapshotSharedProviders: () => ReadonlyArray<TrustedSharedProvider>;
}

const PROC_STARTTIME_RE = /^\d+$/;
const DARWIN_START_TIME_PY = `
import ctypes, struct, sys
pid = int(sys.argv[1])
libproc = ctypes.CDLL("/usr/lib/libproc.dylib")
buf = ctypes.create_string_buffer(256)
if libproc.proc_pidinfo(pid, 3, 0, buf, 256) < 136:
    sys.exit(1)
sec, usec = struct.unpack_from("<QQ", buf.raw, 120)
print(sec * 1_000_000 + usec)
`.trim();

function readDarwinProcStartTime(pid: number): string | undefined {
  const pythonBin = NodeFS.existsSync("/usr/bin/python3") ? "/usr/bin/python3" : "python3";
  const res = NodeChildProcess.spawnSync(
    pythonBin,
    ["-I", "-c", DARWIN_START_TIME_PY, String(pid)],
    {
      encoding: "utf8",
      timeout: 1_500,
    },
  );
  const startTime = res.status === 0 ? res.stdout.trim() : "";
  return startTime && PROC_STARTTIME_RE.test(startTime) ? startTime : undefined;
}

export function readProcStartTime(
  pid: number,
  procRoot = "/proc",
  platform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
): string | undefined {
  if (!Number.isInteger(pid) || pid <= 1) return undefined;
  try {
    const raw = NodeFS.readFileSync(`${procRoot}/${pid}/stat`, "utf8");
    const rparen = raw.lastIndexOf(")");
    if (rparen === -1) return undefined;
    // After comm: state=0, ppid=1, ..., starttime=19 (field 22 overall).
    const fields = raw
      .slice(rparen + 2)
      .trim()
      .split(/\s+/);
    const startTime = fields[19];
    return startTime !== undefined && PROC_STARTTIME_RE.test(startTime) ? startTime : undefined;
  } catch {
    return procRoot === "/proc" && platform === "darwin" ? readDarwinProcStartTime(pid) : undefined;
  }
}

export function makeTrustedProviderRegistry(
  readStartTime: (pid: number) => string | undefined = readProcStartTime,
): TrustedProviderRegistryShape {
  const entries = new Map<number, string>();
  return {
    registerSharedProvider: (pid: number) => {
      const startTime = readStartTime(pid);
      if (startTime === undefined) return () => {};
      entries.set(pid, startTime);
      return () => {
        if (entries.get(pid) === startTime) {
          entries.delete(pid);
        }
      };
    },
    snapshotSharedProviders: () =>
      Array.from(entries.entries(), ([pid, startTime]) => ({ pid, startTime })),
  };
}

export const TrustedProviderRegistry = Context.Reference<TrustedProviderRegistryShape>(
  "t3/devtools/TrustedProviderRegistry",
  {
    defaultValue: () => ({
      registerSharedProvider: () => () => {},
      snapshotSharedProviders: () => [],
    }),
  },
);

export const layer = Layer.effect(
  TrustedProviderRegistry,
  Effect.sync(() => makeTrustedProviderRegistry()),
);
