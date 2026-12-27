import type { CiHostsManifest } from "./ciHosts.ts";
import { DEFAULT_HOST_PREFERENCE_WEIGHT, normalizeCiHostWeight } from "./ciHostPreferences.ts";
import { computeCiWorkerBudget } from "./ciWorkerBudget.ts";

/** Max time a job waits for a significantly faster busy host before running on a starved `full` host. */
export const FULL_CONTENTION_WAIT_MS = 180_000;
const MIN_EFFECTIVE_CORES_NO_WAIT = 4;
const MIN_FASTER_EFFECTIVE_CORES = 6;
const MIN_FASTER_SPEEDUP_RATIO = 2;

export interface RouteCandidateInput {
  readonly name: string;
  readonly kind: "local" | "remote";
  readonly busy: number;
  readonly cores: number;
  readonly active: number;
  readonly limit: number;
  /** Single-core throughput multiplier from `ci-hosts.json` (defaults to `1.0`). */
  readonly ipcFactor?: number | undefined;
  /** MarsCode Load Balancing host preference weight (`100` Prefer, `50` Normal, `25` Less often, `0`->`1` Manual). */
  readonly weight?: number | undefined;
}

export interface RankedRouteCandidate {
  readonly c: RouteCandidateInput;
  readonly weight: number;
  readonly rank: number;
  readonly seq: number;
  readonly idx: number;
}

export interface QualifiedLoadSummary {
  readonly name: string;
  readonly cores: number;
  readonly onBattery: boolean;
  readonly ipcFactor?: number | undefined;
}

export interface ActiveRouteLease {
  readonly jobId: string;
  readonly host: string;
  readonly routedAtSec: number;
  readonly ciDone: boolean;
}

/** Room limit for a host: fewer than half its cores busy (minimum 1). */
export function computeHostRoomLimit(cores: number): number {
  return Math.max(1, Math.floor(Math.max(1, cores) / 2));
}

/** Counts CI runs on `hostName` routed after `cutoffEpochSec` (matching `"local"` when local). */
export function countYoungActiveRoutes(
  leases: ReadonlyArray<ActiveRouteLease>,
  hostName: string,
  cutoffEpochSec: number,
  isLocal = false,
): number {
  return leases.filter(
    (l) =>
      !l.ciDone &&
      l.routedAtSec > cutoffEpochSec &&
      (l.host === hostName || (isLocal && l.host === "local")),
  ).length;
}

/** Counts all unfinished CI runs currently assigned to `hostName` (matching `"local"` when local). */
export function countActiveRoutesOnHost(
  leases: ReadonlyArray<ActiveRouteLease>,
  hostName: string,
  isLocal = false,
): number {
  return leases.filter((l) => !l.ciDone && (l.host === hostName || (isLocal && l.host === "local")))
    .length;
}

export function normalizeIpcFactor(raw: number | undefined): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return 1;
  return Math.min(10, Math.max(0.1, raw));
}

function ipcMilli(raw: number | undefined): bigint {
  return BigInt(Math.round(normalizeIpcFactor(raw) * 1000));
}

export function resolveCandidateWeight(
  name: string,
  explicitWeight: number | undefined,
  hostWeights?: ReadonlyMap<string, number> | undefined,
): number {
  if (explicitWeight !== undefined) return normalizeCiHostWeight(explicitWeight);
  const mapped = hostWeights?.get(name);
  return mapped !== undefined ? normalizeCiHostWeight(mapped) : DEFAULT_HOST_PREFERENCE_WEIGHT;
}

/**
 * Ranks eligible CI hosts using MarsCode's preference- and IPC-weighted throughput model: room
 * before full, higher `weight * ipc * freeCores` (or projected IPC-weighted share when full),
 * then raw effective free cores, priority, LRU, index.
 */
export function compareRouteTarget(a: RankedRouteCandidate, b: RankedRouteCandidate): number {
  const aFull = a.c.active === 0 && a.c.busy < a.c.limit ? 0 : 1;
  const bFull = b.c.active === 0 && b.c.busy < b.c.limit ? 0 : 1;
  if (aFull !== bFull) return aFull - bFull;

  const aIpc = ipcMilli(a.c.ipcFactor);
  const bIpc = ipcMilli(b.c.ipcFactor);

  if (aFull === 0) {
    const aFree = BigInt(Math.max(0, a.c.cores - a.c.busy));
    const bFree = BigInt(Math.max(0, b.c.cores - b.c.busy));
    const aWeighted = BigInt(a.weight) * aIpc * aFree;
    const bWeighted = BigInt(b.weight) * bIpc * bFree;
    if (bWeighted !== aWeighted) return bWeighted > aWeighted ? 1 : -1;
    const aEffFree = aIpc * aFree;
    const bEffFree = bIpc * bFree;
    if (bEffFree !== aEffFree) return bEffFree > aEffFree ? 1 : -1;
  } else {
    const aEffBusy = a.c.busy + a.c.active * Math.max(1, Math.floor(a.c.cores / 2));
    const bEffBusy = b.c.busy + b.c.active * Math.max(1, Math.floor(b.c.cores / 2));
    // Exact BigInt cross-multiplication for (weight * ipc * cores^2) / (cores + effBusy).
    const aNum = BigInt(a.weight) * aIpc * BigInt(a.c.cores) * BigInt(a.c.cores);
    const aDen = BigInt(Math.max(1, a.c.cores + aEffBusy));
    const bNum = BigInt(b.weight) * bIpc * BigInt(b.c.cores) * BigInt(b.c.cores);
    const bDen = BigInt(Math.max(1, b.c.cores + bEffBusy));
    const lhs = bNum * aDen;
    const rhs = aNum * bDen;
    if (lhs !== rhs) return lhs > rhs ? 1 : -1;
  }

  if (a.rank !== b.rank) return a.rank - b.rank;
  if (a.seq !== b.seq) return a.seq - b.seq;
  return a.idx - b.idx;
}

/**
 * When the best available host is already `full` and starved (`effectiveBudget < 4c`), returns the
 * fastest AC-powered qualified host whose uncontended capacity is >=2x larger (and >=6c), bounded
 * by `FULL_CONTENTION_WAIT_MS` so jobs never starve.
 */
export function findFasterHostToWaitFor(input: {
  readonly selectedVerdict: "room" | "full";
  readonly selectedBudgetCores: number;
  readonly selectedIpcFactor?: number | undefined;
  readonly candidates: ReadonlyArray<QualifiedLoadSummary>;
  readonly waitElapsedMs: number;
}): { readonly name: string; readonly cores: number; readonly effectiveRoomCores: number } | null {
  if (input.selectedVerdict !== "full") return null;
  if (input.waitElapsedMs >= FULL_CONTENTION_WAIT_MS) return null;
  const selectedEff =
    Math.max(1, input.selectedBudgetCores) * normalizeIpcFactor(input.selectedIpcFactor);
  if (selectedEff >= MIN_EFFECTIVE_CORES_NO_WAIT) return null;

  const threshold = Math.max(MIN_FASTER_EFFECTIVE_CORES, selectedEff * MIN_FASTER_SPEEDUP_RATIO);
  let best: {
    readonly name: string;
    readonly cores: number;
    readonly effectiveRoomCores: number;
  } | null = null;
  for (const c of input.candidates) {
    if (c.onBattery) continue;
    const roomCores = computeCiWorkerBudget({ cores: c.cores, busy: 0, activeJobs: 0 }).cores;
    const effRoom = roomCores * normalizeIpcFactor(c.ipcFactor);
    if (effRoom >= threshold && (!best || effRoom > best.effectiveRoomCores)) {
      best = { name: c.name, cores: c.cores, effectiveRoomCores: effRoom };
    }
  }
  return best;
}

export function buildHostPriorityMap(manifest: CiHostsManifest): ReadonlyMap<string, number> {
  const map = new Map<string, number>();
  for (const h of manifest.hosts) {
    if (typeof h.priority === "number" && Number.isInteger(h.priority) && h.priority >= 1) {
      map.set(h.name, h.priority);
    }
  }
  return map;
}

export function hostPriorityRank(host: string, priorities: ReadonlyMap<string, number>): number {
  const explicit = priorities.get(host);
  if (explicit !== undefined) return explicit;
  let maxRank = 3;
  for (const val of priorities.values()) {
    if (val > maxRank) maxRank = val;
  }
  return priorities.size > 0 ? maxRank + 1 : 4;
}
