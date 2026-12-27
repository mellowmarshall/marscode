import * as NodeOS from "node:os";

const MAX_PARALLEL = 64;

function parsePositiveInt(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isInteger(parsed) && parsed >= 1 ? Math.min(MAX_PARALLEL, parsed) : null;
}

/**
 * Effective worker upper bound for the CI receipt's `durationMs >= sum(checks)/parallel` check.
 * Honors `ship-queue`'s adaptive `SHIP_QUEUE_CI_WORKERS` / `SHIP_QUEUE_CI_CORES` budget so repos
 * opting into adaptive concurrency (with `ci.parallel: "auto"` or a numeric baseline) are never
 * penalized for running faster on idle high-core hosts.
 */
export function effectiveReceiptParallel(
  settings: Readonly<Record<string, unknown>>,
  env: Readonly<Record<string, string | undefined>> = process.env,
): number {
  const envWorkers = parsePositiveInt(env.SHIP_QUEUE_CI_WORKERS);
  const envCores = parsePositiveInt(env.SHIP_QUEUE_CI_CORES);
  const envBudget = Math.max(envWorkers ?? 0, envCores ?? 0);

  if (settings.parallel === "auto") {
    if (envBudget >= 1) return Math.max(2, envBudget);
    return Math.max(2, Math.min(MAX_PARALLEL, NodeOS.availableParallelism()));
  }
  if (
    typeof settings.parallel === "number" &&
    Number.isFinite(settings.parallel) &&
    settings.parallel >= 1
  ) {
    const declared = Math.min(MAX_PARALLEL, Math.floor(settings.parallel));
    return declared >= 2 ? Math.max(declared, envBudget) : 1;
  }
  return 1;
}
