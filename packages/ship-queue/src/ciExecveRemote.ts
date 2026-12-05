// @effect-diagnostics nodeBuiltinImport:off - Remote Linux non-hanging strace supervisor and remote dpkg/ldd observed-deps extractor.
import { shellSingleQuote } from "@t3tools/ssh/command";

import type { CiToolEntry } from "./ciHosts.ts";
import {
  buildCatalogObservedLookup,
  isSafeAptPackageName,
  type RawObservedTracePayload,
} from "./ciObservedDeps.ts";
import { trackedCatalogToolchain } from "./ciPathConfinement.ts";

const TRACE_FILE_NAME_RE = /^[A-Za-z0-9._-]+$/;

/** Pipe-sentinel `strace --seccomp-bpf -f -qq -s 0 -I 1` supervisor (0600 trace, redacts argv, detaches on root exit). */
export const STRACE_SUPERVISOR_PY = `import os, select, signal, subprocess, sys
strace_bin, trace_file = sys.argv[1], sys.argv[2]
cmd = sys.argv[3:]
fd = os.open(trace_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
os.close(fd)
r_fd, w_fd = os.pipe()
if r_fd == 9:
    r_fd = os.dup(r_fd)
    os.close(9)
if w_fd != 9:
    os.dup2(w_fd, 9)
    os.close(w_fd)
os.set_inheritable(9, True)
sh_wrapper = '"$@" 9>&-; _rc=$?; printf "%s\\\\n" "$_rc" >&9; exec 9>&-; exit "$_rc"'
p = subprocess.Popen(
    [
        strace_bin, "--seccomp-bpf", "-f", "-qq", "-s", "0", "-I", "1",
        "-e", "signal=none", "-e", "status=successful", "-e", "trace=execve,execveat",
        "-o", trace_file, "--",
        "/bin/sh", "-c", sh_wrapper, "--", *cmd,
    ],
    pass_fds=(9,),
)
os.close(9)
def _fwd(signum, _frame):
    try:
        p.send_signal(signum)
    except OSError:
        pass
signal.signal(signal.SIGTERM, _fwd)
signal.signal(signal.SIGINT, _fwd)
data = b""
while True:
    try:
        ready, _, _ = select.select([r_fd], [], [], 0.2)
    except InterruptedError:
        continue
    if ready:
        try:
            chunk = os.read(r_fd, 64)
        except InterruptedError:
            continue
        if not chunk:
            break
        data += chunk
        if b"\\n" in data:
            break
    elif p.poll() is not None:
        break
os.close(r_fd)
line = data.split(b"\\n", 1)[0].strip()
if line.isdigit():
    rc = int(line)
    if p.poll() is None:
        p.terminate()
        try:
            p.wait(timeout=0.5)
        except subprocess.TimeoutExpired:
            p.kill()
            p.wait()
    sys.exit(rc)
rc = p.wait()
sys.exit(128 + (-rc) if rc < 0 else rc)
`;

/** Emits a bash snippet that passively wraps `sq_cmd` with the non-hanging strace supervisor on remote Linux hosts. */
export function buildRemoteExecveTraceWrapperLine(traceFileName: string): string {
  if (!TRACE_FILE_NAME_RE.test(traceFileName)) {
    throw new Error(`unsafe remote trace filename: ${JSON.stringify(traceFileName)}`);
  }
  return `if [ "\${SHIP_QUEUE_CAPTURE_DEPS:-1}" != 0 ] && [ -x /usr/bin/python3 ] && [ -x /usr/bin/strace ] && /usr/bin/strace --seccomp-bpf -f -qq -s 0 -I 1 -e signal=none -e status=successful -e trace=execve,execveat -o /dev/null -- /bin/true >/dev/null 2>&1; then rm -f "$sq_g/${traceFileName}"; sq_sup=${shellSingleQuote(STRACE_SUPERVISOR_PY)}; sq_cmd=(/usr/bin/python3 -c "$sq_sup" /usr/bin/strace "$sq_g/${traceFileName}" "\${sq_cmd[@]}"); fi`;
}

const REMOTE_OBSERVED_DEPS_PY = `import glob, json, os, re, subprocess, sys
wt = os.path.realpath(sys.argv[1])
home = os.path.expanduser("~")
catalog_bins = set(json.loads(sys.argv[2]))
trace_files = sorted(glob.glob(sys.argv[3]))
if not trace_files:
    sys.exit(0)
exec_re = re.compile(r'\\bexecve\\("((?:[^"\\\\]|\\\\.)+)"')
execat_re = re.compile(r'\\bexecveat\\([^,]+,\\s*"((?:[^"\\\\]|\\\\.)+)"')
triplet_re = re.compile(r'^(?:aarch64|x86_64|arm|i386|i686|riscv64|powerpc64le|s390x)-linux-gnu(?:eabi(?:hf)?)?-(.+)$')
ver_re = re.compile(r'^(gcc|g\\+\\+|cpp|clang|clang\\+\\+)-[0-9]+$')
ignored_pref = ("/tmp/", "/proc/", "/sys/", "/dev/", "/run/", "/etc/", "/usr/libexec/cerno-real/")
ignored_bins = {"strace", "cerno", "marscode-host-guard"}
internal_dirs = (
    (re.compile(r'^/usr/(?:libexec|lib)/gcc/'), "cc"),
    (re.compile(r'^/usr/lib/llvm-[0-9]+/'), "clang"),
    (re.compile(r'^/usr/lib/go(?:-[0-9.]+)?/'), "go"),
    (re.compile(r'^/usr/lib/git-core/'), "git"),
    (re.compile(r'^/usr/lib/openssh/'), "git"),
    (re.compile(r'^/usr/lib/postgresql/'), "postgres"),
    (re.compile(r'^/usr/lib/jvm/'), "java"),
    (re.compile(r'^/usr/(?:libexec|lib)/docker/'), "docker"),
    (re.compile(r'^/usr/lib/gnupg/'), "gpg"),
)
managed_pref = (
    os.path.join(home, ".local/share/ship-queue-ci/"),
    os.path.join(home, ".local/bin/"),
    os.path.join(home, ".cargo/bin/"),
    os.path.join(home, ".vite-plus/"),
    "/usr/local/bin/",
)
def norm_bin(b):
    s = triplet_re.sub(r'\\1', b)
    m = ver_re.match(s)
    return m.group(1) if m else s
raw = set()
for tf in trace_files:
    try:
        with open(tf, "r", errors="replace") as f:
            for line in f:
                m = exec_re.search(line) or execat_re.search(line)
                if m and m.group(1).startswith("/"):
                    raw.add(m.group(1))
    except OSError:
        pass
exec_bins = set()
exec_sys_paths = set()
def consider(p):
    if p == wt or p.startswith(wt + "/") or any(p.startswith(x) for x in ignored_pref):
        return True
    b = os.path.basename(p)
    if b in ignored_bins:
        return True
    for r, bin_alias in internal_dirs:
        if r.match(p):
            exec_bins.add(bin_alias)
            return True
    if b in catalog_bins or norm_bin(b) in catalog_bins:
        exec_bins.add(b)
        return True
    if any(p.startswith(x) for x in managed_pref):
        exec_bins.add(b)
        return True
    return False
for p in raw:
    h1 = consider(p)
    real = os.path.realpath(p)
    h2 = consider(real) if real != p else h1
    if h1 or h2:
        continue
    if real.startswith(("/usr/", "/lib/", "/bin/", "/sbin/")):
        exec_sys_paths.add((p, real))
apt_pkgs = []
if exec_sys_paths:
    def variants(paths):
        cands = set()
        for p in paths:
            cands.add(p)
            if p.startswith(("/usr/bin/", "/usr/lib/", "/usr/sbin/")):
                cands.add(p[4:])
            elif p.startswith(("/bin/", "/lib/", "/sbin/")):
                cands.add("/usr" + p)
        return sorted(cands)
    def dpkg_search(paths):
        found = {}
        cands = variants(paths)
        for i in range(0, len(cands), 400):
            r = subprocess.run(["/usr/bin/dpkg-query", "-S", *cands[i:i+400]], capture_output=True, text=True, timeout=15)
            for l in (r.stdout or "").splitlines():
                if ": " in l and not l.startswith(("diversion ", "local diversion ")):
                    lhs, rhs = l.split(": ", 1)
                    pkgs = [pt.strip().split(":")[0] for pt in lhs.split(",") if re.match(r'^[a-z0-9][a-z0-9+.-]{1,127}$', pt.strip().split(":")[0])]
                    if pkgs:
                        found.setdefault(rhs.strip(), set()).update(pkgs)
        return found
    try:
        m = subprocess.run(["/usr/bin/dpkg-query", "-W", "-f=\${Package}\\t\${Essential}\\t\${Priority}\\t\${Pre-Depends}, \${Depends}\\n"], capture_output=True, text=True, timeout=15)
        if m.returncode == 0:
            roots, deps = set(), {}
            for l in m.stdout.splitlines():
                if not l:
                    continue
                parts = l.split("\\t")
                pkg = parts[0]
                if (len(parts) > 1 and parts[1] == "yes") or (len(parts) > 2 and parts[2] == "required"):
                    roots.add(pkg)
                ds = set()
                for g in (parts[3] if len(parts) > 3 else "").split(","):
                    for a in g.split("|"):
                        nm = re.split(r'[\\s(:]', a.strip())[0]
                        if nm:
                            ds.add(nm)
                deps[pkg] = ds
            base, stk = set(roots), list(roots)
            while stk:
                c = stk.pop()
                for d in deps.get(c, ()):
                    if d not in base:
                        base.add(d)
                        stk.append(d)
            # Filter OS base executables BEFORE calling ldd.
            exec_hits = dpkg_search({x for pair in exec_sys_paths for x in pair})
            raw_pkgs = set()
            lib_paths = set()
            for orig, real in exec_sys_paths:
                pkgs = set()
                for cand in variants({orig, real}):
                    pkgs.update(exec_hits.get(cand, ()))
                non_base_exec = {p for p in pkgs if p not in base}
                if not non_base_exec:
                    continue
                raw_pkgs.update(non_base_exec)
                try:
                    out = subprocess.run(["/usr/bin/ldd", real], capture_output=True, text=True, timeout=3)
                    if out.returncode == 0:
                        for l in out.stdout.splitlines():
                            lm = re.search(r'=>\\s+(/\\S+)', l) or re.match(r'^\\s+(/\\S+)', l)
                            if lm and lm.group(1).startswith(("/usr/", "/lib/")):
                                lib_paths.add(lm.group(1))
                                rl = os.path.realpath(lm.group(1))
                                if rl.startswith(("/usr/", "/lib/")):
                                    lib_paths.add(rl)
                except Exception:
                    pass
            if lib_paths:
                for pkgs in dpkg_search(lib_paths).values():
                    raw_pkgs.update(p for p in pkgs if p not in base)
            non_base = sorted(raw_pkgs)
            covered = set()
            for p in non_base:
                seen, q = set(), list(deps.get(p, ()))
                while q:
                    c = q.pop()
                    if c in seen:
                        continue
                    seen.add(c)
                    q.extend(d for d in deps.get(c, ()) if d not in seen)
                for o in non_base:
                    if o != p and o in seen:
                        covered.add(o)
            apt_pkgs = [p for p in non_base if p not in covered]
    except Exception:
        pass
print("OBS_DEPS " + json.dumps({"execBins": sorted(exec_bins), "aptPackages": apt_pkgs}))
`;

/** Builds the best-effort remote script that runs `/usr/bin/python3` under a clean system `PATH`. */
export function buildRemoteObservedDepsScript(input: {
  readonly worktree: string;
  readonly toolchain?: Readonly<Record<string, CiToolEntry>> | undefined;
}): string {
  const lookup = buildCatalogObservedLookup(input.toolchain ?? trackedCatalogToolchain());
  const binsJson = JSON.stringify([...lookup.allCatalogBins].toSorted());
  return [
    "export PATH=/usr/sbin:/usr/bin:/sbin:/bin",
    `cd ${shellSingleQuote(input.worktree)} || exit 0`,
    `sq_g=$(/usr/bin/git rev-parse --absolute-git-dir 2>/dev/null || git rev-parse --absolute-git-dir) || exit 0`,
    `[ -x /usr/bin/python3 ] && /usr/bin/python3 -c ${shellSingleQuote(REMOTE_OBSERVED_DEPS_PY)} ${shellSingleQuote(input.worktree)} ${shellSingleQuote(binsJson)} "$sq_g/ship-queue-execve-*.trace" 2>/dev/null || true`,
    `rm -f "$sq_g"/ship-queue-execve-*.trace 2>/dev/null || true`,
  ].join("\n");
}

/** Parses the `OBS_DEPS {...}` line emitted by `buildRemoteObservedDepsScript`. */
export function parseRemoteObservedDepsOutput(stdout: string): RawObservedTracePayload | null {
  const line = stdout
    .split(/\r?\n/)
    .toReversed()
    .find((l) => l.startsWith("OBS_DEPS "));
  if (!line) return null;
  try {
    const parsed = JSON.parse(line.slice("OBS_DEPS ".length)) as Record<string, unknown>;
    const execBins = Array.isArray(parsed.execBins)
      ? parsed.execBins.filter((v): v is string => typeof v === "string")
      : [];
    const aptPackages = Array.isArray(parsed.aptPackages)
      ? parsed.aptPackages.filter(
          (v): v is string => typeof v === "string" && isSafeAptPackageName(v),
        )
      : [];
    return { execBins, aptPackages };
  } catch {
    return null;
  }
}
