// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Owner-only Unix socket path & liveness probing for GuardGrantBroker.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { defaultGuardSocketPath } from "@t3tools/guard-protocol/socket-peer";

import { readRegularFileRange } from "./GuardAuditFiles.ts";

export { defaultGuardSocketPath };

const SOCKET_PROBE_TIMEOUT_MS = 300;

export function canonicalCwd(cwd: string): string {
  if (!cwd) return "";
  try {
    return NodeFS.realpathSync(cwd);
  } catch {
    return NodePath.resolve(cwd);
  }
}

export function isPathWithin(childPath: string, rootPath: string): boolean {
  if (!childPath || !rootPath) return false;
  const rel = NodePath.relative(rootPath, childPath);
  return rel === "" || (!rel.startsWith("..") && !NodePath.isAbsolute(rel));
}

function expandHomePrefix(val: string, home: string): string {
  return val.startsWith("~/") ? NodePath.join(home, val.slice(2)) : val;
}

export function resolveConfiguredStateDir(): string {
  const home = NodeOS.homedir();
  const defaultDir = NodePath.join(home, ".local", "state", "host-guards");
  const jsonPath = NodePath.join(home, ".local", "lib", "marscode", "host-guards.json");
  const jsonDoc = readRegularFileRange(jsonPath, 64 * 1024, "head");
  if (jsonDoc) {
    try {
      const parsed = JSON.parse(jsonDoc.text) as unknown;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        if (typeof rec.stateDir === "string" && rec.stateDir.trim()) {
          return expandHomePrefix(rec.stateDir.trim(), home);
        }
        return defaultDir;
      }
    } catch {
      // Fall through to legacy host-guards.conf and default path.
    }
  }
  const confPath = NodePath.join(home, ".local", "lib", "host-guards.conf");
  const conf = readRegularFileRange(confPath, 16 * 1024, "head");
  if (conf) {
    for (const rawLine of conf.text.split("\n")) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq === -1) continue;
      const key = line.slice(0, eq).trim();
      const val = line.slice(eq + 1).trim();
      if (key === "state_dir" && val) {
        return expandHomePrefix(val, home);
      }
    }
  }
  if (NodeFS.existsSync(defaultDir)) return defaultDir;
  const xdgState = process.env.XDG_STATE_HOME?.trim();
  if (xdgState) return NodePath.join(xdgState, "host-guards");
  return defaultDir;
}

export function ensurePrivateParentDir(socketPath: string): void {
  const dir = NodePath.dirname(socketPath);
  NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = NodeFS.lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Guard socket parent is not a regular directory: ${dir}`);
  }
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw new Error(`Guard socket parent is not owned by current user: ${dir}`);
  }
  if ((stat.mode & 0o077) !== 0) {
    if (dir === "/tmp" || dir === "/var/tmp" || dir === "/private/tmp") {
      throw new Error(`Refusing to bind guard socket directly in shared directory: ${dir}`);
    }
    NodeFS.chmodSync(dir, 0o700);
    const after = NodeFS.lstatSync(dir);
    if ((after.mode & 0o077) !== 0) {
      throw new Error(`Guard socket parent permissions are too open: ${dir}`);
    }
  }
}

function probeSocketAlive(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (alive: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      conn.destroy();
      resolve(alive);
    };
    const conn = NodeNet.createConnection({ path: socketPath });
    const timer = setTimeout(() => done(false), SOCKET_PROBE_TIMEOUT_MS);
    conn.once("connect", () => done(true));
    conn.once("error", () => done(false));
  });
}

export async function removeStaleGuardSocket(
  socketPath: string,
  isAborted: () => boolean,
): Promise<void> {
  try {
    const existing = NodeFS.lstatSync(socketPath);
    if (!existing.isSocket()) {
      throw new Error(`Refusing to replace non-socket path at ${socketPath}`);
    }
    const alive = await probeSocketAlive(socketPath);
    if (alive) {
      throw new Error(`Guard socket ${socketPath} is already owned by a live broker`);
    }
    if (isAborted()) return;
    const recheck = NodeFS.lstatSync(socketPath);
    if (recheck.isSocket() && recheck.dev === existing.dev && recheck.ino === existing.ino) {
      NodeFS.unlinkSync(socketPath);
    } else {
      throw new Error(`Guard socket ${socketPath} was replaced during startup`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }
}

export function unlinkOwnedGuardSocket(
  socketPath: string,
  owned: { readonly dev: number; readonly ino: number } | null,
): void {
  if (!owned) return;
  try {
    const st = NodeFS.lstatSync(socketPath);
    if (st.isSocket() && st.dev === owned.dev && st.ino === owned.ino) {
      NodeFS.unlinkSync(socketPath);
    }
  } catch {
    // ignore
  }
}

export async function bindGuardUnixServer(
  socketPath: string,
  maxConnections: number,
  onConnection: (socket: NodeNet.Socket) => void,
): Promise<{
  readonly server: NodeNet.Server;
  readonly boundStat: { readonly dev: number; readonly ino: number } | null;
}> {
  const server = NodeNet.createServer(onConnection);
  server.maxConnections = maxConnections;
  let boundStat: { readonly dev: number; readonly ino: number } | null = null;
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.removeListener("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      try {
        NodeFS.chmodSync(socketPath, 0o600);
        const st = NodeFS.lstatSync(socketPath);
        boundStat = { dev: st.dev, ino: st.ino };
      } catch {
        // best-effort; parent dir is 0700
      }
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(socketPath);
  });
  return { server, boundStat };
}
