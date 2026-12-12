// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Rootless `fuse-overlayfs` and isolated Cargo target lifecycle bound to linked Rust worktrees.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  type CargoWorktreeOverlayOptions,
  detectRustWorktree,
  findWtDirByHash,
  isDirectory,
  isLinkedGitWorktreeSync,
  isNonEmptyDirectory,
  readWorktreeCargoMeta,
  resolveCargoDataRoot,
  resolveRuntimeDir,
  resolveWorktreeCargoPaths,
  writeWorktreeCargoMeta,
} from "./CargoWorktreePaths.ts";

function trustedMountPath(
  candidate: string | null | undefined,
  fallback: string,
  options?: CargoWorktreeOverlayOptions,
): string {
  const overlayRoot = NodePath.resolve(resolveRuntimeDir(options), "t3-cargo-overlays");
  if (candidate) {
    const resolved = NodePath.resolve(candidate);
    if (resolved.startsWith(`${overlayRoot}${NodePath.sep}`)) return resolved;
  }
  return fallback;
}

function commandExists(bin: string): boolean {
  if (bin.includes(NodePath.sep)) {
    try {
      NodeFS.accessSync(bin, NodeFS.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(NodePath.delimiter)) {
    if (!dir) continue;
    try {
      NodeFS.accessSync(NodePath.join(dir, bin), NodeFS.constants.X_OK);
      return true;
    } catch {
      // keep searching
    }
  }
  return false;
}

function isMountActive(mountPath: string): boolean {
  try {
    const mounts = NodeFS.readFileSync("/proc/mounts", "utf8");
    const target = NodePath.resolve(mountPath);
    for (const line of mounts.split("\n")) {
      const fields = line.split(" ");
      if (fields[1] === target) return true;
    }
  } catch {
    // Non-Linux or unreadable /proc/mounts.
  }
  return false;
}

function hasLiveProcReference(
  prefixes: ReadonlyArray<string>,
  options?: { readonly ignoreFuseOverlayfs?: boolean },
): boolean {
  if (prefixes.length === 0) return false;
  let pids: string[];
  try {
    pids = NodeFS.readdirSync("/proc");
  } catch {
    return false;
  }
  const selfPid = String(process.pid);
  const matches = (candidate: string): boolean => {
    const cleaned = candidate.endsWith(" (deleted)") ? candidate.slice(0, -10) : candidate;
    return prefixes.some((prefix) => cleaned === prefix || cleaned.startsWith(`${prefix}/`));
  };
  for (const pid of pids) {
    if (pid === selfPid || !/^\d+$/.test(pid)) continue;
    const procDir = `/proc/${pid}`;
    if (options?.ignoreFuseOverlayfs) {
      try {
        if (NodeFS.readFileSync(`${procDir}/comm`, "utf8").trim() === "fuse-overlayfs") continue;
      } catch {
        // Process exited.
      }
    }
    for (const link of ["cwd", "exe"] as const) {
      try {
        if (matches(NodeFS.readlinkSync(`${procDir}/${link}`))) return true;
      } catch {
        // Process exited or permission denied.
      }
    }
    try {
      for (const fd of NodeFS.readdirSync(`${procDir}/fd`)) {
        try {
          if (matches(NodeFS.readlinkSync(`${procDir}/fd/${fd}`))) return true;
        } catch {
          // Ignore closed fd.
        }
      }
    } catch {
      // Ignore unreadable fd dir.
    }
    try {
      const maps = NodeFS.readFileSync(`${procDir}/maps`, "utf8");
      for (const prefix of prefixes) {
        if (maps.includes(prefix)) return true;
      }
    } catch {
      // Ignore unreadable maps.
    }
  }
  return false;
}

function hasSafeOverlayOptionPath(dirPath: string): boolean {
  return !/[:,]/.test(dirPath);
}

/**
 * Ensures a linked Rust worktree has an off-root `CARGO_TARGET_DIR`: mounts a rootless
 * `fuse-overlayfs` layer over `<repoDataDir>/base-target` at an AppArmor-safe runtime mountpoint
 * when available, otherwise creates an isolated worktree target directory on `dataRoot`.
 */
export function ensureWorktreeCargoTargetEnv(
  worktreePath: string | null | undefined,
  options?: CargoWorktreeOverlayOptions,
): Readonly<Record<string, string>> {
  if (!worktreePath) return {};
  if (!isLinkedGitWorktreeSync(worktreePath) || !detectRustWorktree(worktreePath)) return {};
  try {
    const paths = resolveWorktreeCargoPaths(worktreePath, options);
    const platform = options?.platform ?? HostProcess.Platform.defaultValue();
    const overlayBin = options?.fuseOverlayfsBin ?? "fuse-overlayfs";
    const umountBin = options?.fusermountBin ?? "fusermount3";

    if (
      platform === "linux" &&
      isNonEmptyDirectory(paths.baseTargetDir) &&
      hasSafeOverlayOptionPath(paths.baseTargetDir) &&
      hasSafeOverlayOptionPath(paths.upperDir) &&
      hasSafeOverlayOptionPath(paths.workDir) &&
      commandExists(overlayBin) &&
      commandExists(umountBin)
    ) {
      NodeFS.mkdirSync(paths.upperDir, { recursive: true });
      NodeFS.mkdirSync(paths.workDir, { recursive: true });
      NodeFS.mkdirSync(paths.mountPath, { recursive: true });
      let mounted = isMountActive(paths.mountPath);
      if (!mounted) {
        const res = NodeChildProcess.spawnSync(
          overlayBin,
          [
            "-o",
            `lowerdir=${paths.baseTargetDir},upperdir=${paths.upperDir},workdir=${paths.workDir}`,
            paths.mountPath,
          ],
          { encoding: "utf8", timeout: 15_000 },
        );
        mounted = res.status === 0 || isMountActive(paths.mountPath);
      }
      if (mounted) {
        writeWorktreeCargoMeta(paths.metaPath, {
          worktreePath: paths.worktreePath,
          repoName: paths.repoName,
          mountPath: paths.mountPath,
          wtDir: paths.wtDir,
          mode: "overlay",
          createdAt: new Date().toISOString(),
        });
        return { CARGO_TARGET_DIR: paths.mountPath };
      }
    }

    NodeFS.mkdirSync(paths.fallbackTargetDir, { recursive: true });
    writeWorktreeCargoMeta(paths.metaPath, {
      worktreePath: paths.worktreePath,
      repoName: paths.repoName,
      mountPath: paths.mountPath,
      wtDir: paths.wtDir,
      mode: "isolated",
      createdAt: new Date().toISOString(),
    });
    return { CARGO_TARGET_DIR: paths.fallbackTargetDir };
  } catch {
    return {};
  }
}

function removeEntryIfIdle(
  wtDir: string,
  mountPath: string,
  options?: CargoWorktreeOverlayOptions,
): "removed" | "busy" | "absent" {
  const exists = isDirectory(wtDir);
  const platform = options?.platform ?? HostProcess.Platform.defaultValue();
  const mounted = platform === "linux" && isMountActive(mountPath);
  if (!exists && !mounted) return "absent";
  if (mounted) {
    if (hasLiveProcReference([mountPath])) {
      return "busy";
    }
    const umountBin = options?.fusermountBin ?? "fusermount3";
    const res = NodeChildProcess.spawnSync(umountBin, ["-u", mountPath], {
      encoding: "utf8",
      timeout: 15_000,
    });
    if (res.status !== 0 && isMountActive(mountPath)) {
      return "busy";
    }
  }
  if (
    platform === "linux" &&
    exists &&
    hasLiveProcReference([wtDir], { ignoreFuseOverlayfs: true })
  ) {
    return "busy";
  }
  try {
    if (isDirectory(mountPath)) NodeFS.rmdirSync(mountPath);
  } catch {
    // Ignore non-empty or already-removed mountpoint.
  }
  if (exists) {
    NodeFS.rmSync(wtDir, { recursive: true, force: true });
  }
  return "removed";
}

/** Unmounts any `fuse-overlayfs` mount and deletes the per-worktree Cargo target dir when idle. */
export function cleanupWorktreeCargoTarget(
  worktreePath: string,
  options?: CargoWorktreeOverlayOptions,
): { readonly status: "removed" | "busy" | "absent" } {
  try {
    const paths = resolveWorktreeCargoPaths(worktreePath, options);
    const meta = readWorktreeCargoMeta(paths.metaPath);
    if (meta || isDirectory(paths.wtDir) || isMountActive(paths.mountPath)) {
      const mountPath = trustedMountPath(meta?.mountPath, paths.mountPath, options);
      return { status: removeEntryIfIdle(paths.wtDir, mountPath, options) };
    }
    const found = findWtDirByHash(paths.dataRoot, paths.wtHash);
    if (found) {
      const mountPath = trustedMountPath(found.mountPath, paths.mountPath, options);
      return { status: removeEntryIfIdle(found.wtDir, mountPath, options) };
    }
    return { status: "absent" };
  } catch {
    return { status: "absent" };
  }
}

/**
 * Ownership-based orphan sweep: removes per-worktree Cargo targets whose owning `worktreePath`
 * no longer exists on disk and have zero live process references. Never removes active worktrees.
 */
export function cleanupOrphanWorktreeCargoTargets(options?: CargoWorktreeOverlayOptions): {
  readonly removed: number;
  readonly busy: number;
} {
  const dataRoot = resolveCargoDataRoot(options);
  let repos: NodeFS.Dirent[];
  try {
    repos = NodeFS.readdirSync(dataRoot, { withFileTypes: true });
  } catch {
    return { removed: 0, busy: 0 };
  }
  let removed = 0;
  let busy = 0;
  for (const repo of repos) {
    if (!repo.isDirectory()) continue;
    const wtTargetsDir = NodePath.join(dataRoot, repo.name, "wt-targets");
    let entries: NodeFS.Dirent[];
    try {
      entries = NodeFS.readdirSync(wtTargetsDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const wtDir = NodePath.join(wtTargetsDir, entry.name);
      const meta = readWorktreeCargoMeta(NodePath.join(wtDir, "meta.json"));
      if (!meta) continue;
      if (NodeFS.existsSync(meta.worktreePath)) continue;
      const fallbackMount = NodePath.join(
        resolveRuntimeDir(options),
        "t3-cargo-overlays",
        repo.name,
        entry.name,
      );
      const mountPath = trustedMountPath(meta.mountPath, fallbackMount, options);
      const status = removeEntryIfIdle(wtDir, mountPath, options);
      if (status === "removed") removed += 1;
      else if (status === "busy") busy += 1;
    }
  }
  return { removed, busy };
}
