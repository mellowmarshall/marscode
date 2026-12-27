import { DEFAULT_HOST_PREFERENCE_WEIGHT, normalizeCiHostWeight } from "./ciHostPreferences.ts";

export interface RouteCandidateInput {
  readonly name: string;
  readonly kind: "local" | "remote";
  readonly busy: number;
  readonly cores: number;
  readonly active: number;
  readonly limit: number;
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
 * Ranks eligible CI hosts using MarsCode's preference-weighted free-core model: room before full,
 * higher `weight * freeCores` (or projected share when full), then `freeCores`, priority, LRU, index.
 */
export function compareRouteTarget(a: RankedRouteCandidate, b: RankedRouteCandidate): number {
  const aFull = a.c.active === 0 && a.c.busy < a.c.limit ? 0 : 1;
  const bFull = b.c.active === 0 && b.c.busy < b.c.limit ? 0 : 1;
  if (aFull !== bFull) return aFull - bFull;

  if (aFull === 0) {
    const aFree = Math.max(0, a.c.cores - a.c.busy);
    const bFree = Math.max(0, b.c.cores - b.c.busy);
    const weightedDiff = b.weight * bFree - a.weight * aFree;
    if (weightedDiff !== 0) return weightedDiff;
    if (aFree !== bFree) return bFree - aFree;
  } else {
    const aEffBusy = a.c.busy + a.c.active * Math.max(1, Math.floor(a.c.cores / 2));
    const bEffBusy = b.c.busy + b.c.active * Math.max(1, Math.floor(b.c.cores / 2));
    // Exact BigInt cross-multiplication for (weight * cores^2) / (cores + effBusy).
    const aNum = BigInt(a.weight) * BigInt(a.c.cores) * BigInt(a.c.cores);
    const aDen = BigInt(Math.max(1, a.c.cores + aEffBusy));
    const bNum = BigInt(b.weight) * BigInt(b.c.cores) * BigInt(b.c.cores);
    const bDen = BigInt(Math.max(1, b.c.cores + bEffBusy));
    const lhs = bNum * aDen;
    const rhs = aNum * bDen;
    if (lhs !== rhs) return lhs > rhs ? 1 : -1;
  }

  if (a.rank !== b.rank) return a.rank - b.rank;
  if (a.seq !== b.seq) return a.seq - b.seq;
  return a.idx - b.idx;
}
