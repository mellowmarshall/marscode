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
 * Explicit numeric `ci.parallel` keeps its declared bound untouched; `ci.parallel: "auto"` uses
 * `ship-queue`'s assigned `SHIP_QUEUE_CI_WORKERS` budget (or host CPU count on local dev runs).
 */
export function effectiveReceiptParallel(
  settings: Readonly<Record<string, unknown>>,
  env: Readonly<Record<string, string | undefined>> = process.env,
): number {
  if (settings.parallel === "auto") {
    const envWorkers = parsePositiveInt(env.SHIP_QUEUE_CI_WORKERS);
    if (envWorkers !== null) return envWorkers;
    return Math.max(2, Math.min(MAX_PARALLEL, NodeOS.availableParallelism()));
  }
  if (
    typeof settings.parallel === "number" &&
    Number.isFinite(settings.parallel) &&
    settings.parallel >= 1
  ) {
    return Math.min(MAX_PARALLEL, Math.floor(settings.parallel));
  }
  return 1;
}
