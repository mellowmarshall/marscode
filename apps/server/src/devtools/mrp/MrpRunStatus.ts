// Derives run status, step totals, and headline metrics from a run's last row and sidecar JSON.
import { asRecord } from "./MrpSafeFs.ts";
import { MRP_KEY_METRICS, type MrpRunStatus } from "./MrpTypes.ts";

const LIVE_WINDOW_MS = 90_000;
const MONITOR_FRESH_MS = 10 * 60_000;
const KEY_METRICS_FILL_MIN = 4;
const KEY_METRICS_FILL_MAX = 6;
const STEP_TOTAL_KEYS = ["total_steps", "max_steps", "num_steps", "steps"];
const NON_METRIC_KEYS = new Set([
  "step",
  "global_step",
  "absolute_step",
  "max_steps",
  "total_steps",
  "total_epochs",
  "schema_version",
  "progress_pct",
  "eta_s",
  "elapsed_s",
]);
const COMPLETED_STATES = new Set([
  "completed",
  "complete",
  "done",
  "finished",
  "succeeded",
  "success",
  "stopped",
  "failed",
  "crashed",
]);
const ACTIVE_STATES = new Set(["running", "active", "live", "training", "started"]);
const FINISHED_AT_KEYS = ["finished_at", "completed_at", "ended_at", "end_time"];

function stringField(rec: Record<string, unknown>, keys: ReadonlyArray<string>): string | null {
  for (const key of keys) {
    const v = rec[key];
    if (typeof v === "string" && v) return v.toLowerCase();
  }
  return null;
}

function numberField(rec: Record<string, unknown>, keys: ReadonlyArray<string>): number | null {
  for (const key of keys) {
    const v = rec[key];
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return null;
}

export function deriveRunStatus(input: {
  readonly nowMs: number;
  readonly mtimeMs: number;
  readonly latestStep: number | null;
  readonly totalSteps: number | null;
  readonly monitorRec: Record<string, unknown> | null;
  readonly monitorMtimeMs: number | null;
  readonly manifestRec: Record<string, unknown> | null;
}): MrpRunStatus {
  const { monitorRec, manifestRec } = input;
  const monitorState = monitorRec ? stringField(monitorRec, ["status", "state", "phase"]) : null;
  const manifestState = manifestRec ? stringField(manifestRec, ["status", "state"]) : null;
  if (monitorState !== null && COMPLETED_STATES.has(monitorState)) return "completed";
  if (manifestState !== null && COMPLETED_STATES.has(manifestState)) return "completed";
  if (manifestRec !== null && FINISHED_AT_KEYS.some((k) => (manifestRec[k] ?? null) !== null)) {
    return "completed";
  }
  if (input.nowMs - input.mtimeMs <= LIVE_WINDOW_MS) return "live";
  const monitorFresh =
    input.monitorMtimeMs !== null && input.nowMs - input.monitorMtimeMs <= MONITOR_FRESH_MS;
  if (monitorFresh && monitorState !== null && ACTIVE_STATES.has(monitorState)) return "live";
  if (
    input.totalSteps !== null &&
    input.latestStep !== null &&
    input.latestStep >= input.totalSteps - 1
  ) {
    return "completed";
  }
  return "idle";
}

/** Known key metrics first; sparse rows are topped up with other numeric keys so custom runs show something. */
export function pickKeyMetrics(metrics: Readonly<Record<string, number>>): Record<string, number> {
  const out: Record<string, number> = {};
  let count = 0;
  for (const key of MRP_KEY_METRICS) {
    const v = metrics[key];
    if (v === undefined) continue;
    out[key] = v;
    count += 1;
  }
  if (count >= KEY_METRICS_FILL_MIN) return out;
  for (const [key, v] of Object.entries(metrics)) {
    if (count >= KEY_METRICS_FILL_MAX) break;
    if (key in out || NON_METRIC_KEYS.has(key) || !Number.isFinite(v)) continue;
    out[key] = v;
    count += 1;
  }
  return out;
}

export function resolveTotalSteps(
  manifestRec: Record<string, unknown> | null,
  monitorRec: Record<string, unknown> | null,
  lastMetrics: Readonly<Record<string, number>> | undefined,
): number | null {
  const runCard = asRecord(asRecord(manifestRec?.cards)?.run);
  const fromRow = lastMetrics ? numberField(lastMetrics, ["max_steps", "total_steps"]) : null;
  return (
    (manifestRec ? numberField(manifestRec, STEP_TOTAL_KEYS) : null) ??
    (runCard ? numberField(runCard, STEP_TOTAL_KEYS) : null) ??
    (monitorRec ? numberField(monitorRec, ["total_steps", "max_steps"]) : null) ??
    (fromRow !== null && fromRow > 0 ? fromRow : null)
  );
}
