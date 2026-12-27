// oxlint-disable effecttsgo/node-builtin-import -- macOS kernel process/socket reader (libproc + sysctl KERN_PROCARGS2) exposing the ProcFsReader contract without /proc.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { canonicalHomeDir, isTempPath, safeRealpath } from "./hostConfig.ts";
import type { ProcFsReader, ProcStatMeta } from "./procFs.ts";

export interface DarwinProcessInfo {
  readonly pid: number;
  readonly ppid: number;
  readonly uid: number;
  readonly comm: string;
  readonly ttyNr: number;
  readonly starttime: string;
  readonly exe: string;
  readonly cwd?: string | undefined;
  readonly argv: ReadonlyArray<string>;
  readonly environ: ReadonlyArray<string> | null;
  readonly listenSockets: ReadonlyArray<{
    readonly fd: number;
    readonly ino: string;
    readonly path: string;
  }>;
}

export type DarwinKernelProbe = (
  pids: ReadonlyArray<number>,
  walkAncestorsOf?: number,
) => ReadonlyMap<number, DarwinProcessInfo>;

const DARWIN_KERNEL_PROBE_PY = `
import ctypes, json, os, socket, struct, sys

libproc = ctypes.CDLL("/usr/lib/libproc.dylib")
libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib")

PROC_PIDLISTFDS = 1
PROC_PIDTBSDINFO = 3
PROC_PIDFDSOCKETINFO = 3
PROC_PIDVNODEPATHINFO = 9
PROX_FDTYPE_SOCKET = 2
SO_ACCEPTCONN = 0x0002
SOCKINFO_UN = 3
NODEV = 0xFFFFFFFF
APPLE_AUXV_KEYS = {
    "executable_path",
    "ptr_munge",
    "main_stack",
    "executable_file",
    "dyld_file",
    "executable_cdhash",
    "executable_boothash",
    "th_port",
    "security_config",
    "malloc_entropy",
    "stack_guard",
    "pfz",
    "dyld_flags",
    "arm64e_abi",
}

def read_bsd(pid):
    buf = ctypes.create_string_buffer(256)
    rn = libproc.proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, buf, 256)
    if rn < 136:
        return None
    _fl, _st, _xst, rpid, ppid, uid, _gid = struct.unpack_from("<IIIIIII", buf.raw, 0)
    comm = buf.raw[48:64].split(b"\\x00", 1)[0].decode("utf-8", "replace")
    tdev = struct.unpack_from("<I", buf.raw, 108)[0]
    start_sec, start_usec = struct.unpack_from("<QQ", buf.raw, 120)
    return {
        "pid": rpid,
        "ppid": ppid,
        "uid": uid,
        "comm": comm,
        "ttyNr": 0 if tdev == NODEV else tdev,
        "starttime": str(start_sec * 1_000_000 + start_usec),
    }

def read_pidpath(pid):
    buf = ctypes.create_string_buffer(4096)
    n = libproc.proc_pidpath(pid, buf, 4096)
    return buf.value.decode("utf-8", "replace") if n > 0 else ""

def read_cwd(pid):
    buf = ctypes.create_string_buffer(2352)
    n = libproc.proc_pidinfo(pid, PROC_PIDVNODEPATHINFO, 0, buf, 2352)
    if n < 153:
        return ""
    return buf.raw[152:min(n, 1176)].split(b"\\x00", 1)[0].decode("utf-8", "replace")

def read_procargs2(pid):
    mib = (ctypes.c_int * 3)(1, 49, pid)
    size = ctypes.c_size_t(0)
    if libc.sysctl(mib, 3, None, ctypes.byref(size), None, 0) != 0 or size.value <= 4:
        return [], None
    buf = ctypes.create_string_buffer(size.value)
    if libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0) != 0:
        return [], None
    raw = buf.raw[:size.value]
    argc = struct.unpack_from("i", raw, 0)[0]
    if argc < 0 or argc > 4096:
        return [], None
    i = 4
    nul = raw.find(b"\\x00", i)
    if nul < 0:
        return [], None
    i = nul
    while i < len(raw) and raw[i] == 0:
        i += 1
    argv = []
    for _ in range(argc):
        nxt = raw.find(b"\\x00", i)
        if nxt < 0:
            break
        argv.append(raw[i:nxt].decode("utf-8", "replace"))
        i = nxt + 1
    env = []
    while i < len(raw):
        while i < len(raw) and raw[i] == 0:
            i += 1
        if i >= len(raw):
            break
        nxt = raw.find(b"\\x00", i)
        if nxt < 0:
            nxt = len(raw)
        item = raw[i:nxt].decode("utf-8", "replace")
        i = nxt + 1
        eq = item.find("=")
        if eq <= 0:
            continue
        if item[:eq] in APPLE_AUXV_KEYS:
            break
        env.append(item)
    return argv, (env if env else None)

def read_listen_unix_sockets(pid):
    nbytes = libproc.proc_pidinfo(pid, PROC_PIDLISTFDS, 0, None, 0)
    if nbytes <= 0:
        return []
    buf = ctypes.create_string_buffer(nbytes + 512)
    nbytes = libproc.proc_pidinfo(pid, PROC_PIDLISTFDS, 0, buf, len(buf))
    if nbytes <= 0:
        return []
    out = []
    count = nbytes // 8
    for idx in range(count):
        fd, fdtype = struct.unpack_from("<iI", buf.raw, idx * 8)
        if fdtype != PROX_FDTYPE_SOCKET:
            continue
        sb = ctypes.create_string_buffer(1024)
        sn = libproc.proc_pidfdinfo(pid, fd, PROC_PIDFDSOCKETINFO, sb, 1024)
        if sn < 284:
            continue
        soi_so = struct.unpack_from("<Q", sb.raw, 160)[0]
        soi_family = struct.unpack_from("<i", sb.raw, 184)[0]
        soi_options = struct.unpack_from("<H", sb.raw, 188)[0]
        soi_kind = struct.unpack_from("<i", sb.raw, 256)[0]
        if soi_family != socket.AF_UNIX or soi_kind != SOCKINFO_UN or not (soi_options & SO_ACCEPTCONN):
            continue
        raw_path = sb.raw[282:min(sn, 386)].split(b"\\x00", 1)[0].decode("utf-8", "replace")
        if raw_path:
            out.append({"fd": fd, "ino": str(soi_so), "path": os.path.realpath(raw_path)})
    return out

walk_pid = int(sys.argv[1]) if len(sys.argv) > 1 and sys.argv[1].isdigit() else 0
explicit = [int(x) for x in sys.argv[2:] if x.isdigit() and int(x) > 0]
targets = []
seen = set()

if walk_pid > 0:
    cur = walk_pid
    for _ in range(64):
        if cur <= 1 or cur in seen:
            break
        info = read_bsd(cur)
        if info is None:
            break
        seen.add(cur)
        targets.append(info)
        cur = info["ppid"]

for pid in explicit:
    if pid <= 1 or pid in seen:
        continue
    info = read_bsd(pid)
    if info is not None:
        seen.add(pid)
        targets.append(info)

me_uid = os.getuid()
out = {}
for info in targets:
    pid = info["pid"]
    exe = read_pidpath(pid)
    cwd = read_cwd(pid) if info["uid"] == me_uid else ""
    argv, env = read_procargs2(pid) if info["uid"] == me_uid else ([], None)
    socks = read_listen_unix_sockets(pid) if info["uid"] == me_uid else []
    info["exe"] = exe
    info["cwd"] = cwd
    info["argv"] = argv
    info["environ"] = env
    info["listenSockets"] = socks
    out[str(pid)] = info

print(json.dumps(out))
`.trim();

function runDarwinKernelProbe(
  pids: ReadonlyArray<number>,
  walkAncestorsOf?: number,
): ReadonlyMap<number, DarwinProcessInfo> {
  const pythonBin = NodeFS.existsSync("/usr/bin/python3") ? "/usr/bin/python3" : "python3";
  const args = [
    "-I",
    "-c",
    DARWIN_KERNEL_PROBE_PY,
    String(walkAncestorsOf ?? 0),
    ...pids.map(String),
  ];
  const res = NodeChildProcess.spawnSync(pythonBin, args, {
    encoding: "utf8",
    timeout: 2_000,
    maxBuffer: 2 * 1024 * 1024,
  });
  const out = new Map<number, DarwinProcessInfo>();
  if (res.status !== 0 || !res.stdout) return out;
  try {
    const parsed = JSON.parse(res.stdout) as Record<string, DarwinProcessInfo>;
    for (const [k, v] of Object.entries(parsed)) {
      const pid = Number.parseInt(k, 10);
      if (Number.isInteger(pid) && pid > 0 && v && typeof v === "object") {
        out.set(pid, v);
      }
    }
  } catch {
    return out;
  }
  return out;
}

const PROC_PID_FILE_RE =
  /^\/proc\/(self|\d+)(?:\/(stat|cmdline|environ|cgroup|exe|cwd|fd(?:\/(\d+))?))?$/;

const TRUSTED_MAC_APP_PREFIXES = ["/Applications/", "/System/Applications/"];
const DEFAULT_CACHE_TTL_MS = 250;

/** Resolves symlinks on the deepest existing ancestor (e.g. `app.asar` when `app.asar/...` yields ENOTDIR). */
function resolveRealWithExistingAncestor(targetPath: string, procFs: ProcFsReader): string {
  const direct = procFs.realpath(targetPath);
  if (direct !== targetPath || procFs.stat(targetPath) !== null) return direct;
  let cur = targetPath;
  const suffix: string[] = [];
  for (let i = 0; i < 32; i += 1) {
    const parent = NodePath.dirname(cur);
    if (parent === cur) break;
    suffix.unshift(NodePath.basename(cur));
    cur = parent;
    if (procFs.stat(cur) !== null) {
      return NodePath.join(procFs.realpath(cur), ...suffix);
    }
  }
  return direct;
}

/**
 * Validates a macOS `.app` bundle executable installed under `/Applications/` or
 * `/System/Applications/` launching T3 Code's bundled server script inside its own
 * `<appRoot>/Contents/Resources/`.
 */
export function isTrustedMacAppServerBinary(
  exePath: string,
  argv: ReadonlyArray<string>,
  procFs: ProcFsReader,
  isServerScriptArg: (arg: string) => boolean,
): boolean {
  const realExe = procFs.realpath(exePath);
  const idx = realExe.indexOf(".app/Contents/MacOS/");
  if (
    idx <= 0 ||
    exePath.includes("..") ||
    realExe.includes("..") ||
    isTempPath(realExe) ||
    !TRUSTED_MAC_APP_PREFIXES.some((prefix) => realExe.startsWith(prefix))
  ) {
    return false;
  }
  const appRoot = realExe.slice(0, idx + ".app".length);
  const exeSt = procFs.stat(realExe);
  const uid = procFs.currentUid();
  if (
    !exeSt ||
    !exeSt.isFile ||
    (exeSt.uid !== uid && exeSt.uid !== 0) ||
    (exeSt.mode & 0o002) !== 0
  ) {
    return false;
  }
  const resourcesPrefix = `${appRoot}/Contents/Resources/`;
  return argv.slice(1).some((arg) => {
    if (!arg.startsWith(resourcesPrefix) || arg.includes("..") || !isServerScriptArg(arg)) {
      return false;
    }
    const realArg = resolveRealWithExistingAncestor(arg, procFs);
    return realArg.startsWith(resourcesPrefix) && !isTempPath(realArg);
  });
}

/**
 * Creates a macOS `ProcFsReader` backed by bounded `libproc` + `sysctl KERN_PROCARGS2` queries
 * with short-TTL caching so long-lived server processes detect dead/reused PIDs without exhaustion.
 */
export function createDarwinProcFs(options?: {
  readonly probe?: DarwinKernelProbe | undefined;
  readonly selfPid?: number | undefined;
  readonly currentUid?: number | undefined;
  readonly canonicalHome?: () => string;
  readonly cacheTtlMs?: number | undefined;
  readonly nowMs?: (() => number) | undefined;
}): ProcFsReader {
  const probe = options?.probe ?? runDarwinKernelProbe;
  const selfPid = options?.selfPid ?? process.pid;
  const currentUid =
    options?.currentUid ?? (typeof process.getuid === "function" ? process.getuid() : 0);
  const cacheTtlMs = options?.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  // oxlint-disable-next-line effecttsgo/global-date -- Standalone CLI/guard process cache TTL has no Effect Clock.
  const nowMs = options?.nowMs ?? (() => Date.now());
  const cache = new Map<
    number,
    { readonly info: DarwinProcessInfo | null; readonly atMs: number }
  >();
  let walkedSelfAtMs = -Infinity;

  const isFresh = (atMs: number, now: number): boolean => now - atMs < cacheTtlMs;

  const pruneExpired = (now: number): void => {
    if (cache.size <= 128) return;
    for (const [k, entry] of cache) {
      if (!isFresh(entry.atMs, now)) cache.delete(k);
    }
  };

  const ensureWalkedSelf = (): void => {
    const now = nowMs();
    if (isFresh(walkedSelfAtMs, now)) return;
    walkedSelfAtMs = now;
    pruneExpired(now);
    const found = probe([], selfPid);
    for (const [pid, info] of found) cache.set(pid, { info, atMs: now });
    if (!cache.has(selfPid) || !isFresh(cache.get(selfPid)!.atMs, now)) {
      cache.set(selfPid, { info: null, atMs: now });
    }
  };

  const getProc = (rawPid: string): DarwinProcessInfo | null => {
    ensureWalkedSelf();
    const pid = rawPid === "self" ? selfPid : Number.parseInt(rawPid, 10);
    if (!Number.isInteger(pid) || pid <= 0) return null;
    const now = nowMs();
    const cached = cache.get(pid);
    if (cached && isFresh(cached.atMs, now)) return cached.info;
    pruneExpired(now);
    const found = probe([pid], pid);
    for (const [k, info] of found) cache.set(k, { info, atMs: now });
    const updated = cache.get(pid);
    if (!updated || !isFresh(updated.atMs, now)) {
      cache.set(pid, { info: null, atMs: now });
      return null;
    }
    return updated.info;
  };

  const toMeta = (st: NodeFS.Stats): ProcStatMeta => ({
    dev: st.dev,
    ino: st.ino,
    uid: st.uid,
    mode: st.mode,
    isFile: st.isFile(),
  });

  const statDisk = (filePath: string, follow: boolean): ProcStatMeta | null => {
    try {
      return toMeta(follow ? NodeFS.statSync(filePath) : NodeFS.lstatSync(filePath));
    } catch {
      return null;
    }
  };

  const formatProcStat = (info: DarwinProcessInfo): string => {
    const safeComm = info.comm.replace(/[()]/g, "_");
    // Linux /proc/<pid>/stat format: fields after ") " have ppid at index 1, tty_nr at index 4, starttime at index 19.
    const fields = new Array<string>(20).fill("0");
    fields[0] = "S";
    fields[1] = String(info.ppid);
    fields[4] = String(info.ttyNr);
    fields[19] = info.starttime || "0";
    return `${info.pid} (${safeComm}) ${fields.join(" ")}`;
  };

  return {
    hasProc: () => true,
    selfPid: () => selfPid,
    currentUid: () => currentUid,
    readText: (filePath) => {
      if (filePath === "/proc/net/unix") {
        ensureWalkedSelf();
        const now = nowMs();
        const lines = ["Num       RefCount Protocol Flags    Type St Inode Path"];
        for (const entry of cache.values()) {
          if (!entry.info || !isFresh(entry.atMs, now)) continue;
          for (const sock of entry.info.listenSockets) {
            lines.push(
              `0000000000000000: 00000002 00000000 00010000 0001 01 ${sock.ino} ${sock.path}`,
            );
          }
        }
        return lines.join("\n");
      }
      if (filePath.startsWith("/proc/")) {
        const m = PROC_PID_FILE_RE.exec(filePath);
        if (!m?.[1] || !m[2]) return null;
        const info = getProc(m[1]);
        if (!info) return null;
        if (m[2] === "stat") return formatProcStat(info);
        if (m[2] === "cmdline") return info.argv.length > 0 ? `${info.argv.join("\0")}\0` : "";
        if (m[2] === "environ") {
          if (info.environ === null) return null;
          return info.environ.length > 0 ? `${info.environ.join("\0")}\0` : "";
        }
        if (m[2] === "cgroup") return "";
        return null;
      }
      try {
        return NodeFS.readFileSync(filePath, "utf8");
      } catch {
        return null;
      }
    },
    readLink: (linkPath) => {
      if (linkPath.startsWith("/proc/")) {
        const m = PROC_PID_FILE_RE.exec(linkPath);
        if (!m?.[1] || !m[2]) return null;
        const info = getProc(m[1]);
        if (!info) return null;
        if (m[2] === "exe") return info.exe || null;
        if (m[2] === "cwd") return info.cwd || null;
        if (m[2].startsWith("fd/") && m[3]) {
          const fd = Number.parseInt(m[3], 10);
          const match = info.listenSockets.find((s) => s.fd === fd);
          return match ? `socket:[${match.ino}]` : null;
        }
        return null;
      }
      try {
        return NodeFS.readlinkSync(linkPath);
      } catch {
        return null;
      }
    },
    readDir: (dirPath) => {
      if (dirPath.startsWith("/proc/")) {
        const m = PROC_PID_FILE_RE.exec(dirPath);
        if (!m?.[1] || m[2] !== "fd") return null;
        const info = getProc(m[1]);
        if (!info) return null;
        return info.listenSockets.map((s) => String(s.fd));
      }
      try {
        return NodeFS.readdirSync(dirPath);
      } catch {
        return null;
      }
    },
    stat: (filePath) => {
      if (filePath.startsWith("/proc/")) {
        const m = PROC_PID_FILE_RE.exec(filePath);
        if (!m?.[1]) return null;
        const info = getProc(m[1]);
        if (!info) return null;
        if (!m[2]) {
          return { dev: 0, ino: info.pid, uid: info.uid, mode: 0o040555, isFile: false };
        }
        if (m[2] === "exe" && info.exe) return statDisk(info.exe, true);
        return null;
      }
      return statDisk(filePath, true);
    },
    lstat: (filePath) => {
      if (filePath.startsWith("/proc/")) return null;
      return statDisk(filePath, false);
    },
    realpath: safeRealpath,
    canonicalHome: options?.canonicalHome ?? canonicalHomeDir,
    platform: () => "darwin",
  };
}
