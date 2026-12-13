/** Pure series math for MRP charts: EMA smoothing, scales, ticks, number formatting, and point caps. */
import { MRP_PRIORITY_METRICS, type MrpMetricPoint } from "./mrpTypes";

const MRP_CLIENT_POINT_CAP = 6000;

export interface SeriesPoint {
  readonly step: number;
  readonly value: number;
}

export function extractSeries(
  points: ReadonlyArray<MrpMetricPoint>,
  key: string,
): Array<SeriesPoint> {
  const out: Array<SeriesPoint> = [];
  let prevStep = Number.NEGATIVE_INFINITY;
  let unsorted = false;
  for (const p of points) {
    const v = p.metrics[key];
    if (typeof v === "number" && Number.isFinite(v)) {
      if (p.step < prevStep) unsorted = true;
      prevStep = p.step;
      out.push({ step: p.step, value: v });
    }
  }
  if (unsorted) out.sort((a, b) => a.step - b.step);
  return out;
}

/** Debiased exponential moving average (TensorBoard-style) with weight in [0, 0.95]. */
export function emaSmooth(values: ReadonlyArray<number>, weight: number): Array<number> {
  const w = Math.min(0.95, Math.max(0, weight));
  if (w === 0) return [...values];
  const out: Array<number> = [];
  let last = 0;
  let n = 0;
  for (const v of values) {
    n += 1;
    last = last * w + (1 - w) * v;
    out.push(last / (1 - w ** n));
  }
  return out;
}

export interface YScale {
  readonly kind: "linear" | "log";
  readonly logUnavailable: boolean;
  readonly min: number;
  readonly max: number;
  readonly toUnit: (value: number) => number;
}

export function arrayMinMax(values: ReadonlyArray<number>): { min: number; max: number } | null {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const v of values) {
    if (!Number.isFinite(v)) continue;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return min === Number.POSITIVE_INFINITY ? null : { min, max };
}

export function buildYScale(values: ReadonlyArray<number>, wantLog: boolean): YScale {
  const bounds = arrayMinMax(values);
  const logUnavailable = wantLog && (bounds === null || bounds.min <= 0);
  if (wantLog && !logUnavailable && bounds !== null) {
    let lo = Math.log10(bounds.min);
    let hi = Math.log10(bounds.max);
    if (hi - lo < 1e-9) {
      lo -= 0.5;
      hi += 0.5;
    }
    return {
      kind: "log",
      logUnavailable: false,
      min: 10 ** lo,
      max: 10 ** hi,
      toUnit: (v) => (v > 0 ? (Math.log10(v) - lo) / (hi - lo) : 0),
    };
  }
  let lo = bounds !== null ? bounds.min : 0;
  let hi = bounds !== null ? bounds.max : 1;
  if (hi - lo < 1e-12) {
    const pad = Math.abs(hi) * 0.05 || 1;
    lo = bounds !== null && bounds.min >= 0 ? Math.max(0, lo - pad) : lo - pad;
    hi += pad;
  } else {
    const pad = (hi - lo) * 0.04;
    lo = bounds !== null && bounds.min >= 0 ? Math.max(0, lo - pad) : lo - pad;
    hi += pad;
  }
  return {
    kind: "linear",
    logUnavailable,
    min: lo,
    max: hi,
    toUnit: (v) => (v - lo) / (hi - lo),
  };
}

export function yTicks(scale: YScale): [number, number, number] {
  if (scale.kind === "log") {
    const mid = 10 ** ((Math.log10(scale.min) + Math.log10(scale.max)) / 2);
    return [scale.max, mid, scale.min];
  }
  return [scale.max, (scale.max + scale.min) / 2, scale.min];
}

export function formatMetricValue(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "-";
  const abs = Math.abs(value);
  if (abs === 0) return "0";
  if (abs >= 1e5 || abs < 1e-3) return value.toExponential(2);
  if (abs >= 1000) return Math.round(value).toLocaleString("en-US");
  return String(Number(value.toPrecision(4)));
}

export function formatStep(step: number): string {
  if (!Number.isFinite(step)) return "-";
  const abs = Math.abs(step);
  if (abs >= 1e6) return `${Number((step / 1e6).toPrecision(3))}M`;
  if (abs >= 1e3) return `${Number((step / 1e3).toPrecision(abs >= 1e4 ? 3 : 2))}k`;
  return String(Math.round(step));
}

export function orderMetricKeys(keys: ReadonlyArray<string>): Array<string> {
  const present = new Set(keys);
  const head = MRP_PRIORITY_METRICS.filter((k) => present.has(k));
  const headSet = new Set(head);
  const tail = keys.filter((k) => !headSet.has(k)).toSorted((a, b) => a.localeCompare(b));
  return [...head, ...tail];
}

const DEFAULT_METRIC_GROUP: Readonly<Record<string, string>> = {
  ce: "ce",
  ce_step: "ce",
  wall_tok_per_sec: "tok_rate",
  tok_per_sec: "tok_rate",
  acc_ema: "acc",
  accuracy: "acc",
  peak_gb: "vram",
  system_vram_gb: "vram",
};

export function defaultSelectedMetrics(keys: ReadonlyArray<string>, count = 4): Array<string> {
  const seen = new Set<string>();
  const picked: Array<string> = [];
  for (const key of orderMetricKeys(keys)) {
    const group = DEFAULT_METRIC_GROUP[key] ?? key;
    if (seen.has(group)) continue;
    seen.add(group);
    picked.push(key);
    if (picked.length >= count) break;
  }
  return picked;
}

/** Appends points and thins the older prefix so the returned array never exceeds `cap`. */
export function appendCapped(
  existing: ReadonlyArray<MrpMetricPoint>,
  incoming: ReadonlyArray<MrpMetricPoint>,
  cap = MRP_CLIENT_POINT_CAP,
): ReadonlyArray<MrpMetricPoint> {
  const limit = Math.max(2, Math.floor(cap));
  const merged = existing.length === 0 ? [...incoming] : [...existing, ...incoming];
  if (merged.length <= limit) return merged;
  const keepRecent = Math.floor(limit / 2);
  let older = merged.slice(0, merged.length - keepRecent);
  const recent = merged.slice(merged.length - keepRecent);
  const olderBudget = limit - recent.length;
  while (older.length > olderBudget) {
    const stride = Math.max(2, Math.ceil(older.length / olderBudget));
    older = older.filter((_, idx) => idx === 0 || idx % stride === 0).slice(0, olderBudget);
  }
  return [...older, ...recent];
}

export function nearestIndexByStep(series: ReadonlyArray<SeriesPoint>, step: number): number {
  if (series.length === 0) return -1;
  let lo = 0;
  let hi = series.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (series[mid]!.step < step) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(series[lo - 1]!.step - step) <= Math.abs(series[lo]!.step - step)) {
    return lo - 1;
  }
  return lo;
}
