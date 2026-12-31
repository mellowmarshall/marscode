// oxlint-disable effecttsgo/node-builtin-import -- Kernel-verified Unix socket peer PID -> T3 thread identity resolver.
import * as NodeFS from "node:fs";
import type * as NodeNet from "node:net";

import { sanitizeText } from "@t3tools/guard-protocol/protocol";
import * as ProcessLauncher from "../process/ProcessLauncher.ts";
import { runServerProcess } from "../process/serverChildProcess.ts";
import type { TrustedSharedProvider } from "./TrustedProviderRegistry.ts";

export type PeerThreadResolution =
  | { readonly verified: true; readonly threadId: string; readonly peerPid?: number | undefined }
  | { readonly verified: false; readonly error: string };

const LINUX_PEER_THREAD_PY = `
import os, re, socket, struct, sys

ino = int(sys.argv[1])
srv = int(sys.argv[2])
trusted_providers = {}
if len(sys.argv) > 3 and sys.argv[3]:
    for pair in sys.argv[3].split(","):
        if ":" in pair:
            k, v = pair.split(":", 1)
            if k.isdigit() and v.isdigit():
                trusted_providers[int(k)] = v
trusted_launchers = {int(x) for x in sys.argv[4].split(",") if x.isdigit()} if len(sys.argv) > 4 and sys.argv[4] else set()
s = socket.socket(socket.AF_NETLINK, socket.SOCK_DGRAM, 4)
s.settimeout(1.0)
body = struct.pack("=BBHIIIII", socket.AF_UNIX, 0, 0, 0xFFFFFFFF, ino, 0x04, 0xFFFFFFFF, 0xFFFFFFFF)
hdr = struct.pack("=IHHII", 16 + len(body), 20, 1 | 0x300, 1, 0)
s.send(hdr + body)
peer_ino = None
while True:
    data = s.recv(65536)
    off = 0
    done = False
    while off + 16 <= len(data):
        mlen, mtype, _f, _q, _p = struct.unpack_from("=IHHII", data, off)
        if mtype in (2, 3):
            done = True
            break
        if mtype == 20:
            _fam, _st, _state, _pad, uino, _c0, _c1 = struct.unpack_from("=BBBBIII", data, off + 16)
            if uino == ino:
                aoff = off + 32
                while aoff + 4 <= off + mlen:
                    alen, atype = struct.unpack_from("=HH", data, aoff)
                    if atype == 2 and alen >= 8:
                        peer_ino = struct.unpack_from("=I", data, aoff + 4)[0]
                    aoff += (alen + 3) & ~3
        off += (mlen + 3) & ~3
    if done:
        break
if not peer_ino:
    print("ERR:no-peer-inode")
    sys.exit(0)
target = f"socket:[{peer_ino}]"
me = os.getpid()
pids = []
for name in os.listdir("/proc"):
    if not name.isdigit():
        continue
    p = int(name)
    if p == me:
        continue
    try:
        for fdname in os.listdir(f"/proc/{p}/fd"):
            try:
                if os.readlink(f"/proc/{p}/fd/{fdname}") == target:
                    pids.append(p)
                    break
            except OSError:
                pass
    except OSError:
        pass
if not pids:
    print("ERR:no-peer-pid")
    sys.exit(0)
if len(pids) != 1:
    print("ERR:ambiguous-peer-holders")
    sys.exit(0)

def stat_info(p):
    try:
        with open(f"/proc/{p}/stat", encoding="utf-8", errors="replace") as fh:
            fields = fh.read().rsplit(")", 1)[1].split()
        return int(fields[1]), fields[19]
    except Exception:
        return 0, ""

def ppid_of(p):
    return stat_info(p)[0]

def starttime_of(p):
    return stat_info(p)[1]

def env_tid(p):
    try:
        with open(f"/proc/{p}/environ", "rb") as fh:
            for item in fh.read().split(b"\\0"):
                if item.startswith(b"T3CODE_THREAD_ID="):
                    return item[17:].decode("utf-8", errors="replace").strip()
    except OSError:
        pass
    return ""

UNTRUSTED_EXE_PFX = ("/tmp/", "/var/tmp/", "/dev/shm/", "/private/tmp/", "/private/var/tmp/")
CODEX_SLICE_SCOPE_RE = re.compile(
    r"/app-t3code-agents(?:-[0-9a-f]+)?\\.slice/t3code-codex-[A-Za-z0-9_.-]+\\.scope(?:\\s|$)"
)

def is_trusted_shared_provider(p):
    try:
        if os.stat(f"/proc/{p}").st_uid != os.getuid():
            return False
        expected_start = trusted_providers.get(p)
        if expected_start and starttime_of(p) == expected_start:
            return True
        exe = os.readlink(f"/proc/{p}/exe").removesuffix(" (deleted)")
        if not exe or exe.startswith(UNTRUSTED_EXE_PFX):
            return False
        with open(f"/proc/{p}/cmdline", "rb") as fh:
            argv = [a.decode("utf-8", errors="replace") for a in fh.read().split(b"\\0") if a]
        exe_base = os.path.basename(exe).lower()
        if exe_base == "codex":
            ok_exec = bool(argv) and os.path.basename(argv[0]).lower() == "codex" and "app-server" in argv[1:3]
        elif exe_base in ("node", "bun") and len(argv) >= 3:
            script = os.path.realpath(argv[1])
            ok_exec = (
                os.path.isfile(script)
                and not script.startswith(UNTRUSTED_EXE_PFX)
                and os.path.basename(script).lower() in ("codex", "codex.js")
                and "app-server" in argv[2:4]
            )
        else:
            return False
        if not ok_exec:
            return False
        with open(f"/proc/{p}/cgroup", encoding="utf-8", errors="replace") as fh:
            cg = fh.read()
        return bool(cg and CODEX_SLICE_SCOPE_RE.search(cg))
    except OSError:
        return False

def exe_id(p):
    try:
        st = os.stat(f"/proc/{p}/exe")
    except OSError:
        return None
    return (st.st_dev, st.st_ino)

def is_t3_process_launcher(p, server_exe):
    try:
        if os.stat(f"/proc/{p}").st_uid != os.getuid():
            return False
        if exe_id(p) != server_exe:
            return False
        with open(f"/proc/{p}/cmdline", "rb") as fh:
            argv = [a.decode("utf-8", errors="replace") for a in fh.read().split(b"\\0") if a]
    except OSError:
        return False
    if p in trusted_launchers:
        return True
    if len(argv) == 2 and argv[1] == "__process-launcher":
        return True
    if len(argv) == 2 and os.path.basename(argv[1]) == "process-launcher.mjs":
        return True
    if len(argv) == 3 and argv[1] == "--experimental-strip-types" and os.path.basename(argv[2]) == "process-launcher.ts":
        return True
    return False

def resolve_pid(p):
    if p == srv:
        return ""
    chain = []
    cur = p
    seen = set()
    reached = False
    while cur > 1 and cur not in seen and len(chain) < 64:
        if cur == srv:
            reached = True
            break
        seen.add(cur)
        chain.append(cur)
        cur = ppid_of(cur)
    if not (reached and chain):
        return ""
    top = len(chain) - 1
    server_exe = exe_id(srv)
    if top > 0 and server_exe is not None and not env_tid(chain[top]) and is_t3_process_launcher(chain[top], server_exe):
        top -= 1
    tid = env_tid(chain[top])
    if tid:
        return tid
    if top >= 1 and is_trusted_shared_provider(chain[top]):
        return env_tid(chain[top - 1])
    return ""

peer_pid = pids[0]
print(f"OK:{peer_pid}:{resolve_pid(peer_pid)}")
`.trim();

const DARWIN_PEER_THREAD_PY = `
import ctypes, os, socket, struct, sys

srv_fd = int(sys.argv[1])
srv = int(sys.argv[2])
trusted_providers = {}
if len(sys.argv) > 3 and sys.argv[3]:
    for pair in sys.argv[3].split(","):
        if ":" in pair:
            k, v = pair.split(":", 1)
            if k.isdigit() and v.isdigit():
                trusted_providers[int(k)] = v
trusted_launchers = {int(x) for x in sys.argv[4].split(",") if x.isdigit()} if len(sys.argv) > 4 and sys.argv[4] else set()

libproc = ctypes.CDLL("/usr/lib/libproc.dylib")
libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
me = os.getpid()
me_uid = os.getuid()
UNTRUSTED_EXE_PFX = ("/tmp/", "/var/tmp/", "/dev/shm/", "/private/tmp/", "/private/var/tmp/", "/var/folders/", "/private/var/folders/")
APPLE_AUXV_KEYS = {"executable_path", "ptr_munge", "main_stack", "executable_file", "dyld_file", "executable_cdhash", "executable_boothash", "th_port", "security_config", "malloc_entropy", "stack_guard", "pfz", "dyld_flags", "arm64e_abi"}

def read_socket_info(p, fd):
    sb = ctypes.create_string_buffer(1024)
    sn = libproc.proc_pidfdinfo(p, fd, 3, sb, 1024)
    if sn < 280:
        return None
    soi_so, soi_pcb = struct.unpack_from("<QQ", sb.raw, 160)
    soi_family = struct.unpack_from("<i", sb.raw, 184)[0]
    soi_kind = struct.unpack_from("<i", sb.raw, 256)[0]
    unsi_conn_so, unsi_conn_pcb = struct.unpack_from("<QQ", sb.raw, 264)
    if soi_family != socket.AF_UNIX or soi_kind != 3:
        return None
    return soi_so, soi_pcb, unsi_conn_so, unsi_conn_pcb

def read_bsd(p):
    buf = ctypes.create_string_buffer(256)
    rn = libproc.proc_pidinfo(p, 3, 0, buf, 256)
    if rn < 136:
        return None
    _fl, _st, _xst, _pid, ppid, uid, _gid = struct.unpack_from("<IIIIIII", buf.raw, 0)
    start_sec, start_usec = struct.unpack_from("<QQ", buf.raw, 120)
    return ppid, uid, str(start_sec * 1_000_000 + start_usec)

def read_pidpath(p):
    buf = ctypes.create_string_buffer(4096)
    n = libproc.proc_pidpath(p, buf, 4096)
    return buf.value.decode("utf-8", "replace") if n > 0 else ""

def read_procargs2(p):
    mib = (ctypes.c_int * 3)(1, 49, p)
    size = ctypes.c_size_t(0)
    if libc.sysctl(mib, 3, None, ctypes.byref(size), None, 0) != 0 or size.value <= 4:
        return [], {}
    buf = ctypes.create_string_buffer(size.value)
    if libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0) != 0:
        return [], {}
    raw = buf.raw[:size.value]
    argc = struct.unpack_from("i", raw, 0)[0]
    if argc < 0 or argc > 4096:
        return [], {}
    i = raw.find(b"\\x00", 4)
    if i < 0:
        return [], {}
    while i < len(raw) and raw[i] == 0:
        i += 1
    argv = []
    for _ in range(argc):
        nxt = raw.find(b"\\x00", i)
        if nxt < 0:
            break
        argv.append(raw[i:nxt].decode("utf-8", "replace"))
        i = nxt + 1
    env = {}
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
        if "=" in item:
            k, v = item.split("=", 1)
            if k in APPLE_AUXV_KEYS:
                break
            env[k] = v
    return argv, env

srv_sock = read_socket_info(srv, srv_fd)
if not srv_sock or srv_sock[2] == 0 or srv_sock[3] == 0:
    print("ERR:no-server-socket")
    sys.exit(0)
srv_so, srv_pcb, want_so, want_pcb = srv_sock

n = libproc.proc_listpids(4, me_uid, None, 0)
pbuf = (ctypes.c_int * (max(n, 0) // 4 + 128))()
n = libproc.proc_listpids(4, me_uid, pbuf, ctypes.sizeof(pbuf))
pids = []
for idx in range(max(n, 0) // 4):
    p = pbuf[idx]
    if p <= 1 or p == me or p == srv:
        continue
    bsd = read_bsd(p)
    if not bsd or bsd[1] != me_uid:
        continue
    fn = libproc.proc_pidinfo(p, 1, 0, None, 0)
    if fn <= 0:
        continue
    fbuf = ctypes.create_string_buffer(fn + 512)
    fn = libproc.proc_pidinfo(p, 1, 0, fbuf, len(fbuf))
    for fi in range(max(fn, 0) // 8):
        fd, fdtype = struct.unpack_from("<iI", fbuf.raw, fi * 8)
        if fdtype != 2:
            continue
        info = read_socket_info(p, fd)
        if info and info[0] == want_so and info[1] == want_pcb and info[2] == srv_so and info[3] == srv_pcb:
            pids.append(p)
            break

if not pids:
    print("ERR:no-peer-pid")
    sys.exit(0)
if len(pids) != 1:
    print("ERR:ambiguous-peer-holders")
    sys.exit(0)

def exe_id(p):
    ep = read_pidpath(p)
    if not ep:
        return None
    try:
        st = os.stat(ep)
    except OSError:
        return None
    return (st.st_dev, st.st_ino)

def env_tid(p):
    _argv, env = read_procargs2(p)
    return env.get("T3CODE_THREAD_ID", "").strip()

def is_t3_process_launcher(p, server_exe):
    bsd = read_bsd(p)
    if not bsd or bsd[1] != me_uid:
        return False
    if exe_id(p) != server_exe:
        return False
    if p in trusted_launchers:
        return True
    argv, _env = read_procargs2(p)
    if len(argv) == 2 and argv[1] == "__process-launcher":
        return True
    if len(argv) == 2 and os.path.basename(argv[1]) == "process-launcher.mjs":
        return True
    if len(argv) == 3 and argv[1] == "--experimental-strip-types" and os.path.basename(argv[2]) == "process-launcher.ts":
        return True
    return False

def is_trusted_shared_provider(p):
    bsd = read_bsd(p)
    if not bsd or bsd[1] != me_uid:
        return False
    expected_start = trusted_providers.get(p)
    if expected_start and bsd[2] == expected_start:
        return True
    exe = read_pidpath(p)
    if not exe or exe.startswith(UNTRUSTED_EXE_PFX):
        return False
    argv, _env = read_procargs2(p)
    exe_base = os.path.basename(exe).lower()
    if exe_base == "codex":
        return bool(argv) and os.path.basename(argv[0]).lower() == "codex" and "app-server" in argv[1:3]
    if exe_base in ("node", "bun") and len(argv) >= 3:
        script = os.path.realpath(argv[1])
        return os.path.isfile(script) and not script.startswith(UNTRUSTED_EXE_PFX) and os.path.basename(script).lower() in ("codex", "codex.js") and "app-server" in argv[2:4]
    return False

def resolve_pid(p):
    if p == srv:
        return ""
    chain = []
    cur = p
    seen = set()
    reached = False
    while cur > 1 and cur not in seen and len(chain) < 64:
        if cur == srv:
            reached = True
            break
        seen.add(cur)
        chain.append(cur)
        bsd = read_bsd(cur)
        if not bsd or bsd[1] != me_uid:
            return ""
        cur = bsd[0]
    if not (reached and chain):
        return ""
    top = len(chain) - 1
    server_exe = exe_id(srv)
    if top > 0 and server_exe is not None and not env_tid(chain[top]) and is_t3_process_launcher(chain[top], server_exe):
        top -= 1
    tid = env_tid(chain[top])
    if tid:
        return tid
    if top >= 1 and is_trusted_shared_provider(chain[top]):
        return env_tid(chain[top - 1])
    return ""

peer_pid = pids[0]
print(f"OK:{peer_pid}:{resolve_pid(peer_pid)}")
`.trim();

function formatTrustedProvidersArg(
  entries: ReadonlyArray<TrustedSharedProvider> | undefined,
): string {
  if (!entries || entries.length === 0) return "";
  const encoded: string[] = [];
  for (const entry of entries) {
    if (
      Number.isInteger(entry.pid) &&
      entry.pid > 1 &&
      typeof entry.startTime === "string" &&
      /^\d+$/.test(entry.startTime)
    ) {
      encoded.push(`${entry.pid}:${entry.startTime}`);
    }
  }
  return encoded.join(",");
}

export function defaultResolvePeerThreadId(
  socket: NodeNet.Socket,
  platform: NodeJS.Platform,
  trustedSharedProviders?: ReadonlyArray<TrustedSharedProvider>,
): Promise<PeerThreadResolution> {
  if (platform !== "linux" && platform !== "darwin") {
    return Promise.resolve({
      verified: false,
      error: "cannot verify caller thread ownership on this platform",
    });
  }
  const fd = (socket as unknown as { readonly _handle?: { readonly fd?: number } })._handle?.fd;
  if (typeof fd !== "number" || !Number.isInteger(fd) || fd < 0) {
    return Promise.resolve({ verified: false, error: "cannot inspect client socket descriptor" });
  }
  let probeScript: string;
  let probeFirstArg: string;
  if (platform === "linux") {
    try {
      const link = NodeFS.readlinkSync(`/proc/self/fd/${fd}`);
      const match = /^socket:\[(\d+)\]$/.exec(link);
      if (!match?.[1]) {
        return Promise.resolve({ verified: false, error: "cannot inspect client socket inode" });
      }
      probeScript = LINUX_PEER_THREAD_PY;
      probeFirstArg = match[1];
    } catch {
      return Promise.resolve({ verified: false, error: "cannot inspect client socket inode" });
    }
  } else {
    probeScript = DARWIN_PEER_THREAD_PY;
    probeFirstArg = String(fd);
  }
  const pythonBin = NodeFS.existsSync("/usr/bin/python3") ? "/usr/bin/python3" : "python3";
  const trustedArg = formatTrustedProvidersArg(trustedSharedProviders);
  const launchersArg = [...ProcessLauncher.activeLauncherPids()].join(",");
  return runServerProcess(
    pythonBin,
    ["-I", "-c", probeScript, probeFirstArg, String(process.pid), trustedArg, launchersArg],
    { timeoutMs: 2_000, maxStdoutBytes: 4096, maxStderrBytes: 4096, failOnStdoutOverflow: true },
  ).then((res) => {
    if (res.timedOut || res.outputExceeded || res.error !== undefined || res.exitCode !== 0) {
      return { verified: false, error: "cannot verify caller thread ownership" };
    }
    const line = res.stdout.trim();
    if (!line.startsWith("OK:")) {
      return { verified: false, error: "cannot verify caller thread ownership" };
    }
    const rest = line.slice(3);
    const sep = rest.indexOf(":");
    if (sep === -1) {
      return { verified: false, error: "cannot verify caller thread ownership" };
    }
    const peerPid = Number.parseInt(rest.slice(0, sep), 10);
    const threadId = sanitizeText(rest.slice(sep + 1), 128);
    return {
      verified: true,
      threadId,
      ...(Number.isInteger(peerPid) && peerPid > 0 ? { peerPid } : {}),
    };
  });
}
