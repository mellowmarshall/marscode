// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Reaps orphaned grandchildren inside ship-queue's own transient systemd scopes so scopes never leak after workers exit or crash.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const WORKER_SCOPE_DESCRIPTION_PREFIX = "ship-queue-worker:";

const TRANSIENT_SCOPE_UNIT_RE = /^run-(?:r[0-9a-f]+|p\d+-i\d+|u\d+)\.scope$/;
const OWNED_DESCRIPTION_RE = /^Description=ship-queue-worker:/m;
const DEFAULT_GRACE_MS = 2_000;
const DEFAULT_POLL_MS = 50;
const DEFAULT_KILL_SWEEPS = 3;
const DEFAULT_KILL_SWEEP_MS = 100;
const MAX_CGROUP_DEPTH = 16;

export interface TransientScopeInfo {
  readonly unitName: string;
  readonly cgroupRelPath: string;
}

export interface ReapScopeResult {
  readonly unitName: string | null;
  readonly termed: number;
  readonly killed: number;
  readonly remaining: number;
}

export function workerScopeDescription(version: string): string {
  const safe = version.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64) || "unknown";
  return `${WORKER_SCOPE_DESCRIPTION_PREFIX}${safe}`;
}

export function isTransientScopeUnitName(name: string): boolean {
  return TRANSIENT_SCOPE_UNIT_RE.test(name);
}

/**
 * Parses Linux `/proc/<pid>/cgroup` text (cgroup v2 `0::/<relPath>`) and returns the
 * transient `run-*.scope` unit and relative cgroup path, or `null` for any other cgroup.
 */
export function parseTransientScopeFromCgroup(cgroupText: string): TransientScopeInfo | null {
  for (const rawLine of cgroupText.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("0::/")) continue;
    const rel = line.slice("0::/".length).replace(/\/+$/, "");
    if (!rel) return null;
    const segments = rel.split("/");
    if (segments.some((seg) => !seg || seg === "." || seg === "..")) return null;
    const unitName = segments.at(-1) ?? "";
    if (!isTransientScopeUnitName(unitName)) return null;
    return { unitName, cgroupRelPath: rel };
  }
  return null;
}

function defaultRuntimeDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const fromEnv = env.XDG_RUNTIME_DIR?.trim();
  if (fromEnv) return fromEnv;
  if (typeof process.getuid === "function") {
    return `/run/user/${process.getuid()}`;
  }
  return null;
}

/**
 * Confirms `unitName` is a transient `run-*.scope` whose systemd transient unit file carries
 * `Description=ship-queue-worker:`. Never matches unrelated scopes (sessions, terminals, relays).
 */
export function isOwnedWorkerScopeUnit(
  unitName: string,
  runtimeDir: string | null | undefined = defaultRuntimeDir(),
): boolean {
  if (!runtimeDir || !isTransientScopeUnitName(unitName)) return false;
  const unitFile = NodePath.join(runtimeDir, "systemd", "transient", unitName);
  try {
    const text = NodeFS.readFileSync(unitFile, "utf8");
    return OWNED_DESCRIPTION_RE.test(text);
  } catch {
    return false;
  }
}

export function resolveOwnWorkerScope(options?: {
  readonly procCgroupPath?: string | undefined;
  readonly runtimeDir?: string | null | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}): TransientScopeInfo | null {
  const procPath = options?.procCgroupPath ?? "/proc/self/cgroup";
  let cgroupText: string;
  try {
    cgroupText = NodeFS.readFileSync(procPath, "utf8");
  } catch {
    return null;
  }
  const info = parseTransientScopeFromCgroup(cgroupText);
  if (!info) return null;
  const runtimeDir =
    options?.runtimeDir !== undefined ? options.runtimeDir : defaultRuntimeDir(options?.env);
  return isOwnedWorkerScopeUnit(info.unitName, runtimeDir) ? info : null;
}

/** Recursively collects unique PIDs (> 1) from `cgroup.procs` files under `cgroupDir`. */
export function collectCgroupPids(cgroupDir: string): number[] {
  const pids = new Set<number>();
  const walk = (dir: string, depth: number) => {
    if (depth > MAX_CGROUP_DEPTH) return;
    let procsText = "";
    try {
      procsText = NodeFS.readFileSync(NodePath.join(dir, "cgroup.procs"), "utf8");
    } catch {
      // directory may have been collected concurrently
    }
    for (const line of procsText.split("\n")) {
      const pid = Number.parseInt(line.trim(), 10);
      if (Number.isInteger(pid) && pid > 1) pids.add(pid);
    }
    let entries: NodeFS.Dirent[];
    try {
      entries = NodeFS.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        walk(NodePath.join(dir, entry.name), depth + 1);
      }
    }
  };
  walk(cgroupDir, 0);
  return [...pids];
}

function sendSignal(
  pid: number,
  signal: NodeJS.Signals,
  killFn: (pid: number, signal: NodeJS.Signals) => void,
): boolean {
  try {
    killFn(pid, signal);
    return true;
  } catch {
    return false;
  }
}

/**
 * Terminates every lingering sibling/descendant PID (`!== selfPid`) inside this worker's own
 * transient `ship-queue-worker:*` scope so systemd `--collect` immediately drops the unit on exit.
 */
export async function reapOwnWorkerScopeChildren(options?: {
  readonly selfPid?: number | undefined;
  readonly cgroupRoot?: string | undefined;
  readonly procCgroupPath?: string | undefined;
  readonly runtimeDir?: string | null | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly graceMs?: number | undefined;
  readonly pollMs?: number | undefined;
  readonly kill?: ((pid: number, signal: NodeJS.Signals) => void) | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
}): Promise<ReapScopeResult> {
  const info = resolveOwnWorkerScope({
    procCgroupPath: options?.procCgroupPath,
    runtimeDir: options?.runtimeDir,
    env: options?.env,
  });
  if (!info) return { unitName: null, termed: 0, killed: 0, remaining: 0 };

  const selfPid = options?.selfPid ?? process.pid;
  const cgroupRoot = options?.cgroupRoot ?? "/sys/fs/cgroup";
  const cgroupDir = NodePath.join(cgroupRoot, info.cgroupRelPath);
  const initialPids = collectCgroupPids(cgroupDir);
  if (!initialPids.includes(selfPid)) {
    return { unitName: info.unitName, termed: 0, killed: 0, remaining: 0 };
  }

  const killFn = options?.kill ?? ((pid, sig) => process.kill(pid, sig));
  const sleepFn = options?.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const graceMs = options?.graceMs ?? DEFAULT_GRACE_MS;
  const pollMs = Math.max(1, options?.pollMs ?? DEFAULT_POLL_MS);

  const initialOthers = initialPids.filter((pid) => pid !== selfPid);
  if (initialOthers.length === 0) {
    return { unitName: info.unitName, termed: 0, killed: 0, remaining: 0 };
  }

  let termed = 0;
  const termedPids = new Set<number>();
  for (const pid of initialOthers) {
    termedPids.add(pid);
    if (sendSignal(pid, "SIGTERM", killFn)) termed += 1;
  }

  let elapsed = 0;
  let remaining = collectCgroupPids(cgroupDir).filter((pid) => pid !== selfPid);
  while (remaining.length > 0 && elapsed < graceMs) {
    for (const pid of remaining) {
      if (!termedPids.has(pid)) {
        termedPids.add(pid);
        if (sendSignal(pid, "SIGTERM", killFn)) termed += 1;
      }
    }
    const step = Math.min(pollMs, graceMs - elapsed);
    await sleepFn(step);
    elapsed += step;
    remaining = collectCgroupPids(cgroupDir).filter((pid) => pid !== selfPid);
  }

  let killed = 0;
  for (let sweep = 0; sweep < DEFAULT_KILL_SWEEPS && remaining.length > 0; sweep += 1) {
    for (const pid of remaining) {
      if (sendSignal(pid, "SIGKILL", killFn)) killed += 1;
    }
    await sleepFn(Math.min(pollMs, DEFAULT_KILL_SWEEP_MS));
    remaining = collectCgroupPids(cgroupDir).filter((pid) => pid !== selfPid);
  }

  return { unitName: info.unitName, termed, killed, remaining: remaining.length };
}

function findSystemctl(env: Readonly<Record<string, string | undefined>>): string | null {
  for (const dir of (env.PATH ?? "").split(NodePath.delimiter)) {
    if (!dir) continue;
    const candidate = NodePath.join(dir, "systemctl");
    try {
      NodeFS.accessSync(candidate, NodeFS.constants.X_OK);
      return candidate;
    } catch {
      // next
    }
  }
  try {
    NodeFS.accessSync("/usr/bin/systemctl", NodeFS.constants.X_OK);
    return "/usr/bin/systemctl";
  } catch {
    return null;
  }
}

function isHolderStillInScopeUnit(
  unitName: string,
  holderPid: number | undefined,
  options?: {
    readonly cgroupRoot?: string | undefined;
    readonly uid?: number | undefined;
  },
): boolean {
  if (!holderPid || !Number.isInteger(holderPid) || holderPid <= 1) return false;
  const uid = options?.uid ?? (typeof process.getuid === "function" ? process.getuid() : undefined);
  if (uid === undefined) return false;
  const cgroupRoot = options?.cgroupRoot ?? "/sys/fs/cgroup";
  const unitDir = NodePath.join(
    cgroupRoot,
    "user.slice",
    `user-${uid}.slice`,
    `user@${uid}.service`,
    "app.slice",
    unitName,
  );
  return collectCgroupPids(unitDir).includes(holderPid);
}

/**
 * Stops a dead worker's orphaned `ship-queue-worker:*` transient scope unit (crash / SIGKILL recovery).
 * Refuses to touch any scope that is not a verified transient `ship-queue-worker:*` unit, is our own,
 * or still contains the recorded lock holder PID in its `cgroup.procs`.
 */
export function stopDeadWorkerScopeUnit(
  unitName: string | null | undefined,
  options?: {
    readonly holderPid?: number | undefined;
    readonly cgroupRoot?: string | undefined;
    readonly uid?: number | undefined;
    readonly runtimeDir?: string | null | undefined;
    readonly ownUnitName?: string | null | undefined;
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
    readonly systemctlBin?: string | null | undefined;
    readonly spawnSync?: typeof NodeChildProcess.spawnSync | undefined;
  },
): boolean {
  if (!unitName || !isTransientScopeUnitName(unitName)) return false;
  const env = options?.env ?? process.env;
  const runtimeDir =
    options?.runtimeDir !== undefined ? options.runtimeDir : defaultRuntimeDir(env);
  const ownUnitName =
    options?.ownUnitName !== undefined
      ? options.ownUnitName
      : (resolveOwnWorkerScope({ runtimeDir, env })?.unitName ?? null);
  if (ownUnitName && unitName === ownUnitName) return false;
  if (!isOwnedWorkerScopeUnit(unitName, runtimeDir)) return false;
  if (
    isHolderStillInScopeUnit(unitName, options?.holderPid, {
      cgroupRoot: options?.cgroupRoot,
      uid: options?.uid,
    })
  ) {
    return false;
  }

  const systemctl = options?.systemctlBin !== undefined ? options.systemctlBin : findSystemctl(env);
  if (!systemctl) return false;

  const spawn = options?.spawnSync ?? NodeChildProcess.spawnSync;
  const spawnEnv =
    runtimeDir && !env.XDG_RUNTIME_DIR ? { ...env, XDG_RUNTIME_DIR: runtimeDir } : env;
  try {
    const res = spawn(systemctl, ["--user", "stop", "--no-block", unitName], {
      env: spawnEnv as NodeJS.ProcessEnv,
      stdio: "ignore",
      timeout: 5_000,
    });
    return res.status === 0;
  } catch {
    return false;
  }
}
