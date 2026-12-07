// Builds symlink-safe, atomic remote Python commands and parses status markers for exceptions.json sync.
import { shellSingleQuote } from "@t3tools/ssh/command";

export const MAX_EXCEPTIONS_BYTES = 512 * 1024;
export const EXCEPTIONS_SYNC_STATUS_PREFIX = "MARSCODE_EXCEPTIONS_SYNC=";
export const EXCEPTIONS_REMOTE_REFUSED_EXITS: ReadonlySet<number> = new Set([42, 43]);

const REMOTE_WRITE_PY = [
  "import hashlib, json, os, secrets, stat, sys",
  "expected_sha = sys.argv[1]",
  "mode = ((int(sys.argv[2], 8) & 0o644) | 0o600) & 0o644",
  `max_bytes = ${MAX_EXCEPTIONS_BYTES}`,
  'home = os.path.expanduser("~")',
  'local_dir = os.path.join(home, ".local")',
  'lib_dir = os.path.join(local_dir, "lib")',
  'target = os.path.join(lib_dir, "exceptions.json")',
  "def ensure_real_dir(d):",
  "    try:",
  "        st = os.lstat(d)",
  "    except FileNotFoundError:",
  "        try:",
  "            os.mkdir(d, 0o755)",
  "            return",
  "        except FileExistsError:",
  "            st = os.lstat(d)",
  "    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):",
  '        sys.stderr.write(f"refused: {d} is a symlink or not a directory\\n")',
  "        sys.exit(42)",
  "for d in (local_dir, lib_dir):",
  "    ensure_real_dir(d)",
  "data = sys.stdin.buffer.read(max_bytes + 1)",
  "if len(data) == 0 or len(data) > max_bytes:",
  '    sys.stderr.write("refused: exceptions payload empty or oversized\\n")',
  "    sys.exit(43)",
  "actual_sha = hashlib.sha256(data).hexdigest()",
  "if actual_sha != expected_sha:",
  '    sys.stderr.write(f"refused: sha256 mismatch ({actual_sha} != {expected_sha})\\n")',
  "    sys.exit(43)",
  "try:",
  '    parsed = json.loads(data.decode("utf-8"))',
  "except Exception as exc:",
  '    sys.stderr.write(f"refused: invalid JSON ({exc})\\n")',
  "    sys.exit(43)",
  "if not isinstance(parsed, dict):",
  '    sys.stderr.write("refused: exceptions JSON must be an object\\n")',
  "    sys.exit(43)",
  "try:",
  "    st = os.lstat(target)",
  "except FileNotFoundError:",
  "    st = None",
  "else:",
  "    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):",
  '        sys.stderr.write(f"refused: {target} is a symlink or non-regular file\\n")',
  "        sys.exit(42)",
  "    if stat.S_IMODE(st.st_mode) == mode and st.st_size == len(data):",
  '        rflags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)',
  "        rfd = os.open(target, rflags)",
  "        try:",
  "            chunks = []",
  "            total = 0",
  "            while total <= max_bytes:",
  "                chunk = os.read(rfd, 65536)",
  "                if not chunk:",
  "                    break",
  "                chunks.append(chunk)",
  "                total += len(chunk)",
  '            existing = b"".join(chunks)',
  "        finally:",
  "            os.close(rfd)",
  "        if hashlib.sha256(existing).hexdigest() == expected_sha:",
  `            print("${EXCEPTIONS_SYNC_STATUS_PREFIX}unchanged")`,
  "            sys.exit(0)",
  'tmp = os.path.join(lib_dir, f".exceptions.json.{os.getpid()}.{secrets.token_hex(6)}.tmp")',
  'wflags = os.O_CREAT | os.O_EXCL | os.O_WRONLY | getattr(os, "O_NOFOLLOW", 0)',
  "wfd = os.open(tmp, wflags, mode)",
  "try:",
  "    view = memoryview(data)",
  "    written = 0",
  "    while written < len(view):",
  "        written += os.write(wfd, view[written:])",
  "    os.fchmod(wfd, mode)",
  "    os.fsync(wfd)",
  "finally:",
  "    os.close(wfd)",
  "try:",
  "    try:",
  "        st2 = os.lstat(target)",
  "    except FileNotFoundError:",
  "        pass",
  "    else:",
  "        if stat.S_ISLNK(st2.st_mode) or not stat.S_ISREG(st2.st_mode):",
  '            sys.stderr.write(f"refused: {target} became a symlink or non-regular file\\n")',
  "            sys.exit(42)",
  "    os.replace(tmp, target)",
  "    tmp = None",
  "finally:",
  "    if tmp is not None:",
  "        try:",
  "            os.unlink(tmp)",
  "        except OSError:",
  "            pass",
  `print("${EXCEPTIONS_SYNC_STATUS_PREFIX}synced")`,
].join("\n");

const REMOTE_REMOVE_PY = [
  "import os, stat, sys",
  'home = os.path.expanduser("~")',
  'local_dir = os.path.join(home, ".local")',
  'lib_dir = os.path.join(local_dir, "lib")',
  'target = os.path.join(lib_dir, "exceptions.json")',
  "for d in (local_dir, lib_dir):",
  "    try:",
  "        st = os.lstat(d)",
  "    except FileNotFoundError:",
  `        print("${EXCEPTIONS_SYNC_STATUS_PREFIX}unchanged")`,
  "        sys.exit(0)",
  "    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):",
  '        sys.stderr.write(f"refused: {d} is a symlink or not a directory\\n")',
  "        sys.exit(42)",
  "try:",
  "    st = os.lstat(target)",
  "except FileNotFoundError:",
  `    print("${EXCEPTIONS_SYNC_STATUS_PREFIX}unchanged")`,
  "    sys.exit(0)",
  "if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):",
  '    sys.stderr.write(f"refused: {target} is a symlink or non-regular file\\n")',
  "    sys.exit(42)",
  "os.unlink(target)",
  `print("${EXCEPTIONS_SYNC_STATUS_PREFIX}removed")`,
].join("\n");

export function buildRemoteWriteExceptionsCommand(sha256: string, modeOctal: string): string {
  return `python3 -c ${shellSingleQuote(REMOTE_WRITE_PY)} ${shellSingleQuote(sha256)} ${shellSingleQuote(modeOctal)}`;
}

export function buildRemoteRemoveExceptionsCommand(): string {
  return `python3 -c ${shellSingleQuote(REMOTE_REMOVE_PY)}`;
}

export function parseRemoteExceptionsSyncStatus(
  stdout: string,
): "synced" | "unchanged" | "removed" | null {
  const lines = stdout.split(/\r?\n/).map((line) => line.trim());
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    if (!line.startsWith(EXCEPTIONS_SYNC_STATUS_PREFIX)) continue;
    const status = line.slice(EXCEPTIONS_SYNC_STATUS_PREFIX.length);
    if (status === "synced" || status === "unchanged" || status === "removed") {
      return status;
    }
  }
  return null;
}
