export const DARWIN_PEER_THREAD_PY = `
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
DARWIN_SIP_SHELLS = ("/bin/sh", "/bin/bash", "/bin/dash", "/bin/zsh")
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

def is_darwin_sip_shell(p):
    exe = read_pidpath(p)
    if exe not in DARWIN_SIP_SHELLS:
        return False
    try:
        st = os.stat(exe)
    except OSError:
        return False
    if st.st_uid != 0 or (st.st_mode & 0o002) != 0:
        return False
    _argv, env = read_procargs2(p)
    return len(env) == 0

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
        idx = top - 1
        hops = 0
        while idx > 0 and hops < 2 and is_darwin_sip_shell(chain[idx]):
            idx -= 1
            hops += 1
        return env_tid(chain[idx])
    return ""

peer_pid = pids[0]
print(f"OK:{peer_pid}:{resolve_pid(peer_pid)}")
`.trim();
