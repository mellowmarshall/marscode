// Wire types shared by the MRP training-run discovery, tailer, and `/api/devtools/mrp/*` routes.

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

export type MrpSseEvent =
  | ({ readonly type: "snapshot" } & MrpRunMetricsResponse)
  | ({ readonly type: "run_reset" } & MrpRunMetricsResponse)
  | {
      readonly type: "metrics_append";
      readonly run: MrpRunSummary;
      readonly points: ReadonlyArray<MrpMetricPoint>;
      readonly metricKeys: ReadonlyArray<string>;
      readonly totalRows: number;
    }
  | { readonly type: "runs_changed"; readonly runs: ReadonlyArray<MrpRunSummary> }
  | { readonly type: "run_missing"; readonly runId: string };

/** Server-side record that binds a public `runId` to a validated metrics file path. */
export interface MrpRunEntry {
  readonly runId: string;
  readonly name: string;
  readonly group: string | null;
  readonly root: string;
  readonly runDir: string;
  readonly metricsPath: string;
  readonly inWorkspace?: boolean;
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

export const MRP_KEY_METRICS = [
  "loss",
  "ce",
  "ce_step",
  "lr",
  "grad_norm",
  "wall_tok_per_sec",
  "acc_ema",
  "system_vram_gb",
  "peak_gb",
  "val_loss",
  "eval_loss",
  "fwd_loss",
  "rollout_loss",
  "contrast_loss",
  "epoch",
] as const;

export const MRP_RUN_ID_RE = /^[A-Za-z0-9._-]{1,96}$/;
export const MRP_DEFAULT_MAX_POINTS = 1500;
export const MRP_MAX_POINTS_LIMIT = 5000;
