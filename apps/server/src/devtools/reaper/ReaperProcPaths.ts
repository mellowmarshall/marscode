// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Reads /proc (Linux) or lsof (macOS) for the paths live processes hold.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

const LSOF_TIMEOUT_MS = 60_000;
const DELETED_SUFFIX = " (deleted)";
const PROC_SCAN_CONCURRENCY = 24;
const DEFAULT_READ_ONLY_CACHE_TTL_MS = 3_000;

export interface ProcPathScan {
  /** Real paths of every cwd, open file and bound unix socket (plus executables and mappings when asked). */
  readonly paths: ReadonlySet<string>;
  /** Processes other than this one that gave at least one path; 0 means the scan saw nothing. */
  readonly otherProcesses: number;
}

export interface ProcPathScanOptions {
  readonly uid: number;
  readonly platform: NodeJS.Platform;
  /** Executables and mapped files of every readable process (the Cargo in-use check needs them). */
  readonly includeMappings?: boolean;
  readonly procRoot?: string;
}

const stripDeleted = (target: string) =>
  target.endsWith(DELETED_SUFFIX) ? target.slice(0, -DELETED_SUFFIX.length) : target;

async function realOrRaw(target: string): Promise<string> {
  try {
    return await NodeFSP.realpath(target);
  } catch {
    return target;
  }
}

/**
 * Bound unix socket paths in one /proc net/unix file; null when it cannot be read.
 * A listening socket shows in /proc/<pid>/fd only as socket:[inode], so without this a
 * long-running app's socket directory (Chrome's SingletonSocket) looks stale and is deleted.
 */
async function readNetUnixSockets(netUnixPath: string): Promise<Set<string> | null> {
  let text: string;
  try {
    text = await NodeFSP.readFile(netUnixPath, "utf8");
  } catch {
    return null;
  }
  const rawPaths = new Set<string>();
  for (const line of text.split("\n").slice(1)) {
    const fields = line.trim().split(/\s+/);
    const socketPath = fields.length >= 8 ? fields.slice(7).join(" ") : "";
    if (socketPath.startsWith("/")) rawPaths.add(socketPath);
  }
  const out = new Set<string>();
  await Promise.all(
    Array.from(rawPaths, async (socketPath) => {
      out.add(await realOrRaw(socketPath));
    }),
  );
  return out;
}

async function readProcUid(procDir: string): Promise<number | null> {
  try {
    const status = await NodeFSP.readFile(NodePath.join(procDir, "status"), "utf8");
    const match = /^Uid:\s+(\d+)/m.exec(status);
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

async function procMatchesUid(
  procDir: string,
  uid: number,
  isRealProcfs: boolean,
): Promise<boolean> {
  if (isRealProcfs) {
    const st = await NodeFSP.stat(procDir).catch(() => null);
    if (st === null) return false;
    return st.uid === uid;
  }
  return (await readProcUid(procDir)) === uid;
}

async function readLinkOrNull(target: string): Promise<string | null> {
  try {
    return await NodeFSP.readlink(target);
  } catch {
    return null;
  }
}

async function readOwnedProcPaths(procDir: string, add: (p: string) => void): Promise<void> {
  const [cwd, fds] = await Promise.all([
    readLinkOrNull(NodePath.join(procDir, "cwd")),
    NodeFSP.readdir(NodePath.join(procDir, "fd")).catch(() => [] as string[]),
  ]);
  if (cwd?.startsWith("/")) add(stripDeleted(cwd));
  if (fds.length === 0) return;
  await Promise.all(
    fds.map(async (fd) => {
      const target = await readLinkOrNull(NodePath.join(procDir, "fd", fd));
      if (target?.startsWith("/")) add(stripDeleted(target));
    }),
  );
}

async function readMappedPaths(procDir: string, add: (p: string) => void): Promise<void> {
  const [exe, maps] = await Promise.all([
    readLinkOrNull(NodePath.join(procDir, "exe")),
    NodeFSP.readFile(NodePath.join(procDir, "maps"), "utf8").catch(() => null),
  ]);
  if (exe?.startsWith("/")) add(stripDeleted(exe));
  if (maps === null) return;
  for (const line of maps.split("\n")) {
    const index = line.indexOf("/");
    if (index > 0) add(stripDeleted(line.slice(index)));
  }
}

async function scanLinux(options: ProcPathScanOptions): Promise<ProcPathScan | null> {
  const procRoot = options.procRoot ?? "/proc";
  const isRealProcfs = procRoot === "/proc";
  const paths = new Set<string>();
  const doneNamespaces = new Set<string>();
  const [own, selfNs, entries] = await Promise.all([
    readNetUnixSockets(NodePath.join(procRoot, "net", "unix")),
    readLinkOrNull(NodePath.join(procRoot, "self", "ns", "net")),
    NodeFSP.readdir(procRoot).catch(() => null),
  ]);
  if (entries === null) return null;
  if (own !== null) {
    for (const socketPath of own) paths.add(socketPath);
    if (selfNs !== null) doneNamespaces.add(selfNs);
  }
  const pids = entries.filter((name) => /^\d+$/.test(name));
  let otherProcesses = 0;
  let cursor = 0;
  const worker = async () => {
    while (cursor < pids.length) {
      const name = pids[cursor]!;
      cursor += 1;
      const procDir = NodePath.join(procRoot, name);
      let got = 0;
      const add = (p: string) => {
        got += 1;
        paths.add(p);
      };
      if (await procMatchesUid(procDir, options.uid, isRealProcfs)) {
        const [, ns] = await Promise.all([
          readOwnedProcPaths(procDir, add),
          readLinkOrNull(NodePath.join(procDir, "ns", "net")),
        ]);
        // A sandbox with its own network namespace still sees desktop sockets this way.
        if (ns !== null && !doneNamespaces.has(ns)) {
          doneNamespaces.add(ns);
          const sockets = await readNetUnixSockets(NodePath.join(procDir, "net", "unix"));
          if (sockets !== null) {
            for (const socketPath of sockets) add(socketPath);
          } else {
            doneNamespaces.delete(ns);
          }
        }
      }
      if (options.includeMappings === true) await readMappedPaths(procDir, add);
      if (got > 0 && Number(name) !== process.pid) otherProcesses += 1;
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(PROC_SCAN_CONCURRENCY, pids.length) }, () => worker()),
  );
  return { paths, otherProcesses };
}

function runLsof(uid: number): Promise<string | null> {
  return new Promise((resolve) => {
    NodeChildProcess.execFile(
      "lsof",
      ["-n", "-P", "-u", String(uid), "-Fpn"],
      {
        timeout: LSOF_TIMEOUT_MS,
        maxBuffer: 256 * 1024 * 1024,
        env: { ...process.env, LC_ALL: "C" },
      },
      // A timeout or a failed run is no scan: partial output would leave live paths unprotected.
      (error, stdout) => resolve(error ? null : stdout),
    );
  });
}

async function scanLsof(options: ProcPathScanOptions): Promise<ProcPathScan | null> {
  const output = await runLsof(options.uid);
  if (output === null) return null;
  const paths = new Set<string>();
  const counted = new Set<number>();
  let pid: number | null = null;
  for (const line of output.split("\n")) {
    if (line.startsWith("p") && /^\d+$/.test(line.slice(1))) {
      pid = Number(line.slice(1));
    } else if (line.startsWith("n/")) {
      paths.add(await realOrRaw(line.slice(1)));
      if (pid !== null && pid !== process.pid) counted.add(pid);
    }
  }
  return { paths, otherProcesses: counted.size };
}

/** The live paths, or null when the scan failed: then nothing may be removed. */
export function scanProcessPaths(options: ProcPathScanOptions): Promise<ProcPathScan | null> {
  if (options.platform === "linux") return scanLinux(options);
  if (options.platform === "darwin") return scanLsof(options);
  return Promise.resolve(null);
}

interface CachedProcScan {
  readonly atMs: number;
  readonly scan: ProcPathScan;
}

const readOnlyScanCache = new Map<string, CachedProcScan>();
const readOnlyScanInFlight = new Map<string, Promise<ProcPathScan | null>>();

function procScanCacheKey(options: ProcPathScanOptions): string {
  return `${options.platform}\0${options.uid}\0${options.includeMappings === true ? 1 : 0}\0${options.procRoot ?? ""}`;
}

/**
 * Short-TTL + in-flight-deduplicated live-process scan for read-only UI endpoints (`status` and
 * proposal dry-run previews). Destructive sweeps must always call `scanProcessPaths` directly.
 */
export function scanProcessPathsCached(
  options: ProcPathScanOptions,
  ttlMs: number = DEFAULT_READ_ONLY_CACHE_TTL_MS,
): Promise<ProcPathScan | null> {
  const key = procScanCacheKey(options);
  const nowMs = Date.now();
  const cached = readOnlyScanCache.get(key);
  if (cached !== undefined && nowMs - cached.atMs < ttlMs) {
    return Promise.resolve(cached.scan);
  }
  const existing = readOnlyScanInFlight.get(key);
  if (existing !== undefined) return existing;
  const promise = scanProcessPaths(options)
    .then((scan) => {
      if (trustedScan(scan)) {
        readOnlyScanCache.set(key, { atMs: Date.now(), scan });
      }
      return scan;
    })
    .finally(() => {
      readOnlyScanInFlight.delete(key);
    });
  readOnlyScanInFlight.set(key, promise);
  return promise;
}

/**
 * A scan a destructive step may trust: it succeeded and read at least one process other than
 * this one. A blind scan would show every path as unused.
 */
export function trustedScan(scan: ProcPathScan | null): scan is ProcPathScan {
  return scan !== null && scan.otherProcesses > 0;
}
