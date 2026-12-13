// oxlint-disable effecttsgo/node-builtin-import -- Active Cargo artifact pruning and single-pass idle target inspection for ReaperCargo.
import type * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { diskBytes, forceRemove, hasRecentEntry } from "./ReaperTreeOps.ts";
import type { ReaperCargoItem } from "./ReaperTypes.ts";

export const MAX_CARGO_ITEMS = 200;

const SESSION_RE = /^.+-[0-9a-z]+$/;
const HEX16_RE = /^[0-9a-f]{16}$/;
const FLAT_BUILD_RE = /^(.+)-[0-9a-f]{16}$/;
const DEPS_HASH_RE = /^(.+)-([0-9a-f]{16})(\..+)?$/;
const KEEP_NESTED_BUILD_HASHES = 3;
const KEEP_FLAT_BUILD_HASHES = 4;
const KEEP_DEPS_HASHES_PER_CRATE = 2;
const LSTAT_BATCH_SIZE = 64;
const MAX_PRESSURE_SCAN_ENTRIES = 500_000;

export interface CargoReapTotals {
  removed: number;
  removedBytes: number;
  incremental: number;
  incrementalBytes: number;
  skippedInUse: number;
  items: ReaperCargoItem[];
}

interface IdleBuildStats {
  readonly newestMtimeMs: number;
  readonly bytes: number;
}

const lstatOrNull = (p: string) => NodeFSP.lstat(p).catch(() => null);
const isPlainDir = async (p: string) => (await lstatOrNull(p))?.isDirectory() === true;

export function pushCargoItem(totals: CargoReapTotals, item: ReaperCargoItem): void {
  if (totals.items.length < MAX_CARGO_ITEMS) totals.items.push(item);
}

async function restoreMtime(
  dir: string,
  stat: { atimeMs: number; mtimeMs: number },
): Promise<void> {
  await NodeFSP.utimes(dir, stat.atimeMs / 1000, stat.mtimeMs / 1000).catch(() => undefined);
}

export async function reapIncremental(
  profiles: ReadonlyArray<string>,
  cutoff: number,
  dryRun: boolean,
  totals: CargoReapTotals,
): Promise<void> {
  for (const profile of profiles) {
    const incr = NodePath.join(profile, "incremental");
    const incrStat = await lstatOrNull(incr);
    if (incrStat?.isDirectory() !== true) continue;
    let removedAny = false;
    for (const name of (await NodeFSP.readdir(incr).catch(() => [] as string[])).toSorted()) {
      const session = NodePath.join(incr, name);
      if (!SESSION_RE.test(name) || !(await isPlainDir(session))) continue;
      if (await hasRecentEntry(session, cutoff)) continue;
      const bytes = await diskBytes(session);
      if (!dryRun && !(await forceRemove(session))) continue;
      removedAny = true;
      totals.incremental += 1;
      totals.incrementalBytes += bytes;
      pushCargoItem(totals, {
        kind: "incremental",
        action: dryRun ? "would-remove" : "removed",
        path: session,
        bytes,
      });
    }
    if (removedAny && !dryRun) await restoreMtime(incr, incrStat);
  }
}

async function pruneStaleBuildGroup(
  entries: Array<{ readonly path: string; readonly mtimeMs: number }>,
  keepCount: number,
  cutoff: number,
  dryRun: boolean,
  totals: CargoReapTotals,
): Promise<boolean> {
  if (entries.length <= keepCount) return false;
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let removedAny = false;
  for (const entry of entries.slice(keepCount)) {
    if (await hasRecentEntry(entry.path, cutoff)) continue;
    const bytes = await diskBytes(entry.path);
    if (!dryRun && !(await forceRemove(entry.path))) continue;
    removedAny = true;
    totals.incremental += 1;
    totals.incrementalBytes += bytes;
    pushCargoItem(totals, {
      kind: "build-script",
      action: dryRun ? "would-remove" : "removed",
      path: entry.path,
      bytes,
    });
  }
  return removedAny;
}

export async function reapBuildScriptOutputs(
  profiles: ReadonlyArray<string>,
  cutoff: number,
  dryRun: boolean,
  totals: CargoReapTotals,
): Promise<void> {
  for (const profile of profiles) {
    const buildRoot = NodePath.join(profile, "build");
    const buildStat = await lstatOrNull(buildRoot);
    if (buildStat?.isDirectory() !== true) continue;
    let removedRoot = false;
    const flatGroups = new Map<
      string,
      Array<{ readonly path: string; readonly mtimeMs: number }>
    >();
    for (const name of (await NodeFSP.readdir(buildRoot).catch(() => [] as string[])).toSorted()) {
      const child = NodePath.join(buildRoot, name);
      const st = await lstatOrNull(child);
      if (st?.isDirectory() !== true) continue;
      const flat = FLAT_BUILD_RE.exec(name);
      if (flat) {
        const list = flatGroups.get(flat[1]!) ?? [];
        list.push({ path: child, mtimeMs: st.mtimeMs });
        flatGroups.set(flat[1]!, list);
        continue;
      }
      const nested: Array<{ readonly path: string; readonly mtimeMs: number }> = [];
      for (const sub of (await NodeFSP.readdir(child).catch(() => [] as string[])).toSorted()) {
        if (!HEX16_RE.test(sub)) continue;
        const subPath = NodePath.join(child, sub);
        const subStat = await lstatOrNull(subPath);
        if (subStat?.isDirectory() === true) {
          nested.push({ path: subPath, mtimeMs: subStat.mtimeMs });
        }
      }
      if (await pruneStaleBuildGroup(nested, KEEP_NESTED_BUILD_HASHES, cutoff, dryRun, totals)) {
        removedRoot = true;
        if (!dryRun) await restoreMtime(child, st);
      }
    }
    for (const group of flatGroups.values()) {
      if (await pruneStaleBuildGroup(group, KEEP_FLAT_BUILD_HASHES, cutoff, dryRun, totals)) {
        removedRoot = true;
      }
    }
    if (removedRoot && !dryRun) await restoreMtime(buildRoot, buildStat);
  }
}

export async function reapDepsArtifacts(
  profiles: ReadonlyArray<string>,
  cutIncr: number,
  dryRun: boolean,
  totals: CargoReapTotals,
): Promise<void> {
  for (const profile of profiles) {
    const depsRoot = NodePath.join(profile, "deps");
    const depsStat = await lstatOrNull(depsRoot);
    if (depsStat?.isDirectory() !== true) continue;
    const groups = new Map<
      string,
      Array<{ readonly path: string; readonly mtimeMs: number; readonly bytes: number }>
    >();
    for (const name of (await NodeFSP.readdir(depsRoot).catch(() => [] as string[])).toSorted()) {
      if (name.startsWith(".")) continue;
      const filePath = NodePath.join(depsRoot, name);
      const st = await lstatOrNull(filePath);
      if (st?.isFile() !== true || st.nlink > 1) continue;
      const match = DEPS_HASH_RE.exec(name);
      if (!match) continue;
      const key = `${match[1]!}\0${match[3] ?? ""}`;
      const list = groups.get(key) ?? [];
      list.push({ path: filePath, mtimeMs: st.mtimeMs, bytes: st.blocks * 512 });
      groups.set(key, list);
    }
    const candidates: Array<{ readonly path: string; readonly bytes: number }> = [];
    for (const items of groups.values()) {
      if (items.length <= KEEP_DEPS_HASHES_PER_CRATE) continue;
      items.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const item of items.slice(KEEP_DEPS_HASHES_PER_CRATE)) {
        if (item.mtimeMs < cutIncr) candidates.push(item);
      }
    }
    let removedAny = false;
    for (const item of candidates) {
      if (!dryRun && !(await forceRemove(item.path))) continue;
      removedAny = true;
      totals.incremental += 1;
      totals.incrementalBytes += item.bytes;
      pushCargoItem(totals, {
        kind: "deps",
        action: dryRun ? "would-remove" : "removed",
        path: item.path,
        bytes: item.bytes,
      });
    }
    if (removedAny && !dryRun) await restoreMtime(depsRoot, depsStat);
  }
}

export async function measureIdleBuildDir(
  root: string,
  cutoffMs: number,
): Promise<IdleBuildStats | null> {
  const rootStat = await lstatOrNull(root);
  if (rootStat?.isDirectory() !== true || rootStat.mtimeMs >= cutoffMs) return null;
  let newestMtimeMs = rootStat.mtimeMs;
  let totalBytes = rootStat.blocks * 512;
  let seen = 0;
  const inodes = new Set<string>();
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let children: Array<NodeFS.Dirent>;
    try {
      children = await NodeFSP.readdir(dir, { withFileTypes: true });
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException)?.code === "ENOENT") continue;
      return null;
    }
    seen += children.length;
    if (seen > MAX_PRESSURE_SCAN_ENTRIES) return null;
    for (let offset = 0; offset < children.length; offset += LSTAT_BATCH_SIZE) {
      const slice = children.slice(offset, offset + LSTAT_BATCH_SIZE);
      const paths = slice.map((child) => NodePath.join(dir, child.name));
      const stats = await Promise.all(
        paths.map(async (childPath) => {
          try {
            return { stat: await NodeFSP.lstat(childPath), code: null as string | null };
          } catch (cause) {
            return { stat: null, code: (cause as NodeJS.ErrnoException)?.code ?? "UNKNOWN" };
          }
        }),
      );
      for (let i = 0; i < slice.length; i += 1) {
        const entry = slice[i]!;
        const childPath = paths[i]!;
        const res = stats[i]!;
        if (res.stat === null) {
          if (res.code === "ENOENT") continue;
          return null;
        }
        const st = res.stat;
        if (st.mtimeMs >= cutoffMs) return null;
        if (st.mtimeMs > newestMtimeMs) newestMtimeMs = st.mtimeMs;
        if (st.nlink > 1 && !st.isDirectory()) {
          const key = `${st.dev}:${st.ino}`;
          if (!inodes.has(key)) {
            inodes.add(key);
            totalBytes += st.blocks * 512;
          }
        } else {
          totalBytes += st.blocks * 512;
        }
        if (entry.isDirectory()) stack.push(childPath);
      }
    }
  }
  return { newestMtimeMs, bytes: totalBytes };
}
