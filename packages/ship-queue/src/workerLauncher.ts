// oxlint-disable effecttsgo/node-builtin-import -- Starts version-pinned queue workers outside the caller's lifecycle: upgrades never block on draining older workers.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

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

function onPath(binary: string, env: Readonly<Record<string, string | undefined>>): string | null {
  for (const dir of (env.PATH ?? "").split(NodePath.delimiter)) {
    if (!dir) continue;
    const candidate = NodePath.join(dir, binary);
    try {
      NodeFS.accessSync(candidate, NodeFS.constants.X_OK);
      return candidate;
    } catch {
      // next
    }
  }
  return null;
}

/** An AppImage's runtime mount (`/tmp/.mount_<name><id>`): it goes away when that app exits. */
const APPIMAGE_MOUNT_RE = /^\/tmp\/\.mount_[^/]+(\/|$)/;
const APPIMAGE_RUNTIME_KEYS = ["APPIMAGE", "APPDIR", "ARGV0", "OWD"] as const;
const MOUNT_PATH_LIST_KEYS = ["PATH", "XDG_DATA_DIRS", "GSETTINGS_SCHEMA_DIR"] as const;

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

/**
 * A transient `systemd-run --user --scope` moves the worker out of the caller's cgroup, so a
 * desktop or service manager stopping MarsCode's unit cannot take the worker with it.
 */
function systemdScopeRunner(
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  if (platform !== "linux" || env.SHIP_QUEUE_NO_SYSTEMD === "1") return null;
  const runtimeDir = env.XDG_RUNTIME_DIR;
  if (!runtimeDir || !NodeFS.existsSync(NodePath.join(runtimeDir, "systemd", "private")))
    return null;
  return onPath("systemd-run", env);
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

  const node = input.nodePath ?? process.execPath;
  const env: Record<string, string | undefined> = {
    ...withoutEphemeralTempDir(
      withoutTestOverrides(withoutAppImageRuntime(input.env)),
      input.platform,
    ),
    SHIP_QUEUE_ROOT: input.root,
    SHIP_QUEUE_WORKER_VERSION: target.version,
    SHIP_QUEUE_WORKER_ENTRY: target.entryPath,
  };
  const systemdRun = systemdScopeRunner(input.platform, input.env);
  const workerArgv = systemdRun
    ? [
        systemdRun,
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
  const setsid = input.platform === "linux" ? onPath("setsid", input.env) : null;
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
    via: systemdRun ? "systemd-scope" : "detached",
    launcherPid: child.pid ?? 0,
    version: target.version,
    entryPath: target.entryPath,
  };
}
