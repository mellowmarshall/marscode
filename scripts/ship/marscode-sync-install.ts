// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Standalone post-merge installer runs from extracted base tree without Effect/node_modules.
// Atomic filesystem, lock, warm-worktree, CLI bundle, and AppImage install operations for marscode-sync.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { emptySyncState, parseSyncState, type SyncState } from "./marscode-sync-plan.ts";

const LOCK_WAIT_TIMEOUT_MS = 5 * 60_000;
const LOCK_POLL_MS = 250;
const EMPTY_LOCK_STALE_MS = 5_000;
const RUN_CMD_MAX_BUFFER = 64 * 1024 * 1024;
const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
const IGNORABLE_DIR_FSYNC_CODES = new Set(["EINVAL", "EROFS", "EBADF"]);

export interface SyncFsOps {
  readonly openSync?: typeof NodeFS.openSync;
  readonly fsyncSync?: typeof NodeFS.fsyncSync;
  readonly closeSync?: typeof NodeFS.closeSync;
  readonly renameSync?: typeof NodeFS.renameSync;
}

export function fsyncFileSync(filePath: string, fsOps: SyncFsOps = {}): void {
  const open = fsOps.openSync ?? NodeFS.openSync;
  const fsync = fsOps.fsyncSync ?? NodeFS.fsyncSync;
  const close = fsOps.closeSync ?? NodeFS.closeSync;
  const fd = open(filePath, "r+");
  try {
    fsync(fd);
  } finally {
    close(fd);
  }
}

export function fsyncDirSync(dirPath: string, fsOps: SyncFsOps = {}): void {
  const open = fsOps.openSync ?? NodeFS.openSync;
  const fsync = fsOps.fsyncSync ?? NodeFS.fsyncSync;
  const close = fsOps.closeSync ?? NodeFS.closeSync;
  const flags = NodeFS.constants.O_RDONLY | (NodeFS.constants.O_DIRECTORY ?? 0);
  let fd: number;
  try {
    fd = open(dirPath, flags);
  } catch (err) {
    if (IGNORABLE_DIR_FSYNC_CODES.has((err as NodeJS.ErrnoException).code ?? "")) return;
    throw err;
  }
  try {
    fsync(fd);
  } catch (err) {
    if (IGNORABLE_DIR_FSYNC_CODES.has((err as NodeJS.ErrnoException).code ?? "")) return;
    throw err;
  } finally {
    close(fd);
  }
}

export function runCmd(
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly cwd: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly inheritStdio?: boolean;
  },
): { readonly status: number; readonly stdout: string; readonly stderr: string } {
  const res = NodeChildProcess.spawnSync(command, [...args], {
    cwd: options.cwd,
    env: options.env ?? process.env,
    encoding: "utf8",
    maxBuffer: RUN_CMD_MAX_BUFFER,
    stdio: options.inheritStdio ? "inherit" : "pipe",
  });
  if (res.error) {
    throw new Error(`${command} failed to spawn: ${res.error.message}`);
  }
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

export function runChecked(
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly cwd: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly inheritStdio?: boolean;
  },
): string {
  const res = runCmd(command, args, options);
  if (res.status !== 0) {
    const detail = `${res.stderr}\n${res.stdout}`.trim();
    throw new Error(
      `${command} ${args.join(" ")} exited ${res.status}${detail ? `: ${detail}` : ""}`,
    );
  }
  return res.stdout;
}

export function findCommandOnPath(name: string, pathEnv: string): string | null {
  for (const dir of pathEnv.split(":").filter(Boolean)) {
    const full = NodePath.join(dir, name);
    try {
      NodeFS.accessSync(full, NodeFS.constants.X_OK);
      if (NodeFS.statSync(full).isFile()) return full;
    } catch {
      continue;
    }
  }
  return null;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function acquireSyncLock(lockPath: string): () => void {
  NodeFS.mkdirSync(NodePath.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + LOCK_WAIT_TIMEOUT_MS;
  for (;;) {
    try {
      const fd = NodeFS.openSync(lockPath, "wx", 0o600);
      NodeFS.writeFileSync(
        fd,
        `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`,
      );
      NodeFS.closeSync(fd);
      return () => {
        try {
          NodeFS.unlinkSync(lockPath);
        } catch {
          // Best-effort unlock.
        }
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      try {
        const stat = NodeFS.statSync(lockPath);
        const raw = NodeFS.readFileSync(lockPath, "utf8").trim();
        if (raw.length === 0) {
          if (Date.now() - stat.mtimeMs > EMPTY_LOCK_STALE_MS) {
            NodeFS.unlinkSync(lockPath);
            continue;
          }
        } else {
          const parsed = JSON.parse(raw) as { pid?: number };
          if (typeof parsed.pid === "number" && !isPidAlive(parsed.pid)) {
            NodeFS.unlinkSync(lockPath);
            continue;
          }
        }
      } catch {
        // Lock file may be mid-write or already removed; retry briefly.
      }
      if (Date.now() >= deadline) {
        throw new Error(`marscode-sync: timed out waiting for lock ${lockPath}`, { cause: err });
      }
      sleepSync(LOCK_POLL_MS);
    }
  }
}

export function writeFileAtomic(
  filePath: string,
  content: string,
  mode = 0o644,
  fsOps: SyncFsOps = {},
): void {
  const open = fsOps.openSync ?? NodeFS.openSync;
  const fsync = fsOps.fsyncSync ?? NodeFS.fsyncSync;
  const close = fsOps.closeSync ?? NodeFS.closeSync;
  const rename = fsOps.renameSync ?? NodeFS.renameSync;
  const dir = NodePath.dirname(filePath);
  NodeFS.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.next.${process.pid}`;
  let renamed = false;
  try {
    const fd = open(
      tmp,
      NodeFS.constants.O_WRONLY | NodeFS.constants.O_CREAT | NodeFS.constants.O_TRUNC,
      mode,
    );
    try {
      NodeFS.writeFileSync(fd, content);
      NodeFS.fchmodSync(fd, mode);
      fsync(fd);
    } finally {
      close(fd);
    }
    rename(tmp, filePath);
    renamed = true;
    fsyncDirSync(dir, fsOps);
  } catch (err) {
    if (!renamed) NodeFS.rmSync(tmp, { force: true });
    throw err;
  }
}

export function readSyncState(statePath: string): SyncState {
  try {
    return parseSyncState(NodeFS.readFileSync(statePath, "utf8"));
  } catch {
    return emptySyncState();
  }
}

export function saveSyncState(statePath: string, state: SyncState): void {
  writeFileAtomic(statePath, `${JSON.stringify(state, null, 2)}\n`, 0o644);
}

const WARM_WORKTREE_CLEAN_EXCLUDES: ReadonlyArray<string> = [
  "node_modules",
  ".vite-plus",
  "native/resource-monitor/target",
  "apps/mobile-nitro/.nitro",
  "apps/mobile-nitro/Modules/*/nitrogen/generated",
  "apps/mobile-nitro/Modules/T3Markdown/vendor",
  "apps/mobile-nitro/android/.gradle",
  "apps/mobile-nitro/android/.kotlin",
  "apps/mobile-nitro/android/build",
  "apps/mobile-nitro/android/app/build",
];

function pruneOrphanedMobileModuleCaches(syncWorktree: string): void {
  const modulesDir = NodePath.join(syncWorktree, "apps", "mobile-nitro", "Modules");
  if (!NodeFS.existsSync(modulesDir)) return;
  for (const entry of NodeFS.readdirSync(modulesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const moduleDir = NodePath.join(modulesDir, entry.name);
    if (!NodeFS.existsSync(NodePath.join(moduleDir, "nitro.json"))) {
      NodeFS.rmSync(moduleDir, { recursive: true, force: true });
    }
  }
}

export function ensureWarmWorktree(primary: string, syncWorktree: string, headSha: string): void {
  const gitMarker = NodePath.join(syncWorktree, ".git");
  let valid = false;
  if (NodeFS.existsSync(gitMarker)) {
    const probe = runCmd("git", ["-C", syncWorktree, "rev-parse", "--is-inside-work-tree"], {
      cwd: primary,
    });
    valid = probe.status === 0 && probe.stdout.trim() === "true";
  }
  if (!valid) {
    if (NodeFS.existsSync(syncWorktree)) {
      runCmd("git", ["-C", primary, "worktree", "remove", "--force", syncWorktree], {
        cwd: primary,
      });
      NodeFS.rmSync(syncWorktree, { recursive: true, force: true });
    }
    runCmd("git", ["-C", primary, "worktree", "prune"], { cwd: primary });
    runChecked("git", ["-C", primary, "worktree", "add", "--detach", "-q", syncWorktree, headSha], {
      cwd: primary,
    });
    return;
  }
  runChecked("git", ["-C", syncWorktree, "checkout", "--detach", "--force", "-q", headSha], {
    cwd: syncWorktree,
  });
  runChecked(
    "git",
    [
      "-C",
      syncWorktree,
      "clean",
      "-fdx",
      "-q",
      ...WARM_WORKTREE_CLEAN_EXCLUDES.flatMap((pattern) => ["-e", pattern]),
    ],
    { cwd: syncWorktree },
  );
  pruneOrphanedMobileModuleCaches(syncWorktree);
}

export function validateAndSwapAppImage(input: {
  readonly sourcePath: string;
  readonly destPath: string;
  readonly shaPath: string;
  readonly sha: string;
  readonly skipVersionProbe?: boolean;
  readonly fsOps?: SyncFsOps;
}): void {
  if (!NodeFS.existsSync(input.sourcePath)) {
    throw new Error(`marscode-sync: built AppImage missing at ${input.sourcePath}`);
  }
  const stat = NodeFS.statSync(input.sourcePath);
  if (!stat.isFile() || stat.size < 4) {
    throw new Error(`marscode-sync: invalid AppImage file ${input.sourcePath}`);
  }
  const header = Buffer.alloc(4);
  const fd = NodeFS.openSync(input.sourcePath, "r");
  try {
    NodeFS.readSync(fd, header, 0, 4, 0);
  } finally {
    NodeFS.closeSync(fd);
  }
  if (!header.equals(ELF_MAGIC)) {
    throw new Error(`marscode-sync: ${input.sourcePath} is not a valid ELF AppImage`);
  }

  const destDir = NodePath.dirname(input.destPath);
  NodeFS.mkdirSync(destDir, { recursive: true });
  const tmpPath = NodePath.join(
    destDir,
    `.${NodePath.basename(input.destPath)}.tmp.${process.pid}`,
  );
  const rename = input.fsOps?.renameSync ?? NodeFS.renameSync;
  let renamed = false;
  try {
    NodeFS.copyFileSync(input.sourcePath, tmpPath);
    NodeFS.chmodSync(tmpPath, 0o755);
    fsyncFileSync(tmpPath, input.fsOps);
    if (!input.skipVersionProbe) {
      const probe = NodeChildProcess.spawnSync(tmpPath, ["--appimage-version"], {
        encoding: "utf8",
      });
      if (probe.status !== 0) {
        throw new Error(
          `marscode-sync: AppImage --appimage-version failed (${probe.status}): ${probe.stderr || probe.stdout}`,
        );
      }
    }
    rename(tmpPath, input.destPath);
    renamed = true;
    fsyncDirSync(destDir, input.fsOps);
    writeFileAtomic(input.shaPath, `${input.sha}\n`, 0o644, input.fsOps);
  } catch (err) {
    if (!renamed) NodeFS.rmSync(tmpPath, { force: true });
    throw err;
  }
}

export function findBuiltAppImage(worktree: string): string {
  const releaseDir = NodePath.join(worktree, "release");
  if (!NodeFS.existsSync(releaseDir)) {
    throw new Error(`marscode-sync: release directory missing at ${releaseDir}`);
  }
  const matches = NodeFS.readdirSync(releaseDir)
    .filter((name) => name.endsWith("-x86_64.AppImage"))
    .toSorted();
  const artifact = matches[matches.length - 1];
  if (!artifact) {
    throw new Error(`marscode-sync: no *-x86_64.AppImage found under ${releaseDir}`);
  }
  return NodePath.join(releaseDir, artifact);
}
