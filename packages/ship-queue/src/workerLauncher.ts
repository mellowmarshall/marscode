// oxlint-disable effecttsgo/node-builtin-import -- Starts version-pinned queue workers outside the caller's lifecycle: upgrades never block on draining older workers.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { isAgentSessionEnvKey } from "@t3tools/host-guards/proc-identity";
import {
  UNSAFE_WORKER_ENV_KEYS,
  UNSAFE_WORKER_ENV_PREFIXES,
} from "@t3tools/host-guards/t3-server-trust";

import { isEnded, readJob, updateJob } from "./jobStore.ts";
import {
  liveWorker,
  liveWorkerForVersion,
  pruneDeadWorkerLocks,
  type IsAlive,
} from "./processLocks.ts";
import { workerScopeDescription } from "./workerScope.ts";
import {
  isSafeVersionId,
  readCurrentWorkerVersion,
  resolveCurrentWorkerVersion,
  validateWorkerEntryForVersion,
  type WorkerRuntimeVersion,
} from "./workerVersion.ts";

export interface LaunchInput {
  readonly root: string;
  /** The `ship-queue` CLI entry the worker runs as `<cliPath> work` when no staged version overrides it. */
  readonly cliPath: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly isAlive: IsAlive;
  readonly platform: NodeJS.Platform;
  readonly nodePath?: string | undefined;
  /** Optional job id being launched: records or re-pins `worker_version` + `worker_entry` at spawn time. */
  readonly jobId?: string | undefined;
  /** Explicit runtime version to pin/spawn instead of resolving `<root>/versions/current.json`. */
  readonly workerVersion?: WorkerRuntimeVersion | undefined;
}

export type LaunchResult =
  | {
      readonly kind: "already-running";
      readonly pid: number;
      readonly version: string;
      readonly entryPath: string;
    }
  | {
      readonly kind: "spawned";
      readonly via: "systemd-scope" | "detached";
      readonly launcherPid: number;
      readonly version: string;
      readonly entryPath: string;
    };

const WORKER_EXTRA_STRIP_KEYS = new Set([
  "LD_LIBRARY_PATH",
  "T3_PROJECT_ROOT",
  "T3_WORKTREE_ROOT",
  "T3_WORKTREE_PROJECT_PATH",
  "T3CODE_PROJECT_ROOT",
  "T3CODE_WORKTREE_PATH",
]);

function isUntrustedTempDir(dir: string): boolean {
  const trimmed = dir.trim();
  if (!trimmed || !NodePath.isAbsolute(trimmed)) return true;
  const normalized = NodePath.posix.normalize(trimmed);
  return ["/tmp", "/var/tmp", "/private/tmp", "/private/var/tmp", "/dev/shm"].some(
    (p) => normalized === p || normalized.startsWith(`${p}/`),
  );
}

function defaultIsExecutable(candidate: string): boolean {
  try {
    NodeFS.accessSync(candidate, NodeFS.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultIsOwnedSocket(filePath: string, expectedUid?: number): boolean {
  try {
    const st = NodeFS.lstatSync(filePath);
    return st.isSocket() && (expectedUid === undefined || st.uid === expectedUid);
  } catch {
    return false;
  }
}

function onPath(
  binary: string,
  env: Readonly<Record<string, string | undefined>>,
  isExecutable: (path: string) => boolean = defaultIsExecutable,
): string | null {
  for (const dir of (env.PATH ?? "").split(NodePath.delimiter)) {
    if (!dir || isUntrustedTempDir(dir)) continue;
    const candidate = NodePath.join(dir, binary);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

function firstExecutable(
  paths: ReadonlyArray<string>,
  isExecutable: (path: string) => boolean = defaultIsExecutable,
): string | null {
  for (const candidate of paths) {
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

/** An AppImage's runtime mount (`/tmp/.mount_<name><id>`): it goes away when that app exits. */
const APPIMAGE_MOUNT_RE = /^\/tmp\/\.mount_[^/]+(\/|$)/;
const APPIMAGE_RUNTIME_KEYS = [
  "APPIMAGE",
  "APPDIR",
  "ARGV0",
  "OWD",
  "ELECTRON_RUN_AS_NODE",
] as const;
const MOUNT_PATH_LIST_KEYS = ["PATH", "XDG_DATA_DIRS", "GSETTINGS_SCHEMA_DIR"] as const;
const TRUSTED_NODE_EXE_RE = /^(?:node|bun)(?:\.exe)?$/i;

function safeRealpath(filePath: string): string {
  try {
    return NodeFS.realpathSync(filePath);
  } catch {
    return filePath;
  }
}

function isTrustedWorkerNodeExecutable(
  filePath: string | undefined,
  isExecutable: (path: string) => boolean,
  realpath: (path: string) => string,
): filePath is string {
  if (!filePath || !NodePath.isAbsolute(filePath) || isUntrustedTempDir(filePath)) return false;
  if (!TRUSTED_NODE_EXE_RE.test(NodePath.basename(filePath))) return false;
  if (!isExecutable(filePath)) return false;
  const resolved = realpath(filePath);
  return (
    Boolean(resolved) &&
    !isUntrustedTempDir(resolved) &&
    TRUSTED_NODE_EXE_RE.test(NodePath.basename(resolved))
  );
}

/**
 * Resolves a host `node`/`bun` executable outside `/tmp` and AppImage mounts for detached workers.
 * Inside an Electron AppImage server (`process.execPath === "/tmp/.mount_.../t3code"`), falling
 * back to `process.execPath` spawns a worker that `marscode-host-guard` rejects as untrusted.
 */
export function resolveWorkerNodeBinary(
  env: Readonly<Record<string, string | undefined>>,
  options?: {
    readonly execPath?: string | undefined;
    readonly homeDir?: string | undefined;
    readonly isExecutable?: ((path: string) => boolean) | undefined;
    readonly realpath?: ((path: string) => string) | undefined;
  },
): string | null {
  const isExecutable = options?.isExecutable ?? defaultIsExecutable;
  const realpath = options?.realpath ?? safeRealpath;
  const execPath = options?.execPath ?? process.execPath;
  if (isTrustedWorkerNodeExecutable(execPath, isExecutable, realpath)) {
    return execPath;
  }
  const home = options?.homeDir ?? NodeOS.homedir();
  if (home) {
    const ciNode = NodePath.join(home, ".local", "share", "ship-queue-ci", "node", "bin", "node");
    if (isTrustedWorkerNodeExecutable(ciNode, isExecutable, realpath)) {
      return ciNode;
    }
  }
  const cleanEnv = withoutAppImageRuntime(env);
  const pathNode = onPath("node", cleanEnv, isExecutable);
  if (pathNode && isTrustedWorkerNodeExecutable(pathNode, isExecutable, realpath)) {
    return pathNode;
  }
  return firstExecutable(["/usr/local/bin/node", "/usr/bin/node"], (candidate) =>
    isTrustedWorkerNodeExecutable(candidate, isExecutable, realpath),
  );
}

/**
 * The caller's env without the AppImage MarsCode runs from. The worker outlives MarsCode: once a
 * restart unmounts the image, its paths are stale (and under world-writable /tmp), and a
 * LD_LIBRARY_PATH naming the mount fails the host guards' worker check, so every git command the
 * worker runs is refused. The worker uses the system node, which needs no LD_LIBRARY_PATH.
 */
export function withoutAppImageRuntime(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const out = { ...env };
  delete out.LD_LIBRARY_PATH;
  for (const key of APPIMAGE_RUNTIME_KEYS) delete out[key];
  for (const key of MOUNT_PATH_LIST_KEYS) {
    const value = out[key];
    if (value === undefined) continue;
    const kept = value.split(":").filter((seg) => seg !== "" && !APPIMAGE_MOUNT_RE.test(seg));
    if (kept.length > 0) out[key] = kept.join(":");
    else delete out[key];
  }
  return out;
}

/**
 * Variables a worker never takes from its submitter: test mode, the overrides only honoured
 * under it (CI hosts manifests in ciHosts.ts, a suite's exceptions file in playbook bypass.ts),
 * and a broker socket path. An agent's socket could forge owner approvals; without the variable
 * the worker's guard client resolves the canonical broker in /run/user/<uid>.
 */
const SUBMITTER_ONLY_ENV_KEYS = [
  "HOST_GUARDS_TEST",
  "SHIP_QUEUE_CI_HOSTS",
  "DEVTOOLS_CI_HOSTS",
  "DEVTOOLS_EXCEPTIONS",
  "PLAYBOOK_HOST_CONFIG",
  "T3_GUARD_GRANT_SOCKET",
  "T3_SHIP_QUEUE_FORWARD_SOCKET",
  "MARSCODE_HYGIENE_DENYLIST",
  "OSV_SCANNER_BIN",
] as const;

function sanitizeWorkerPath(rawPath: string | undefined): string | undefined {
  if (!rawPath) return rawPath;
  const kept = rawPath.split(NodePath.delimiter).filter((seg) => {
    const trimmed = seg.trim();
    return Boolean(trimmed) && NodePath.isAbsolute(trimmed);
  });
  return kept.length > 0 ? kept.join(NodePath.delimiter) : undefined;
}

/** The caller's env without test mode, security/scanner overrides, or relative PATH dirs. */
export function withoutTestOverrides(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const out = { ...env };
  for (const key of SUBMITTER_ONLY_ENV_KEYS) delete out[key];
  const safePath = sanitizeWorkerPath(out.PATH);
  if (safePath !== undefined) out.PATH = safePath;
  else delete out.PATH;
  return out;
}

const EPHEMERAL_TEMP_ENV_KEYS = ["TMPDIR", "TEMP", "TMP"] as const;

export function withoutEphemeralTempDir(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
): Record<string, string | undefined> {
  const out = { ...env };
  if (platform !== "win32") {
    for (const key of EPHEMERAL_TEMP_ENV_KEYS) delete out[key];
  }
  return out;
}

/** Strips host-guard-disallowed injection/git-config vars and AI agent session markers from worker env. */
export function withoutUnsafeWorkerEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const out = { ...env };
  for (const key of Object.keys(out)) {
    if (
      WORKER_EXTRA_STRIP_KEYS.has(key) ||
      UNSAFE_WORKER_ENV_KEYS.has(key) ||
      UNSAFE_WORKER_ENV_PREFIXES.some((prefix) => key.startsWith(prefix)) ||
      isAgentSessionEnvKey(key)
    ) {
      delete out[key];
    }
  }
  return out;
}

export interface SystemdScopeRunner {
  readonly bin: string;
  readonly runtimeDir: string;
  readonly dbusAddress?: string | undefined;
}

/**
 * A transient `systemd-run --user --scope` moves the worker out of the caller's cgroup, so a
 * desktop or service manager stopping MarsCode's unit cannot take the worker with it.
 * Prefers `/run/user/<uid>` and system binaries before falling back to non-tmp `XDG_RUNTIME_DIR`/`PATH`.
 */
export function resolveSystemdScopeRunner(
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
  options?: {
    readonly uid?: number | undefined;
    readonly existsSync?: ((path: string) => boolean) | undefined;
    readonly isOwnedSocket?: ((path: string, uid?: number) => boolean) | undefined;
    readonly isExecutable?: ((path: string) => boolean) | undefined;
  },
): SystemdScopeRunner | null {
  if (platform !== "linux" || env.SHIP_QUEUE_NO_SYSTEMD === "1") return null;
  const isOwnedSocket =
    options?.isOwnedSocket ??
    (options?.existsSync ? (p: string) => options.existsSync!(p) : defaultIsOwnedSocket);
  const isExecutable = options?.isExecutable ?? defaultIsExecutable;
  const uid = options?.uid ?? (typeof process.getuid === "function" ? process.getuid() : undefined);
  const candidates: string[] = [];
  if (uid !== undefined) {
    candidates.push(`/run/user/${uid}`);
  }
  const rawRuntime = env.XDG_RUNTIME_DIR?.trim();
  if (rawRuntime && !isUntrustedTempDir(rawRuntime) && !candidates.includes(rawRuntime)) {
    candidates.push(rawRuntime);
  }
  const runtimeDir = candidates.find((dir) =>
    isOwnedSocket(NodePath.join(dir, "systemd", "private"), uid),
  );
  if (!runtimeDir) return null;
  const bin =
    firstExecutable(["/usr/bin/systemd-run", "/bin/systemd-run"], isExecutable) ??
    onPath("systemd-run", env, isExecutable);
  if (!bin) return null;
  const dbusSocket = NodePath.join(runtimeDir, "bus");
  const dbusAddress =
    !env.DBUS_SESSION_BUS_ADDRESS?.trim() && isOwnedSocket(dbusSocket, uid)
      ? `unix:path=${dbusSocket}`
      : undefined;
  return { bin, runtimeDir, ...(dbusAddress ? { dbusAddress } : {}) };
}

function resolveTargetVersion(input: LaunchInput): WorkerRuntimeVersion {
  if (input.workerVersion) {
    const verified = validateWorkerEntryForVersion({
      root: input.root,
      version: input.workerVersion.version,
      entryPath: input.workerVersion.entryPath,
      allowedEntryPath: input.cliPath,
    });
    if (!verified) {
      throw new Error(
        `Refused unsafe worker runtime version ${JSON.stringify(input.workerVersion.version)} entry ${JSON.stringify(input.workerVersion.entryPath)}`,
      );
    }
    return { version: input.workerVersion.version, entryPath: verified };
  }
  if (input.jobId) {
    const job = readJob(input.root, input.jobId);
    if (job && !isEnded(job) && job.worker_version && job.worker_entry) {
      const verified = validateWorkerEntryForVersion({
        root: input.root,
        version: job.worker_version,
        entryPath: job.worker_entry,
        allowedEntryPath: input.cliPath,
      });
      if (verified) {
        return { version: job.worker_version, entryPath: verified };
      }
    }
  }
  return resolveCurrentWorkerVersion({
    root: input.root,
    fallbackCliPath: input.cliPath,
    env: input.env,
  });
}

/**
 * Checks whether a live worker matching `jobId`'s target version is running.
 * Unpinned jobs target the current staged version (never satisfied by an older version worker),
 * and jobs whose pinned entrypoint is missing on disk trigger relaunch/re-pinning.
 */
export function hasLiveWorkerForJob(input: {
  readonly root: string;
  readonly jobId: string;
  readonly isAlive: IsAlive;
  readonly fallbackCliPath?: string | undefined;
}): boolean {
  const job = readJob(input.root, input.jobId);
  if (job?.worker_version) {
    if (!isSafeVersionId(job.worker_version)) return false;
    if (liveWorkerForVersion(input.root, job.worker_version, input.isAlive)) return true;
    return false;
  }
  const current = readCurrentWorkerVersion(input.root, input.fallbackCliPath);
  if (current) {
    return liveWorkerForVersion(input.root, current.version, input.isAlive) !== null;
  }
  return liveWorker(input.root, input.isAlive) !== null;
}

/**
 * Spawns a detached, version-pinned worker (`workers/<version>.json`). An in-flight worker on an
 * older version never blocks spawning a new worker on the latest version for newly submitted jobs.
 * Re-pins `jobId` to `target` when unpinned or when its previously pinned `worker_entry` is missing/unsafe.
 */
export function launchDetachedWorker(input: LaunchInput): LaunchResult {
  const target = resolveTargetVersion(input);
  if (input.jobId) {
    const job = readJob(input.root, input.jobId);
    if (
      job &&
      !isEnded(job) &&
      (job.worker_version !== target.version || job.worker_entry !== target.entryPath)
    ) {
      updateJob(input.root, input.jobId, {
        worker_version: target.version,
        worker_entry: target.entryPath,
      });
    }
  }

  // Prune any stale dead worker locks (and reap orphaned transient scopes from prior SIGKILL/crashes).
  pruneDeadWorkerLocks(input.root, input.isAlive);

  const running = liveWorkerForVersion(input.root, target.version, input.isAlive);
  if (running) {
    return {
      kind: "already-running",
      pid: running.pid,
      version: target.version,
      entryPath: target.entryPath,
    };
  }

  const node = input.nodePath ?? resolveWorkerNodeBinary(input.env);
  if (!node) {
    throw new Error(
      "Refused to launch ship-queue worker: no trusted host node binary found outside temporary/AppImage mounts",
    );
  }
  const env: Record<string, string | undefined> = {
    ...withoutUnsafeWorkerEnv(
      withoutEphemeralTempDir(
        withoutTestOverrides(withoutAppImageRuntime(input.env)),
        input.platform,
      ),
    ),
    SHIP_QUEUE_ROOT: input.root,
    SHIP_QUEUE_WORKER_VERSION: target.version,
    SHIP_QUEUE_WORKER_ENTRY: target.entryPath,
  };
  const scope = resolveSystemdScopeRunner(input.platform, env);
  if (scope) {
    env.XDG_RUNTIME_DIR = scope.runtimeDir;
    if (scope.dbusAddress && !env.DBUS_SESSION_BUS_ADDRESS?.trim()) {
      env.DBUS_SESSION_BUS_ADDRESS = scope.dbusAddress;
    }
  }
  const workerArgv = scope
    ? [
        scope.bin,
        "--user",
        "--scope",
        "--quiet",
        "--collect",
        `--description=${workerScopeDescription(target.version)}`,
        "-p",
        "TimeoutStopSec=5s",
        "--",
        node,
        target.entryPath,
        "work",
      ]
    : [node, target.entryPath, "work"];
  // `setsid --fork` returns at once, so the worker never stays a child of the caller (a `watch`
  // inside an agent shell). Host guards trust the queue worker only outside agent ancestry.
  const setsid =
    input.platform === "linux"
      ? (firstExecutable(["/usr/bin/setsid", "/bin/setsid"]) ?? onPath("setsid", env))
      : null;
  const [command, args] = setsid
    ? [setsid, ["--fork", ...workerArgv]]
    : [workerArgv[0]!, workerArgv.slice(1)];
  const child = NodeChildProcess.spawn(command, args, {
    detached: true,
    stdio: "ignore",
    env,
    cwd: input.root,
  });
  child.unref();
  return {
    kind: "spawned",
    via: scope ? "systemd-scope" : "detached",
    launcherPid: child.pid ?? 0,
    version: target.version,
    entryPath: target.entryPath,
  };
}
