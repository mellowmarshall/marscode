/** Client wire types for `/api/devtools/mrp/*` live training-run graphs. */

export type MrpRunStatus = "live" | "idle" | "completed";

export interface MrpRunSummary {
  readonly runId: string;
  readonly name: string;
  readonly group: string | null;
  readonly status: MrpRunStatus;
  readonly updatedAtMs: number;
  readonly sizeBytes: number;
  readonly latestStep: number | null;
  readonly latestMetrics: Readonly<Record<string, number>>;
  readonly totalSteps: number | null;
}

export interface MrpMetricPoint {
  readonly step: number;
  readonly metrics: Readonly<Record<string, number>>;
}

export interface MrpRunsResponse {
  readonly runs: ReadonlyArray<MrpRunSummary>;
  readonly configuredRoots: ReadonlyArray<string>;
  readonly envRoots: ReadonlyArray<string>;
}

export interface MrpRunMetricsResponse {
  readonly run: MrpRunSummary;
  readonly metricKeys: ReadonlyArray<string>;
  readonly points: ReadonlyArray<MrpMetricPoint>;
  readonly totalRows: number;
  readonly downsampled: boolean;
}

export interface MrpMetricsAppendEvent {
  readonly run: MrpRunSummary;
  readonly points: ReadonlyArray<MrpMetricPoint>;
  readonly metricKeys: ReadonlyArray<string>;
  readonly totalRows: number;
}

export const MRP_PRIORITY_METRICS: ReadonlyArray<string> = [
  "loss",
  "ce",
  "ce_step",
  "lr",
  "grad_norm",
  "wall_tok_per_sec",
  "acc_ema",
  "system_vram_gb",
  "peak_gb",
];

export const MRP_POLL_INTERVAL_OPTIONS: ReadonlyArray<number> = [500, 1000, 2000, 5000];
