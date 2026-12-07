/**
 * Zero-dependency SVG charts for Bounded Jobs:
 * - `<JobSparkline />`: compact right-rail metric curve
 * - `<JobMetricChart />`: fullscreen Fleet Console curve with hover crosshair, log toggle, and NaN/Inf markers
 */
import { useId, useState } from "react";
import { T, useGT } from "gt-react";

import {
  formatMetricNumber,
  type JobMetricPoint,
  type JobMetricSeries,
  type JobSparklineSummary,
} from "./jobTypes";

function computeCoords(
  points: ReadonlyArray<JobMetricPoint>,
  width: number,
  height: number,
  padX: number,
  padY: number,
  useLog: boolean,
): {
  readonly pathD: string;
  readonly areaD: string;
  readonly mapped: ReadonlyArray<{
    readonly idx: number;
    readonly cx: number;
    readonly cy: number;
    readonly point: JobMetricPoint;
    readonly anomaly: boolean;
  }>;
  readonly minVal: number | null;
  readonly maxVal: number | null;
  readonly canLog: boolean;
} {
  if (points.length === 0) {
    return { pathD: "", areaD: "", mapped: [], minVal: null, maxVal: null, canLog: false };
  }
  const finiteValues: number[] = [];
  let allPositive = true;
  for (const pt of points) {
    if (pt.v !== null && Number.isFinite(pt.v) && !pt.anomaly) {
      finiteValues.push(pt.v);
      if (pt.v <= 0) allPositive = false;
    }
  }
  const canLog = finiteValues.length >= 2 && allPositive;
  const logActive = useLog && canLog;
  const minVal = finiteValues.length > 0 ? Math.min(...finiteValues) : null;
  const maxVal = finiteValues.length > 0 ? Math.max(...finiteValues) : null;

  const projectY = (v: number): number => {
    const tv = logActive ? Math.log10(v) : v;
    const tMin = minVal !== null ? (logActive ? Math.log10(minVal) : minVal) : 0;
    const tMax = maxVal !== null ? (logActive ? Math.log10(maxVal) : maxVal) : 1;
    const span = tMax - tMin;
    const norm = span > 1e-12 ? (tv - tMin) / span : 0.5;
    return padY + (1 - norm) * (height - padY * 2);
  };

  const innerW = Math.max(1, width - padX * 2);
  const denom = Math.max(1, points.length - 1);
  const mapped: Array<{
    readonly idx: number;
    readonly cx: number;
    readonly cy: number;
    readonly point: JobMetricPoint;
    readonly anomaly: boolean;
  }> = [];

  const baseY = (height - padY).toFixed(1);
  let pathD = "";
  let areaD = "";
  let penDown = false;
  let lastX = "";
  for (let i = 0; i < points.length; i += 1) {
    const pt = points[i]!;
    const cx = padX + (i / denom) * innerW;
    if (pt.anomaly || pt.v === null || !Number.isFinite(pt.v)) {
      if (penDown) areaD += ` L${lastX},${baseY} Z`;
      penDown = false;
      mapped.push({ idx: i, cx, cy: padY + 4, point: pt, anomaly: true });
      continue;
    }
    const cy = projectY(pt.v);
    mapped.push({ idx: i, cx, cy, point: pt, anomaly: false });
    const x = cx.toFixed(1);
    const y = cy.toFixed(1);
    pathD += `${penDown ? " L" : " M"}${x},${y}`;
    areaD += penDown ? ` L${x},${y}` : ` M${x},${baseY} L${x},${y}`;
    penDown = true;
    lastX = x;
  }
  if (penDown) areaD += ` L${lastX},${baseY} Z`;

  return { pathD: pathD.trim(), areaD: areaD.trim(), mapped, minVal, maxVal, canLog };
}

function useChartGradientId(): string {
  return `job-chart-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
}

function AreaGradient({ id, opacity }: { readonly id: string; readonly opacity: number }) {
  return (
    <defs>
      <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stopColor="currentColor" stopOpacity={opacity} />
        <stop offset="1" stopColor="currentColor" stopOpacity="0" />
      </linearGradient>
    </defs>
  );
}

export function isPlottableSeries(series: Pick<JobMetricSeries, "points">): boolean {
  let minVal = Number.POSITIVE_INFINITY;
  let maxVal = Number.NEGATIVE_INFINITY;
  let finiteCount = 0;
  for (const pt of series.points) {
    if (pt.anomaly) return true;
    if (pt.v !== null && Number.isFinite(pt.v)) {
      finiteCount += 1;
      if (pt.v < minVal) minVal = pt.v;
      if (pt.v > maxVal) maxVal = pt.v;
    }
  }
  return finiteCount >= 2 && maxVal - minVal > 1e-12;
}

export function JobSparkline({
  sparkline,
  width = 48,
  height = 12,
}: {
  readonly sparkline: JobSparklineSummary;
  readonly width?: number;
  readonly height?: number;
}) {
  const gradientId = useChartGradientId();
  const points: JobMetricPoint[] = sparkline.values.map((v, i) => ({
    t: i,
    v,
    ...(v === null ? { anomaly: "nan" as const } : {}),
  }));
  if (!isPlottableSeries({ points })) return null;
  const { pathD, areaD, mapped } = computeCoords(points, width, height, 1, 1, false);
  const latest = points.at(-1);

  return (
    <div className="flex items-center justify-between gap-2 font-mono text-3xs text-muted-foreground tabular-nums">
      <span className="truncate">
        {sparkline.label ? `${sparkline.label} ` : ""}
        <span className={latest?.anomaly ? "font-medium text-destructive" : "text-foreground/85"}>
          {formatMetricNumber(latest?.v ?? null, latest?.anomaly)}
        </span>
      </span>
      <svg
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        className="shrink-0 overflow-visible text-info-foreground"
        aria-hidden
      >
        <AreaGradient id={gradientId} opacity={0.3} />
        {areaD ? <path d={areaD} fill={`url(#${gradientId})`} stroke="none" /> : null}
        {pathD ? (
          <path
            d={pathD}
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ) : null}
        {mapped
          .filter((m) => m.anomaly)
          .map((m) => (
            <circle key={m.idx} cx={m.cx} cy={m.cy} r="2" className="fill-destructive" />
          ))}
      </svg>
    </div>
  );
}

export function JobMetricChart({ series }: { readonly series: JobMetricSeries }) {
  const gt = useGT();
  const [logScale, setLogScale] = useState(false);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const gradientId = useChartGradientId();
  if (!isPlottableSeries(series)) return null;

  const width = 440;
  const height = 148;
  const padX = 10;
  const padY = 12;
  const { pathD, areaD, mapped, minVal, maxVal, canLog } = computeCoords(
    series.points,
    width,
    height,
    padX,
    padY,
    logScale,
  );
  const activeEntry = hoverIdx !== null ? (mapped[hoverIdx] ?? null) : null;
  const latest = series.points.at(-1);
  const displayPoint = activeEntry?.point ?? latest ?? null;
  const lastEntry = mapped.at(-1);

  return (
    <div className="rounded-xl border border-border bg-card p-3 shadow-xs inset-shadow-2xs inset-shadow-foreground/8">
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-xs font-semibold tracking-tight text-foreground">
              {series.label}
            </span>
            {series.unit ? (
              <span className="font-mono text-3xs text-muted-foreground">{series.unit}</span>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2 font-mono text-3xs text-muted-foreground tabular-nums">
            {minVal !== null ? <span>{`min ${formatMetricNumber(minVal)}`}</span> : null}
            {maxVal !== null ? <span>{`max ${formatMetricNumber(maxVal)}`}</span> : null}
            <span>{`${series.points.length} pts`}</span>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <div className="text-right font-mono tabular-nums">
            <div
              className={
                displayPoint?.anomaly
                  ? "text-sm font-semibold tracking-tight text-destructive-foreground"
                  : "text-sm font-semibold tracking-tight text-foreground"
              }
            >
              {formatMetricNumber(displayPoint?.v ?? null, displayPoint?.anomaly)}
            </div>
            {activeEntry?.point.x !== undefined ? (
              <div className="text-3xs text-muted-foreground">{`x=${activeEntry.point.x}`}</div>
            ) : null}
          </div>
          {canLog ? (
            <button
              type="button"
              onClick={() => setLogScale((prev) => !prev)}
              aria-pressed={logScale}
              aria-label={gt("Toggle log scale for {label}", { label: series.label })}
              className={
                logScale
                  ? "cursor-pointer rounded-full border border-info/40 bg-info/12 px-2 py-0.5 font-mono text-3xs text-info-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                  : "cursor-pointer rounded-full border border-border/60 px-2 py-0.5 font-mono text-3xs text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              }
            >
              <T>log</T>
            </button>
          ) : null}
        </div>
      </div>

      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="h-36 w-full select-none overflow-visible text-info-foreground"
        onMouseLeave={() => setHoverIdx(null)}
        onMouseMove={(ev) => {
          if (mapped.length === 0) return;
          const rect = ev.currentTarget.getBoundingClientRect();
          if (rect.width <= 0) return;
          const ratio = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
          const idx = Math.round(ratio * (mapped.length - 1));
          setHoverIdx(idx);
        }}
      >
        <AreaGradient id={gradientId} opacity={0.26} />
        <line
          x1={padX}
          y1={height - padY}
          x2={width - padX}
          y2={height - padY}
          className="stroke-border"
          strokeWidth="1"
        />
        {[padY, height / 2].map((y) => (
          <line
            key={y}
            x1={padX}
            y1={y}
            x2={width - padX}
            y2={y}
            className="stroke-foreground/12"
            strokeWidth="1"
            strokeLinecap="round"
            strokeDasharray="1 4"
          />
        ))}
        {areaD ? <path d={areaD} fill={`url(#${gradientId})`} stroke="none" /> : null}
        {pathD ? (
          <path
            d={pathD}
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ) : null}
        {lastEntry && !lastEntry.anomaly && !activeEntry ? (
          <>
            <circle cx={lastEntry.cx} cy={lastEntry.cy} r="6" fill="currentColor" opacity="0.18" />
            <circle cx={lastEntry.cx} cy={lastEntry.cy} r="2.75" fill="currentColor" />
          </>
        ) : null}
        {mapped
          .filter((m) => m.anomaly)
          .map((m) => (
            <circle key={m.idx} cx={m.cx} cy={m.cy} r="3.5" className="fill-destructive" />
          ))}
        {activeEntry ? (
          <>
            <line
              x1={activeEntry.cx}
              y1={padY}
              x2={activeEntry.cx}
              y2={height - padY}
              className="stroke-muted-foreground/50"
              strokeWidth="1"
              strokeDasharray="2 2"
            />
            <circle
              cx={activeEntry.cx}
              cy={activeEntry.cy}
              r="3.5"
              className={activeEntry.anomaly ? "fill-destructive" : "fill-info-foreground"}
            />
          </>
        ) : null}
      </svg>
    </div>
  );
}
