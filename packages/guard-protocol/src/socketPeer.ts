// oxlint-disable effecttsgo/node-builtin-import -- Owner-only socket directory and Linux peer verification for GuardGrantBroker clients.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const PROC_NET_UNIX_RE = /^\s*\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+(\S+)\s+(\d+)\s+(.*)$/;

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

export function verifyLinuxSocketPeer(
  sockPath: string,
  uid: number,
  expectedStat: NodeFS.Stats,
): boolean {
  if (!NodeFS.existsSync("/proc/net/unix")) return true;
  const serverPid = readTrustedServerPid(uid);
  if (serverPid === null) return false;

  // Reject any server PID running inside an agent cgroup.
  try {
    const cg = NodeFS.readFileSync(`/proc/${serverPid}/cgroup`, "utf8");
    if (cg.includes("app-t3code-agents") || cg.includes("t3code-")) {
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
