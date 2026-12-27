// oxlint-disable effecttsgo/node-builtin-import -- Owner-only socket directory and kernel peer verification for GuardGrantBroker clients.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const PROC_NET_UNIX_RE = /^\s*\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+(\S+)\s+(\d+)\s+(.*)$/;
const DARWIN_SERVER_HELPERS_PY = `
import ctypes, os, socket, struct, sys, time

libproc = ctypes.CDLL("/usr/lib/libproc.dylib")
libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
me_uid = os.getuid()
UNTRUSTED_PFX = ("/tmp/", "/var/tmp/", "/dev/shm/", "/private/tmp/", "/private/var/tmp/", "/var/folders/", "/private/var/folders/")
MAC_APP_PFX = ("/Applications/", "/System/Applications/")
AI_EXES = {"claude", "codex", "agy", "antigravity", "grok", "cursor", "cursor-server", "aider", "goose", "opencode", "kiro", "kiro-cli", "pi", "droid", "vibe", "hermes"}
AI_PFX = ("claude", "codex", "antigravity", "cursor", "agy_acp", "opencode", "kiro")

def read_bsd(pid):
    buf = ctypes.create_string_buffer(256)
    if libproc.proc_pidinfo(pid, 3, 0, buf, 256) < 136:
        return None
    _fl, _st, _xst, rpid, ppid, uid, _gid = struct.unpack_from("<IIIIIII", buf.raw, 0)
    comm = buf.raw[48:64].split(b"\\x00", 1)[0].decode("utf-8", "replace")
    return rpid, ppid, uid, comm

def read_pidpath(pid):
    buf = ctypes.create_string_buffer(4096)
    n = libproc.proc_pidpath(pid, buf, 4096)
    return buf.value.decode("utf-8", "replace") if n > 0 else ""

def read_argv(pid):
    mib = (ctypes.c_int * 3)(1, 49, pid)
    size = ctypes.c_size_t(0)
    if libc.sysctl(mib, 3, None, ctypes.byref(size), None, 0) != 0 or size.value <= 4:
        return []
    buf = ctypes.create_string_buffer(size.value)
    if libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0) != 0:
        return []
    raw = buf.raw[:size.value]
    argc = struct.unpack_from("i", raw, 0)[0]
    if argc < 0 or argc > 4096:
        return []
    i = raw.find(b"\\x00", 4)
    if i < 0:
        return []
    while i < len(raw) and raw[i] == 0:
        i += 1
    out = []
    for _ in range(argc):
        nxt = raw.find(b"\\x00", i)
        if nxt < 0:
            break
        out.append(raw[i:nxt].decode("utf-8", "replace"))
        i = nxt + 1
    return out

def is_server_script(arg):
    return arg.endswith("/apps/server/dist/bin.mjs") or arg.endswith("/apps/server/dist/bin.js") or arg.endswith("/apps/server/src/bin.ts")

def is_trusted_server(pid):
    bsd = read_bsd(pid)
    if not bsd or bsd[2] != me_uid:
        return False
    cur = pid
    seen = set()
    for _ in range(64):
        if cur <= 1 or cur in seen:
            break
        seen.add(cur)
        b = read_bsd(cur)
        if not b:
            break
        ep = read_pidpath(cur)
        eb = os.path.basename(ep).lower()
        cb = b[3].lower()
        for nm in (eb, cb):
            if nm and (nm in AI_EXES or any(nm.startswith(p) for p in AI_PFX)):
                return False
        if eb in ("node", "bun") or eb.startswith("python") or cb in ("node", "bun") or cb.startswith("python"):
            for arg in read_argv(cur):
                ab = os.path.basename(arg).lower()
                if ab and (ab in AI_EXES or any(ab.startswith(p) for p in AI_PFX)):
                    return False
        cur = b[1]
    exe = read_pidpath(pid)
    if not exe:
        return False
    real_exe = os.path.realpath(exe)
    if real_exe.startswith(UNTRUSTED_PFX):
        return False
    try:
        st = os.stat(real_exe)
    except OSError:
        return False
    if (st.st_mode & 0o002) != 0 or st.st_uid not in (0, me_uid):
        return False
    base = os.path.basename(real_exe).lower()
    argv = read_argv(pid)
    if base in ("t3code", "marscode"):
        return True
    if base == "t3":
        rest = argv[1:]
        return bool(rest) and rest[0] in ("serve", "start") and not any(a in ("-h", "--help", "-v", "--version") for a in rest)
    if base in ("node", "bun", "electron"):
        return any(is_server_script(a) and not os.path.realpath(a).startswith(UNTRUSTED_PFX) for a in argv[1:])
    idx = real_exe.find(".app/Contents/MacOS/")
    if idx > 0 and real_exe.startswith(MAC_APP_PFX):
        res_pfx = real_exe[:idx + 4] + "/Contents/Resources/"
        return any(a.startswith(res_pfx) and ".." not in a and is_server_script(a) and os.path.realpath(a).startswith(res_pfx) for a in argv[1:])
    return False

def read_sock(pid, fd):
    sb = ctypes.create_string_buffer(1024)
    sn = libproc.proc_pidfdinfo(pid, fd, 3, sb, 1024)
    if sn < 284:
        return None
    soi_so, soi_pcb = struct.unpack_from("<QQ", sb.raw, 160)
    soi_family = struct.unpack_from("<i", sb.raw, 184)[0]
    soi_options = struct.unpack_from("<H", sb.raw, 188)[0]
    soi_kind = struct.unpack_from("<i", sb.raw, 256)[0]
    unsi_conn_so, unsi_conn_pcb = struct.unpack_from("<QQ", sb.raw, 264)
    raw = sb.raw[282:min(sn, 386)].split(b"\\x00", 1)[0].decode("utf-8", "replace")
    if soi_family != socket.AF_UNIX or soi_kind != 3:
        return None
    return soi_so, soi_pcb, soi_options, unsi_conn_so, unsi_conn_pcb, raw
`.trim();

const DARWIN_VERIFY_SOCKET_PY = `${DARWIN_SERVER_HELPERS_PY}
pid = int(sys.argv[1])
target = os.path.realpath(sys.argv[2])
if not is_trusted_server(pid):
    sys.exit(1)
nbytes = libproc.proc_pidinfo(pid, 1, 0, None, 0)
if nbytes <= 0:
    sys.exit(1)
buf = ctypes.create_string_buffer(nbytes + 512)
nbytes = libproc.proc_pidinfo(pid, 1, 0, buf, len(buf))
for i in range(max(nbytes, 0) // 8):
    fd, fdtype = struct.unpack_from("<iI", buf.raw, i * 8)
    if fdtype != 2:
        continue
    s = read_sock(pid, fd)
    if s and (s[2] & 0x0002) and s[5] and os.path.realpath(s[5]) == target:
        sys.exit(0)
sys.exit(1)
`;

const DARWIN_VERIFY_CONNECTED_PEER_PY = `${DARWIN_SERVER_HELPERS_PY}
srv_pid = int(sys.argv[1])
cli_pid = int(sys.argv[2])
cli_fd = int(sys.argv[3])
skip_bin_check = len(sys.argv) > 4 and sys.argv[4] == "1"
if not skip_bin_check and not is_trusted_server(srv_pid):
    sys.exit(1)
cli_sock = read_sock(cli_pid, cli_fd)
if not cli_sock or cli_sock[3] == 0 or cli_sock[4] == 0:
    sys.exit(1)
cli_so, cli_pcb, _opt, want_so, want_pcb, _raw = cli_sock
for attempt in range(8):
    nbytes = libproc.proc_pidinfo(srv_pid, 1, 0, None, 0)
    if nbytes > 0:
        buf = ctypes.create_string_buffer(nbytes + 512)
        nbytes = libproc.proc_pidinfo(srv_pid, 1, 0, buf, len(buf))
        for i in range(max(nbytes, 0) // 8):
            fd, fdtype = struct.unpack_from("<iI", buf.raw, i * 8)
            if fdtype != 2:
                continue
            s = read_sock(srv_pid, fd)
            if s and s[0] == want_so and s[1] == want_pcb and s[3] == cli_so and s[4] == cli_pcb:
                sys.exit(0)
    if attempt < 7:
        time.sleep(0.01)
sys.exit(1)
`;

function isPrivateOwnedDir(dir: string, uid: number): boolean {
  try {
    const st = NodeFS.lstatSync(dir);
    return st.isDirectory() && st.uid === uid && (st.mode & 0o077) === 0;
  } catch {
    return false;
  }
}

export function canonicalReal(p: string): string {
  try {
    return NodeFS.realpathSync(p);
  } catch {
    return NodePath.resolve(p);
  }
}

function passwdHomeDir(): string {
  try {
    return NodeOS.userInfo().homedir || NodeOS.homedir();
  } catch {
    return NodeOS.homedir();
  }
}

export const DEFAULT_GUARD_SOCKET_NAME = "t3-guard-grant.sock";

export function defaultGuardSocketDir(): string {
  // Never honor agent-controlled XDG_RUNTIME_DIR in production; use OS-owned /run/user/<uid>.
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const runDir = `/run/user/${uid}`;
  if (isPrivateOwnedDir(runDir, uid)) {
    return canonicalReal(runDir);
  }
  return NodePath.join(canonicalReal("/tmp"), `t3-guard-${uid}`);
}

export function defaultGuardSocketPath(): string {
  return NodePath.join(defaultGuardSocketDir(), DEFAULT_GUARD_SOCKET_NAME);
}

function readTrustedServerPid(uid: number): number | null {
  // Read strictly from passwd home, never caller-controlled HOME or T3CODE_HOME.
  const runtimePath = NodePath.join(passwdHomeDir(), ".t3", "userdata", "server-runtime.json");
  try {
    const st = NodeFS.lstatSync(runtimePath);
    if (!st.isFile() || st.uid !== uid || (st.mode & 0o077) !== 0) {
      return null;
    }
    const parsed = JSON.parse(NodeFS.readFileSync(runtimePath, "utf8")) as { pid?: unknown };
    const pid = parsed.pid;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 1) {
      return null;
    }
    return pid;
  } catch {
    return null;
  }
}

function verifyDarwinSocketPeer(
  sockPath: string,
  uid: number,
  expectedStat: NodeFS.Stats,
): boolean {
  const serverPid = readTrustedServerPid(uid);
  if (serverPid === null) return false;
  const pythonBin = NodeFS.existsSync("/usr/bin/python3") ? "/usr/bin/python3" : "python3";
  const res = NodeChildProcess.spawnSync(
    pythonBin,
    ["-I", "-c", DARWIN_VERIFY_SOCKET_PY, String(serverPid), sockPath],
    { encoding: "utf8", timeout: 2_000 },
  );
  if (res.status !== 0) return false;
  try {
    const after = NodeFS.lstatSync(sockPath);
    return after.isSocket() && after.dev === expectedStat.dev && after.ino === expectedStat.ino;
  } catch {
    return false;
  }
}

const darwinVerifiedSockets = new Set<string>();

/** Marks a non-test macOS guard socket so `sendGuardRpc` enforces post-connect peer verification. */
export function markDarwinVerifiedSocket(sockPath: string): void {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone guard-protocol library has no Effect runtime.
  if (process.platform === "darwin") {
    darwinVerifiedSockets.add(sockPath);
  }
}

/**
 * Verifies a connected `NodeNet.Socket` on macOS when required by policy or caller options.
 * Returns `true` immediately when no macOS post-connect check applies.
 */
export function verifyDarwinSocketOnConnect(
  socket: NodeNet.Socket,
  socketPath: string,
  options?: {
    readonly verifyDarwinPeer?: boolean | undefined;
    readonly expectedServerPid?: number | undefined;
  },
): Promise<boolean> {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone guard-protocol library has no Effect runtime.
  const isDarwin = process.platform === "darwin";
  if (!isDarwin || (options?.verifyDarwinPeer !== true && !darwinVerifiedSockets.has(socketPath))) {
    return Promise.resolve(true);
  }
  const fd = (socket as unknown as { readonly _handle?: { readonly fd?: number } })._handle?.fd;
  if (typeof fd !== "number") return Promise.resolve(false);
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  return verifyDarwinConnectedPeer(process.pid, fd, uid, options?.expectedServerPid);
}

/**
 * Verifies a live connected AF_UNIX client fd on macOS is paired in the kernel (`soi_so`/`soi_pcb`
 * <-> `unsi_conn_so`/`unsi_conn_pcb`) with the trusted T3 server PID, eliminating unlink+rebind TOCTOU.
 */
export function verifyDarwinConnectedPeer(
  clientPid: number,
  clientFd: number,
  uid: number,
  expectedServerPid?: number,
): Promise<boolean> {
  if (!Number.isInteger(clientFd) || clientFd < 0) return Promise.resolve(false);
  const serverPid = expectedServerPid ?? readTrustedServerPid(uid);
  if (serverPid === null || !Number.isInteger(serverPid) || serverPid <= 1) {
    return Promise.resolve(false);
  }
  const pythonBin = NodeFS.existsSync("/usr/bin/python3") ? "/usr/bin/python3" : "python3";
  return new Promise((resolve) => {
    NodeChildProcess.execFile(
      pythonBin,
      [
        "-I",
        "-c",
        DARWIN_VERIFY_CONNECTED_PEER_PY,
        String(serverPid),
        String(clientPid),
        String(clientFd),
        expectedServerPid !== undefined ? "1" : "0",
      ],
      { encoding: "utf8", timeout: 2_000 },
      (err) => resolve(err === null),
    );
  });
}

export function verifyLinuxSocketPeer(
  sockPath: string,
  uid: number,
  expectedStat: NodeFS.Stats,
): boolean {
  if (!NodeFS.existsSync("/proc/net/unix")) {
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone guard-protocol library has no Effect runtime.
    return process.platform === "darwin"
      ? verifyDarwinSocketPeer(sockPath, uid, expectedStat)
      : true;
  }
  const serverPid = readTrustedServerPid(uid);
  if (serverPid === null) return false;

  // Reject any server PID running inside an agent cgroup.
  try {
    const cg = NodeFS.readFileSync(`/proc/${serverPid}/cgroup`, "utf8");
    if (cg.includes("app-t3code-agents") || /\/t3code-/.test(cg)) {
      return false;
    }
  } catch {
    return false;
  }

  let listeningInode: string | null = null;
  try {
    const table = NodeFS.readFileSync("/proc/net/unix", "utf8");
    for (const line of table.split("\n")) {
      const m = PROC_NET_UNIX_RE.exec(line);
      if (!m) continue;
      const state = m[1];
      const inode = m[2];
      const rawPath = m[3]?.trimEnd() ?? "";
      if (state === "01" && rawPath === sockPath) {
        listeningInode = inode ?? null;
        break;
      }
    }
  } catch {
    return false;
  }
  if (!listeningInode) return false;

  const target = `socket:[${listeningInode}]`;
  let ownsSocket = false;
  try {
    const fdDir = `/proc/${serverPid}/fd`;
    for (const entry of NodeFS.readdirSync(fdDir)) {
      try {
        if (NodeFS.readlinkSync(NodePath.join(fdDir, entry)) === target) {
          ownsSocket = true;
          break;
        }
      } catch {
        // fd closed concurrently
      }
    }
  } catch {
    return false;
  }
  if (!ownsSocket) return false;

  // Re-verify the socket path inode has not been swapped since initial lstat.
  try {
    const after = NodeFS.lstatSync(sockPath);
    return after.isSocket() && after.dev === expectedStat.dev && after.ino === expectedStat.ino;
  } catch {
    return false;
  }
}
