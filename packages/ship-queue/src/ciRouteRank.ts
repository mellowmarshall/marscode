import type { CiHostEntry } from "./ciHosts.ts";

export interface RouteCandidateInput {
  readonly name: string;
  readonly kind: "local" | "remote";
  readonly busy: number;
  readonly cores: number;
  readonly active: number;
  readonly limit: number;
  /** Host single-thread speed factor from `ci-hosts.json` (defaults to 1). */
  readonly ipcFactor?: number | undefined;
}

export interface RankedRouteCandidate {
  readonly c: RouteCandidateInput;
  readonly ipcMilli: number;
  readonly rank: number;
  readonly seq: number;
  readonly idx: number;
}

/** Converts a valid `ipc_factor` in [0.1, 10] to integer milli-IPC (default 1000) for exact ranking. */
export function normalizeIpcMilli(ipcFactor: number | undefined): number {
  if (
    typeof ipcFactor !== "number" ||
    !Number.isFinite(ipcFactor) ||
    ipcFactor < 0.1 ||
    ipcFactor > 10
  ) {
    return 1000;
  }
  return Math.max(100, Math.min(10_000, Math.round(ipcFactor * 1000)));
}

export function buildHostIpcMap(
  hosts: ReadonlyArray<Pick<CiHostEntry, "name" | "ipc_factor">>,
): ReadonlyMap<string, number> {
  const map = new Map<string, number>();
  for (const h of hosts) {
    if (h.ipc_factor !== undefined) {
      map.set(h.name, normalizeIpcMilli(h.ipc_factor));
    }
  }
  return map;
}

/**
 * Ranks eligible CI hosts: room before full, higher effective free compute (or full throughput
 * share) adjusted by `ipc_factor`, then priority rank, single-thread `ipc_factor`, LRU, and index.
 */
export function compareRouteTarget(a: RankedRouteCandidate, b: RankedRouteCandidate): number {
  const aFull = a.c.active === 0 && a.c.busy < a.c.limit ? 0 : 1;
  const bFull = b.c.active === 0 && b.c.busy < b.c.limit ? 0 : 1;
  if (aFull !== bFull) return aFull - bFull;

  if (aFull === 0) {
    const aFree = Math.max(0, a.c.cores - a.c.busy);
    const bFree = Math.max(0, b.c.cores - b.c.busy);
    const effFreeDiff = bFree * b.ipcMilli - aFree * a.ipcMilli;
    if (effFreeDiff !== 0) return effFreeDiff;
  } else {
    const aEffBusy = a.c.busy + a.c.active * Math.floor(a.c.cores / 2);
    const bEffBusy = b.c.busy + b.c.active * Math.floor(b.c.cores / 2);
    // Exact BigInt cross-multiplication for (cores^2 * ipcMilli) / (cores + effBusy).
    const aNum = BigInt(a.c.cores) * BigInt(a.c.cores) * BigInt(a.ipcMilli);
    const aDen = BigInt(Math.max(1, a.c.cores + aEffBusy));
    const bNum = BigInt(b.c.cores) * BigInt(b.c.cores) * BigInt(b.ipcMilli);
    const bDen = BigInt(Math.max(1, b.c.cores + bEffBusy));
    const lhs = bNum * aDen;
    const rhs = aNum * bDen;
    if (lhs !== rhs) return lhs > rhs ? 1 : -1;
  }

  if (a.rank !== b.rank) return a.rank - b.rank;
  if (a.ipcMilli !== b.ipcMilli) return b.ipcMilli - a.ipcMilli;
  if (a.seq !== b.seq) return a.seq - b.seq;
  return a.idx - b.idx;
}
