// oxlint-disable effecttsgo/node-builtin-import -- Filesystem disk-pressure detection and LRU eviction of idle Cargo targets.
import * as NodeFSP from "node:fs/promises";

import { formatBytes } from "@t3tools/shared/formatBytes";

import {
  measureIdleBuildDir,
  pushCargoItem,
  type CargoReapTotals,
} from "./ReaperCargoArtifacts.ts";
import { PathGuard } from "./ReaperPathGuard.ts";
import { trustedScan, type ProcPathScan } from "./ReaperProcPaths.ts";
import type { ReaperLog } from "./ReaperTypes.ts";

const HOUR_MS = 3_600_000;
const CARGO_PRESSURE_HIGH_WATER_PCT = 80;
const CARGO_PRESSURE_LOW_WATER_PCT = 70;
const CARGO_PRESSURE_MIN_IDLE_MS = HOUR_MS;

export interface FilesystemUsage {
  readonly totalBytes: number;
  readonly usedBytes: number;
  readonly availBytes?: number;
}

async function defaultStatFs(targetPath: string): Promise<FilesystemUsage | null> {
  try {
    const st = await NodeFSP.statfs(targetPath);
    const totalBytes = st.blocks * st.bsize;
    if (totalBytes <= 0) return null;
    const usedBytes = Math.max(0, (st.blocks - st.bfree) * st.bsize);
    const availBytes = Math.max(0, st.bavail * st.bsize);
    return { totalBytes, usedBytes, availBytes };
  } catch {
    return null;
  }
}

function effectiveTotalBytes(usage: FilesystemUsage): number {
  if (usage.availBytes !== undefined) {
    const effective = usage.usedBytes + usage.availBytes;
    if (effective > 0) return effective;
  }
  return usage.totalBytes;
}

function effectiveUsedPct(usage: FilesystemUsage): number {
  const total = effectiveTotalBytes(usage);
  return total > 0 ? (usage.usedBytes / total) * 100 : 0;
}

export function isPressureCargoCooldownElapsed(input: {
  readonly nowMs: number;
  readonly lastAttemptMs: number | null;
  readonly lastSuccessMs: number | null;
  readonly cooldownMs: number;
}): boolean {
  if (input.lastAttemptMs !== null && input.nowMs - input.lastAttemptMs < input.cooldownMs) {
    return false;
  }
  if (input.lastSuccessMs !== null && input.nowMs - input.lastSuccessMs < input.cooldownMs) {
    return false;
  }
  return true;
}

export async function anyCargoRootUnderPressure(
  roots: ReadonlyArray<string>,
  highWaterPct = CARGO_PRESSURE_HIGH_WATER_PCT,
  statFs: (targetPath: string) => Promise<FilesystemUsage | null> = defaultStatFs,
): Promise<boolean> {
  const seenDevs = new Set<number>();
  for (const root of roots) {
    const st = await NodeFSP.stat(root).catch(() => null);
    if (st?.isDirectory() !== true || seenDevs.has(st.dev)) continue;
    seenDevs.add(st.dev);
    const usage = await statFs(root);
    if (usage !== null && effectiveUsedPct(usage) >= highWaterPct) return true;
  }
  return false;
}

interface DiskPressureReapInput {
  readonly survivorsByDev: ReadonlyMap<
    number,
    ReadonlyArray<{
      readonly path: string;
      readonly blocks: number;
      readonly dryRunIncrBytes: number;
    }>
  >;
  readonly dryRunFreedByDev: ReadonlyMap<number, number>;
  readonly nowMs: number;
  readonly dryRun: boolean;
  readonly log: ReaperLog;
  readonly highWaterPct?: number;
  readonly lowWaterPct?: number;
  readonly minIdleMs?: number;
  readonly statFs?: (targetPath: string) => Promise<FilesystemUsage | null>;
  readonly refreshProcessScan: () => Promise<ProcPathScan | null>;
  readonly totals: CargoReapTotals;
  readonly surfaceIdleMtime: (bd: string, cutoffMs: number) => Promise<number | null>;
  readonly emptyBuildDir: (input: {
    readonly bd: string;
    readonly rootBlocks: number;
    readonly totalBytes: number;
    readonly dryRun: boolean;
    readonly totals: CargoReapTotals;
    readonly reason?: string;
  }) => Promise<number | null>;
}

export async function reapUnderDiskPressure(input: DiskPressureReapInput): Promise<void> {
  const highWaterPct = input.highWaterPct ?? CARGO_PRESSURE_HIGH_WATER_PCT;
  const lowWaterPct = Math.min(input.lowWaterPct ?? CARGO_PRESSURE_LOW_WATER_PCT, highWaterPct);
  const idleCutoff = input.nowMs - (input.minIdleMs ?? CARGO_PRESSURE_MIN_IDLE_MS);
  const statFs = input.statFs ?? defaultStatFs;

  for (const [dev, candidates] of input.survivorsByDev) {
    const first = candidates[0];
    if (!first) continue;
    const rawUsage = await statFs(first.path);
    if (rawUsage === null) continue;
    const dryRunFreed = input.dryRun ? (input.dryRunFreedByDev.get(dev) ?? 0) : 0;
    const adjustedUsed = Math.max(0, rawUsage.usedBytes - dryRunFreed);
    const actualReduction = rawUsage.usedBytes - adjustedUsed;
    const adjustedUsage: FilesystemUsage =
      rawUsage.availBytes !== undefined
        ? {
            totalBytes: rawUsage.totalBytes,
            usedBytes: adjustedUsed,
            availBytes: rawUsage.availBytes + actualReduction,
          }
        : { totalBytes: rawUsage.totalBytes, usedBytes: adjustedUsed };
    const usedPct = effectiveUsedPct(adjustedUsage);
    if (usedPct < highWaterPct) continue;

    const targetUsed = Math.floor((effectiveTotalBytes(adjustedUsage) * lowWaterPct) / 100);
    let remainingToFree = Math.max(0, adjustedUsed - targetUsed);
    if (remainingToFree <= 0) continue;

    const surfaceCandidates: Array<{
      readonly path: string;
      readonly blocks: number;
      readonly dryRunIncrBytes: number;
      readonly surfaceMtimeMs: number;
    }> = [];
    for (const candidate of candidates) {
      const surfaceMtimeMs = await input.surfaceIdleMtime(candidate.path, idleCutoff);
      if (surfaceMtimeMs === null) continue;
      surfaceCandidates.push({
        path: candidate.path,
        blocks: candidate.blocks,
        dryRunIncrBytes: candidate.dryRunIncrBytes,
        surfaceMtimeMs,
      });
    }
    if (surfaceCandidates.length === 0) continue;

    const freshLive = await input.refreshProcessScan();
    if (!trustedScan(freshLive)) {
      const reason =
        freshLive === null ? "the live-process scan failed" : "read no process but this one";
      input.log(`Cargo pressure: ${reason}; skipping pressure eviction.`);
      return;
    }
    const freshLiveGuard = new PathGuard(freshLive.paths);

    surfaceCandidates.sort(
      (a, b) => a.surfaceMtimeMs - b.surfaceMtimeMs || a.path.localeCompare(b.path),
    );

    let evictedCount = 0;
    let evictedBytes = 0;
    for (const candidate of surfaceCandidates) {
      if (remainingToFree <= 0) break;
      if (freshLiveGuard.holdsLivePath(candidate.path)) {
        input.totals.skippedInUse += 1;
        pushCargoItem(input.totals, {
          kind: "build-dir",
          action: "skipped",
          path: candidate.path,
          reason: "a process uses it",
        });
        continue;
      }
      const stats = await measureIdleBuildDir(candidate.path, idleCutoff);
      if (stats === null) continue;
      if (!input.dryRun && (await input.surfaceIdleMtime(candidate.path, idleCutoff)) === null) {
        continue;
      }
      const freed = await input.emptyBuildDir({
        bd: candidate.path,
        rootBlocks: candidate.blocks,
        totalBytes: Math.max(0, stats.bytes - candidate.dryRunIncrBytes),
        dryRun: input.dryRun,
        totals: input.totals,
        reason: "disk-pressure-lru",
      });
      if (freed === null) continue;
      evictedCount += 1;
      evictedBytes += freed;
      remainingToFree -= freed;
    }
    if (evictedCount > 0) {
      input.log(
        `Cargo pressure${input.dryRun ? " (dry run)" : ""} (${usedPct.toFixed(1)}% >= ${highWaterPct}%): ` +
          `${evictedCount} idle build folders evicted (${formatBytes(evictedBytes)})`,
      );
    }
  }
}
