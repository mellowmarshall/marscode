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
  readonly cardIds?: Readonly<Record<string, string>>;
  readonly inWorkspace?: boolean;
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

export interface MrpRunMeta {
  readonly runId: string | null;
  readonly command: string | null;
  readonly createdUtc: string | null;
  readonly repoSha: string | null;
  readonly repoDirty: boolean | null;
  readonly initMode: string | null;
  readonly schemaVersion: string | number | null;
  readonly cardsFingerprint: string | null;
  readonly toolchain: Readonly<Record<string, unknown>> | null;
}

export interface MrpParamCount {
  readonly total: number | null;
  readonly nonembed: number | null;
  readonly embeddings: number | null;
  readonly byComponent: Readonly<Record<string, number>>;
}

export interface MrpTrainerStateSummary {
  readonly globalStep: number | null;
  readonly maxSteps: number | null;
  readonly epoch: number | null;
  readonly evalSteps: number | null;
  readonly bestMetric: number | null;
  readonly bestGlobalStep: number | null;
  readonly bestModelCheckpoint: string | null;
}

export interface MrpRunCardsResponse {
  readonly runId: string;
  readonly cardIds: Readonly<Record<string, string>>;
  readonly cards: Readonly<Record<string, unknown>>;
  readonly meta: MrpRunMeta | null;
  readonly paramCount: MrpParamCount | null;
  readonly trainerState: MrpTrainerStateSummary | null;
  readonly optimizerAudit: Readonly<Record<string, unknown>> | null;
}

export interface MrpWorkspaceCard {
  readonly id: string;
  readonly name: string;
  readonly group: string | null;
  readonly relativePath: string;
  readonly updatedAtMs: number;
  readonly summary: string | null;
  readonly inWorkspace: boolean;
  readonly data: unknown;
}

export interface MrpWorkspaceCardsResponse {
  readonly cards: ReadonlyArray<MrpWorkspaceCard>;
  readonly truncated: boolean;
}

export type MrpPanelTab = "metrics" | "cards";

export const MRP_PRIORITY_METRICS: ReadonlyArray<string> = [
  "loss",
  "ce",
  "ce_step",
  "val_loss",
  "eval_loss",
  "fwd_loss",
  "rollout_loss",
  "contrast_loss",
  "lr",
  "grad_norm",
  "wall_tok_per_sec",
  "acc_ema",
  "system_vram_gb",
  "peak_gb",
  "epoch",
];

export const MRP_POLL_INTERVAL_OPTIONS: ReadonlyArray<number> = [500, 1000, 2000, 5000];
