// oxlint-disable effecttsgo/node-builtin-import -- Stale Cargo build output: 14-day empty, 7-day incremental, and disk-pressure LRU eviction with in-use checks.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  MAX_CARGO_ITEMS,
  pushCargoItem,
  reapBuildScriptOutputs,
  reapDepsArtifacts,
  reapIncremental,
  type CargoReapTotals,
} from "./ReaperCargoArtifacts.ts";
import { serviceNamedPaths, type NamedPathSources } from "./ReaperCargoInUse.ts";
import { reapUnderDiskPressure, type FilesystemUsage } from "./ReaperCargoPressure.ts";
import { inside, PathGuard } from "./ReaperPathGuard.ts";
import { scanProcessPaths, trustedScan, type ProcPathScan } from "./ReaperProcPaths.ts";
import { diskBytes, forceRemove, hasRecentEntry, holdsMount } from "./ReaperTreeOps.ts";
import type { ReaperCargoResult, ReaperLog } from "./ReaperTypes.ts";

const DAY_MS = 86_400_000;
const CARGO_FULL_DAYS = 14;
const CARGO_INCREMENTAL_DAYS = 7;
const MAX_DEPTH = 6;
const PRUNE = new Set([
  "node_modules",
  ".git",
  ".venv",
  "cargo-home",
  ".cargo",
  ".rustup",
  "base-target",
]);
const SOURCE_MARKERS = ["Cargo.toml", "Cargo.lock", ".git", "src"];
const CARGO_PROFILE_LOCKS = [".cargo-lock", ".cargo-build-lock", ".cargo-artifact-lock"] as const;

const lstatOrNull = (p: string) => NodeFSP.lstat(p).catch(() => null);
const isPlainDir = async (p: string) => (await lstatOrNull(p))?.isDirectory() === true;

export async function defaultCargoRoots(
  homeDir: string,
  env: NodeJS.ProcessEnv,
  extraRoots: ReadonlyArray<string> = [],
): Promise<string[]> {
  const candidates = [
    "/data/Dev",
    NodePath.join(homeDir, "Dev-data"),
    NodePath.join(homeDir, "Dev"),
    ...(env.CARGO_TARGET_DIR ? [env.CARGO_TARGET_DIR] : []),
    ...extraRoots,
  ];
  const out: string[] = [];
  for (const root of candidates) {
    if ((await NodeFSP.stat(root).catch(() => null))?.isDirectory() === true) out.push(root);
  }
  return out;
}

async function toolchainHomes(homeDir: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  const homes = [
    env.CARGO_HOME || NodePath.join(homeDir, ".cargo"),
    env.RUSTUP_HOME || NodePath.join(homeDir, ".rustup"),
  ];
  return Promise.all(homes.map((h) => NodeFSP.realpath(h).catch(() => h)));
}

async function isManagedWorktreeEntry(dir: string): Promise<boolean> {
  if ((await lstatOrNull(NodePath.join(dir, "meta.json"))) !== null) return true;
  return (
    (await isPlainDir(NodePath.join(dir, "upper"))) &&
    (await isPlainDir(NodePath.join(dir, "work")))
  );
}

async function isInsideManagedWorktreeEntry(dir: string): Promise<boolean> {
  if (!dir.includes(`${NodePath.sep}wt-targets${NodePath.sep}`)) return false;
  let current = dir;
  for (;;) {
    const parent = NodePath.dirname(current);
    if (parent === current) return false;
    if (NodePath.basename(parent) === "wt-targets" && (await isManagedWorktreeEntry(current))) {
      return true;
    }
    current = parent;
  }
}

async function isProfileDir(dir: string): Promise<boolean> {
  if (
    (await isPlainDir(NodePath.join(dir, "deps"))) &&
    (await isPlainDir(NodePath.join(dir, ".fingerprint")))
  ) {
    return true;
  }
  if (await isPlainDir(NodePath.join(dir, "build"))) {
    if (await isPlainDir(NodePath.join(dir, "incremental"))) return true;
    for (const lockName of CARGO_PROFILE_LOCKS) {
      if ((await lstatOrNull(NodePath.join(dir, lockName)))?.isFile() === true) return true;
    }
  }
  return false;
}

async function profileDirs(buildDir: string): Promise<string[]> {
  const found: string[] = [];
  let level = [buildDir];
  for (let depth = 0; depth < 3; depth += 1) {
    const next: string[] = [];
    for (const parent of level) {
      for (const entry of await NodeFSP.readdir(parent, { withFileTypes: true }).catch(() => [])) {
        if (!entry.isDirectory()) continue;
        const child = NodePath.join(parent, entry.name);
        if (await isProfileDir(child)) {
          found.push(child);
        } else {
          next.push(child);
        }
      }
    }
    level = next;
  }
  return found;
}

async function isBuildDir(p: string): Promise<boolean> {
  const info = await lstatOrNull(NodePath.join(p, ".rustc_info.json"));
  if (info?.isFile() !== true) return false;
  if ((await isManagedWorktreeEntry(p)) || (await isInsideManagedWorktreeEntry(p))) return false;
  for (const marker of SOURCE_MARKERS) {
    if ((await lstatOrNull(NodePath.join(p, marker))) !== null) return false;
  }
  return (await profileDirs(p)).length > 0;
}

async function findBuildDirs(
  roots: ReadonlyArray<string>,
  skip: ReadonlyArray<string>,
  maxDepth = MAX_DEPTH,
): Promise<string[]> {
  const found = new Set<string>();
  const seen = new Set<string>();
  for (const root of roots) {
    const real = await NodeFSP.realpath(root).catch(() => null);
    if (
      real === null ||
      skip.some((s) => inside(real, s)) ||
      (await isInsideManagedWorktreeEntry(real))
    ) {
      continue;
    }
    const rootStat = await NodeFSP.stat(real).catch(() => null);
    if (rootStat?.isDirectory() !== true) continue;
    const stack: Array<[string, number]> = [[real, 0]];
    while (stack.length > 0) {
      const [dir, depth] = stack.pop()!;
      if (seen.has(dir)) continue;
      seen.add(dir);
      if (
        NodePath.basename(NodePath.dirname(dir)) === "wt-targets" &&
        (await isManagedWorktreeEntry(dir))
      ) {
        continue;
      }
      if (await isBuildDir(dir)) {
        found.add(dir);
        continue;
      }
      if (depth >= maxDepth) continue;
      const inWtTargets = NodePath.basename(dir) === "wt-targets";
      for (const entry of await NodeFSP.readdir(dir, { withFileTypes: true }).catch(() => [])) {
        const child = NodePath.join(dir, entry.name);
        if (PRUNE.has(entry.name) || !entry.isDirectory() || skip.includes(child)) continue;
        if (inWtTargets && (await isManagedWorktreeEntry(child))) continue;
        if ((await lstatOrNull(child))?.dev === rootStat.dev) stack.push([child, depth + 1]);
      }
    }
  }
  return [...found];
}

async function keptPaths(buildDir: string): Promise<Set<string>> {
  const kept = new Set<string>();
  for (const profile of await profileDirs(buildDir)) {
    let keptLockInProfile = false;
    for (const lockName of CARGO_PROFILE_LOCKS) {
      const lock = NodePath.join(profile, lockName);
      if ((await lstatOrNull(lock))?.isFile() !== true) continue;
      kept.add(lock);
      keptLockInProfile = true;
    }
    if (!keptLockInProfile) continue;
    for (let d = profile; d !== buildDir && inside(d, buildDir); d = NodePath.dirname(d)) {
      kept.add(d);
    }
  }
  return kept;
}

async function emptyTree(dir: string, kept: ReadonlySet<string>, buildReal: string): Promise<void> {
  for (const entry of await NodeFSP.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const child = NodePath.join(dir, entry.name);
    if (entry.isDirectory() && kept.has(child)) {
      await emptyTree(child, kept, buildReal);
    } else if (!kept.has(child)) {
      const real = entry.isSymbolicLink()
        ? child
        : await NodeFSP.realpath(child).catch(() => child);
      if (inside(real, buildReal) && real !== buildReal) await forceRemove(child);
    }
  }
}

async function leftEntries(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await NodeFSP.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const child = NodePath.join(dir, entry.name);
    out.push(child);
    if (entry.isDirectory()) out.push(...(await leftEntries(child)));
  }
  return out;
}

async function surfaceIdleMtime(bd: string, cutoffMs: number): Promise<number | null> {
  const rootStat = await lstatOrNull(bd);
  if (rootStat?.isDirectory() !== true || rootStat.mtimeMs >= cutoffMs) return null;
  let newest = rootStat.mtimeMs;
  for (const profile of await profileDirs(bd)) {
    const pStat = await lstatOrNull(profile);
    if (pStat === null || pStat.mtimeMs >= cutoffMs) return null;
    if (pStat.mtimeMs > newest) newest = pStat.mtimeMs;
    for (const childName of [...CARGO_PROFILE_LOCKS, "build", "incremental", "deps"]) {
      const cStat = await lstatOrNull(NodePath.join(profile, childName));
      if (cStat !== null) {
        if (cStat.mtimeMs >= cutoffMs) return null;
        if (cStat.mtimeMs > newest) newest = cStat.mtimeMs;
      }
    }
  }
  return newest;
}

async function emptyBuildDir(input: {
  readonly bd: string;
  readonly rootBlocks: number;
  readonly totalBytes: number;
  readonly dryRun: boolean;
  readonly totals: CargoReapTotals;
  readonly reason?: string;
}): Promise<number | null> {
  const kept = await keptPaths(input.bd);
  let keptBytes = input.rootBlocks * 512;
  for (const p of kept) keptBytes += ((await lstatOrNull(p))?.blocks ?? 0) * 512;
  const bytes = Math.max(0, input.totalBytes - keptBytes);
  if (!input.dryRun) {
    await emptyTree(input.bd, kept, await NodeFSP.realpath(input.bd));
    if (!(await leftEntries(input.bd)).every((p) => kept.has(p))) {
      pushCargoItem(input.totals, {
        kind: "build-dir",
        action: "failed",
        path: input.bd,
        reason: "could not remove all of it",
      });
      return null;
    }
  }
  input.totals.removed += 1;
  input.totals.removedBytes += bytes;
  pushCargoItem(input.totals, {
    kind: "build-dir",
    action: input.dryRun ? "would-remove" : "removed",
    path: input.bd,
    bytes,
    ...(input.reason ? { reason: input.reason } : {}),
  });
  return bytes;
}

export interface CargoReapOptions {
  readonly roots: ReadonlyArray<string>;
  readonly uid: number;
  readonly platform: NodeJS.Platform;
  readonly homeDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly nowMs: number;
  readonly dryRun: boolean;
  readonly log: ReaperLog;
  readonly fullDays?: number;
  readonly incrementalDays?: number;
  readonly pressureHighWaterPct?: number;
  readonly pressureLowWaterPct?: number;
  readonly pressureMinIdleMs?: number;
  readonly statFs?: (targetPath: string) => Promise<FilesystemUsage | null>;
  readonly processScan?: () => Promise<ProcPathScan | null>;
  readonly namedPaths?: NamedPathSources;
}

function result(
  dryRun: boolean,
  buildDirs: number,
  totals: CargoReapTotals,
  aborted: string | null,
): ReaperCargoResult {
  return {
    dry_run: dryRun,
    build_dirs: buildDirs,
    removed: totals.removed,
    removed_bytes: totals.removedBytes,
    incremental: totals.incremental,
    incremental_bytes: totals.incrementalBytes,
    skipped_in_use: totals.skippedInUse,
    aborted_reason: aborted,
    items: totals.items.slice(0, MAX_CARGO_ITEMS),
  };
}

export async function reapCargo(options: CargoReapOptions): Promise<ReaperCargoResult> {
  const totals: CargoReapTotals = {
    removed: 0,
    removedBytes: 0,
    incremental: 0,
    incrementalBytes: 0,
    skippedInUse: 0,
    items: [],
  };
  const builds = await findBuildDirs(
    options.roots,
    await toolchainHomes(options.homeDir, options.env),
  );
  if (builds.length === 0) return result(options.dryRun, 0, totals, null);
  const runProcessScan =
    options.processScan ??
    (() =>
      scanProcessPaths({ uid: options.uid, platform: options.platform, includeMappings: true }));
  const live = await runProcessScan();
  if (!trustedScan(live)) {
    const reason = live === null ? "the live-process scan failed" : "read no process but this one";
    options.log(`Cargo: ${reason}; nothing removed.`);
    return result(options.dryRun, builds.length, totals, reason);
  }
  const liveGuard = new PathGuard(live.paths);
  const namedGuard = new PathGuard(
    await serviceNamedPaths(options.namedPaths ?? { homeDir: options.homeDir }),
  );
  const cutFull = options.nowMs - (options.fullDays ?? CARGO_FULL_DAYS) * DAY_MS;
  const cutIncr = options.nowMs - (options.incrementalDays ?? CARGO_INCREMENTAL_DAYS) * DAY_MS;
  const survivorsByDev = new Map<
    number,
    Array<{ readonly path: string; readonly blocks: number; readonly dryRunIncrBytes: number }>
  >();
  const dryRunFreedByDev = new Map<number, number>();

  for (const bd of builds) {
    const st = await lstatOrNull(bd);
    if (st === null || st.uid !== options.uid) continue;
    const reason = liveGuard.holdsLivePath(bd)
      ? "a process uses it"
      : namedGuard.holdsLivePath(bd)
        ? "a service names it"
        : (await holdsMount(bd))
          ? "it holds a mount point"
          : "";
    if (reason) {
      totals.skippedInUse += 1;
      pushCargoItem(totals, { kind: "build-dir", action: "skipped", path: bd, reason });
      continue;
    }
    if (await hasRecentEntry(bd, cutFull)) {
      const beforeIncrBytes = totals.incrementalBytes;
      const profiles = await profileDirs(bd);
      await reapIncremental(profiles, cutIncr, options.dryRun, totals);
      await reapBuildScriptOutputs(profiles, cutIncr, options.dryRun, totals);
      await reapDepsArtifacts(profiles, cutIncr, options.dryRun, totals);
      const dryRunIncrBytes = options.dryRun
        ? Math.max(0, totals.incrementalBytes - beforeIncrBytes)
        : 0;
      if (dryRunIncrBytes > 0) {
        dryRunFreedByDev.set(st.dev, (dryRunFreedByDev.get(st.dev) ?? 0) + dryRunIncrBytes);
      }
      const list = survivorsByDev.get(st.dev) ?? [];
      list.push({ path: bd, blocks: st.blocks, dryRunIncrBytes });
      survivorsByDev.set(st.dev, list);
      continue;
    }
    const freed = await emptyBuildDir({
      bd,
      rootBlocks: st.blocks,
      totalBytes: await diskBytes(bd),
      dryRun: options.dryRun,
      totals,
    });
    if (options.dryRun && freed !== null && freed > 0) {
      dryRunFreedByDev.set(st.dev, (dryRunFreedByDev.get(st.dev) ?? 0) + freed);
    }
  }

  await reapUnderDiskPressure({
    survivorsByDev,
    dryRunFreedByDev,
    nowMs: options.nowMs,
    dryRun: options.dryRun,
    log: options.log,
    ...(options.pressureHighWaterPct !== undefined
      ? { highWaterPct: options.pressureHighWaterPct }
      : {}),
    ...(options.pressureLowWaterPct !== undefined
      ? { lowWaterPct: options.pressureLowWaterPct }
      : {}),
    ...(options.pressureMinIdleMs !== undefined ? { minIdleMs: options.pressureMinIdleMs } : {}),
    ...(options.statFs !== undefined ? { statFs: options.statFs } : {}),
    refreshProcessScan: runProcessScan,
    totals,
    surfaceIdleMtime,
    emptyBuildDir,
  });

  options.log(
    `Cargo${options.dryRun ? " (dry run)" : ""}: ${builds.length} build folders; ${totals.removed} emptied, ` +
      `${totals.incremental} stale artifacts removed, ${totals.skippedInUse} skipped in use`,
  );
  return result(options.dryRun, builds.length, totals, null);
}
