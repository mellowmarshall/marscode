import * as NodeOS from "node:os";

export const DEFAULT_MAX_CI_WORKERS = 16;

export interface CiWorkerBudget {
  /** Load-aware CPU core budget for this CI job (`2..N`, or `1` on a 1-core host). */
  readonly cores: number;
  /** Recommended parallel suite/task worker count (`2..min(cores, maxWorkers)`, or `1` on a 1-core host). */
  readonly workers: number;
}

export interface ComputeCiWorkerBudgetInput {
  readonly cores: number;
  readonly busy: number;
  /** Other active CI jobs currently assigned to the same host (excluding this job). */
  readonly activeJobs?: number | undefined;
  readonly maxWorkers?: number | undefined;
}

function systemReserveCores(totalCores: number): number {
  if (totalCores >= 16) return 2;
  if (totalCores >= 6) return 1;
  return 0;
}

/**
 * Computes a bounded `2..N` per-device CI concurrency budget from total host cores, live busy
 * cores, and concurrent CI jobs on that host.
 */
export function computeCiWorkerBudget(input: ComputeCiWorkerBudgetInput): CiWorkerBudget {
  const totalCores = Number.isFinite(input.cores) ? Math.max(1, Math.floor(input.cores)) : 1;
  const minFloor = Math.min(2, totalCores);
  const reserve = systemReserveCores(totalCores);
  const usable = Math.max(minFloor, totalCores - reserve);
  const liveBusy =
    Number.isFinite(input.busy) && input.busy > 0
      ? Math.min(totalCores, Math.floor(input.busy))
      : 0;
  const otherActive =
    typeof input.activeJobs === "number" &&
    Number.isFinite(input.activeJobs) &&
    input.activeJobs > 0
      ? Math.floor(input.activeJobs)
      : 0;
  const maxWorkers =
    typeof input.maxWorkers === "number" &&
    Number.isFinite(input.maxWorkers) &&
    input.maxWorkers >= 1
      ? Math.floor(input.maxWorkers)
      : DEFAULT_MAX_CI_WORKERS;

  const headroom = Math.max(0, totalCores - liveBusy - reserve);
  const fairShare = Math.floor(usable / (1 + otherActive));
  const ciCores = Math.max(minFloor, Math.min(usable, headroom, fairShare));
  const workerFloor = Math.min(minFloor, maxWorkers);
  const ciWorkers = Math.max(workerFloor, Math.min(ciCores, maxWorkers, Math.floor(ciCores / 2)));
  return { cores: ciCores, workers: ciWorkers };
}

/** Computes a load-aware worker budget for this local host when no fleet telemetry sample exists. */
export function computeLocalCiWorkerBudget(activeJobs = 0): CiWorkerBudget {
  const cores = Math.max(1, NodeOS.availableParallelism());
  const load1 = NodeOS.loadavg()[0] ?? 0;
  const busy = Number.isFinite(load1) && load1 > 0 ? Math.ceil(load1 - 1e-9) : 0;
  return computeCiWorkerBudget({ cores, busy, activeJobs });
}
