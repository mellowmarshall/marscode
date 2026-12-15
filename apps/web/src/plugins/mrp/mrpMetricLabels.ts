/** Human labels, unit-aware formatting, improvement direction, and series colors for MRP metric keys. */
import { formatPercent } from "@t3tools/shared/usageFormat";
import { mSource as m, msg, type Msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import { formatMetricValue, formatStep } from "./mrpChartMath";

type MetricUnit = "plain" | "rate" | "share" | "gigabytes" | "count";

interface MetricSpec {
  readonly label?: string | Msg;
  readonly unit: MetricUnit;
  readonly lowerIsBetter: boolean | null;
  readonly series?: number;
}

const SERIES_COUNT = 6;

const CE: MetricSpec = { label: "CE", unit: "plain", lowerIsBetter: true, series: 1 };
const CE_STEP: MetricSpec = {
  label: msg({ context: "training metric name" })`CE/step`,
  unit: "plain",
  lowerIsBetter: true,
  series: 1,
};
const TOK_RATE: MetricSpec = {
  label: msg({ context: "training metric name" })`Tok/s`,
  unit: "rate",
  lowerIsBetter: false,
  series: 4,
};
const ACCURACY: MetricSpec = {
  label: msg({ context: "training metric name" })`Acc`,
  unit: "share",
  lowerIsBetter: false,
  series: 5,
};
const VRAM: MetricSpec = { label: "VRAM", unit: "gigabytes", lowerIsBetter: null };
const AUX_LOSS_KEYS = ["val_loss", "eval_loss", "fwd_loss", "rollout_loss", "contrast_loss"];
const HEADLINE_KEYS = [
  "loss",
  "ce",
  "ce_step",
  "wall_tok_per_sec",
  "tok_per_sec",
  "lr",
  "grad_norm",
  "acc_ema",
  ...AUX_LOSS_KEYS,
];

const METRIC_SPECS: Readonly<Record<string, MetricSpec>> = {
  loss: {
    label: msg({ context: "training metric name" })`Loss`,
    unit: "plain",
    lowerIsBetter: true,
    series: 0,
  },
  ce: CE,
  ce_step: CE_STEP,
  lr: { label: "LR", unit: "plain", lowerIsBetter: null, series: 2 },
  grad_norm: {
    label: msg({ context: "training metric name" })`Grad`,
    unit: "plain",
    lowerIsBetter: null,
    series: 3,
  },
  wall_tok_per_sec: TOK_RATE,
  tok_per_sec: TOK_RATE,
  acc_ema: ACCURACY,
  accuracy: ACCURACY,
  peak_gb: VRAM,
  system_vram_gb: VRAM,
  epoch: {
    label: msg({ context: "training metric name" })`Epoch`,
    unit: "plain",
    lowerIsBetter: null,
  },
  fp16_overflows: {
    label: msg({ context: "training metric name" })`Overflows`,
    unit: "count",
    lowerIsBetter: true,
  },
  val_loss: { unit: "plain", lowerIsBetter: true, series: 1 },
  eval_loss: { unit: "plain", lowerIsBetter: true, series: 1 },
  fwd_loss: { unit: "plain", lowerIsBetter: true, series: 1 },
  rollout_loss: { unit: "plain", lowerIsBetter: true, series: 5 },
  contrast_loss: { unit: "plain", lowerIsBetter: true, series: 4 },
};

export function metricLabel(key: string, resolve: MessageResolver = m): string {
  const label = METRIC_SPECS[key]?.label;
  if (label !== undefined) return typeof label === "string" ? label : resolve(label);
  const words = key.split(/[_./-]+/).filter((word) => word.length > 0);
  if (words.length === 0) return key;
  const text = words.join(" ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function formatMetricDisplay(key: string, value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "-";
  switch (METRIC_SPECS[key]?.unit) {
    case "rate":
      return formatStep(value);
    case "share":
      return value >= 0 && value <= 1 ? formatPercent(value) : formatMetricValue(value);
    case "gigabytes":
      return `${value.toFixed(1)} GB`;
    case "count":
      return formatStep(value);
    default:
      return formatMetricValue(value);
  }
}

function metricLowerIsBetter(key: string): boolean | null {
  return METRIC_SPECS[key]?.lowerIsBetter ?? null;
}

export function metricDeltaTone(key: string, delta: number | null): string {
  if (delta === null || delta === 0) return "text-muted-foreground";
  const lowerIsBetter = metricLowerIsBetter(key);
  if (lowerIsBetter === null) return "text-muted-foreground";
  return delta < 0 === lowerIsBetter ? "text-success-foreground" : "text-warning-foreground";
}

export function metricSeriesColor(key: string, index: number): string {
  const slot = METRIC_SPECS[key]?.series ?? Math.abs(Math.trunc(index)) % SERIES_COUNT;
  return `var(--mrp-series-${slot})`;
}

export function stepProgressPercent(
  latestStep: number | null,
  totalSteps: number | null,
): number | null {
  if (totalSteps === null || !Number.isFinite(totalSteps) || totalSteps <= 0) return null;
  return Math.max(0, Math.min(100, ((latestStep ?? 0) / totalSteps) * 100));
}

export function formatCompactProgress(
  latestStep: number | null,
  totalSteps: number | null,
): string {
  const latest = latestStep === null ? "-" : formatStep(latestStep);
  return totalSteps !== null && totalSteps > 0 ? `${latest}/${formatStep(totalSteps)}` : latest;
}

const META_METRIC_KEYS = new Set([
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

export function headlineMetricKeys(
  latest: Readonly<Record<string, number>>,
  limit: number,
): Array<string> {
  const picked: Array<string> = [];
  const seen = new Set<string>();
  const groupOf = (key: string) =>
    key === "ce_step" ? "ce" : key === "tok_per_sec" ? "wall_tok_per_sec" : key;
  for (const key of [...HEADLINE_KEYS, ...Object.keys(latest).toSorted()]) {
    if (picked.length >= limit) break;
    if (META_METRIC_KEYS.has(key)) continue;
    const value = latest[key];
    const group = groupOf(key);
    if (value === undefined || !Number.isFinite(value) || seen.has(group)) continue;
    picked.push(key);
    seen.add(group);
  }
  return picked;
}
