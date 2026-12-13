/** Responsive SVG line chart card for one MRP metric with EMA overlay, log scale, and hover crosshair. */
import { useId, useState, type PointerEvent } from "react";
import { useGT } from "gt-react";

import {
  arrayMinMax,
  buildYScale,
  emaSmooth,
  extractSeries,
  formatMetricValue,
  formatStep,
  nearestIndexByStep,
  yTicks,
  type SeriesPoint,
} from "./mrpChartMath";
import type { MrpMetricPoint } from "./mrpTypes";

const VIEW_W = 1000;
const VIEW_H = 240;
const PAD_Y = 6;

function toPath(xs: ReadonlyArray<number>, ys: ReadonlyArray<number>): string {
  let d = "";
  for (let i = 0; i < xs.length; i += 1) {
    d += `${i === 0 ? "M" : "L"}${xs[i]!.toFixed(1)} ${ys[i]!.toFixed(1)}`;
  }
  return d;
}

function ChartHoverOverlay({
  metricKey,
  series,
  smoothed,
  stepMin,
  stepSpan,
}: {
  readonly metricKey: string;
  readonly series: ReadonlyArray<SeriesPoint>;
  readonly smoothed: ReadonlyArray<number> | null;
  readonly stepMin: number;
  readonly stepSpan: number;
}) {
  const gt = useGT();
  const [hoverStep, setHoverStep] = useState<number | null>(null);
  const hoverIdx = hoverStep === null ? -1 : nearestIndexByStep(series, hoverStep);
  const hoverPoint = hoverIdx >= 0 ? series[hoverIdx] : undefined;
  const hoverLeftPct = hoverPoint ? ((hoverPoint.step - stepMin) / stepSpan) * 100 : 0;

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (series.length === 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const frac = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    setHoverStep(stepMin + frac * stepSpan);
  };

  return (
    <div
      className="absolute inset-0 touch-none"
      onPointerMove={onPointerMove}
      onPointerLeave={() => setHoverStep(null)}
      data-testid={`mrp-chart-plot-${metricKey}`}
    >
      {hoverPoint ? (
        <>
          <div
            aria-hidden
            className="pointer-events-none absolute inset-y-0 w-px bg-foreground/30"
            style={{ left: `${hoverLeftPct}%` }}
          />
          <div
            data-testid={`mrp-chart-tooltip-${metricKey}`}
            className="pointer-events-none absolute top-1 z-10 rounded-md border border-border bg-popover px-2 py-1 font-mono text-2xs tabular-nums text-popover-foreground shadow-md"
            style={
              hoverLeftPct > 60
                ? { right: `${100 - hoverLeftPct}%`, marginRight: 6 }
                : { left: `${hoverLeftPct}%`, marginLeft: 6 }
            }
          >
            <div>{gt`step ${{ step: String(hoverPoint.step) }}`}</div>
            <div>{gt`raw ${{ v: formatMetricValue(hoverPoint.value) }}`}</div>
            {smoothed ? (
              <div>{gt`smoothed ${{ v: formatMetricValue(smoothed[hoverIdx]) }}`}</div>
            ) : null}
          </div>
        </>
      ) : null}
    </div>
  );
}

export function MrpLiveChart({
  metricKey,
  points,
  smoothing,
  logScale,
}: {
  readonly metricKey: string;
  readonly points: ReadonlyArray<MrpMetricPoint>;
  readonly smoothing: number;
  readonly logScale: boolean;
}) {
  const gt = useGT();
  const gradientId = `mrp-area-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;

  const series = extractSeries(points, metricKey);
  const raw = series.map((p) => p.value);
  const smoothed = smoothing > 0 ? emaSmooth(raw, smoothing) : null;
  const scale = buildYScale(smoothed ? [...raw, ...smoothed] : raw, logScale);
  const first = series[0];
  const last = series[series.length - 1];
  const prev = series[series.length - 2];
  const stepMin = first?.step ?? 0;
  const stepMax = last?.step ?? 1;
  const stepSpan = stepMax - stepMin || 1;
  const xs = series.map((p) => ((p.step - stepMin) / stepSpan) * VIEW_W);
  const toY = (v: number) => PAD_Y + (1 - scale.toUnit(v)) * (VIEW_H - PAD_Y * 2);
  const rawPath = series.length > 0 ? toPath(xs, raw.map(toY)) : "";
  const smoothPath = smoothed ? toPath(xs, smoothed.map(toY)) : "";
  const mainPath = smoothed ? smoothPath : rawPath;
  const areaPath = series.length > 1 ? `${mainPath} L${VIEW_W} ${VIEW_H} L0 ${VIEW_H} Z` : "";
  const rawBounds = arrayMinMax(raw);
  const minVal = rawBounds?.min ?? null;
  const maxVal = rawBounds?.max ?? null;
  const singleY = series.length === 1 && last ? toY(last.value) : null;
  const delta = last && prev ? last.value - prev.value : null;
  const ticks = yTicks(scale);

  return (
    <section
      data-testid={`mrp-chart-${metricKey}`}
      className="flex min-w-0 flex-col gap-2 rounded-lg border border-border/80 bg-card/80 p-3 shadow-xs"
    >
      <header className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <div className="flex min-w-0 items-baseline gap-2">
          <h3 className="truncate font-mono text-xs font-medium text-foreground">{metricKey}</h3>
          <span
            data-testid={`mrp-chart-latest-${metricKey}`}
            className="font-mono text-sm font-semibold tabular-nums text-foreground"
          >
            {formatMetricValue(last?.value)}
          </span>
          {delta !== null ? (
            <span
              data-testid={`mrp-chart-delta-${metricKey}`}
              className={`font-mono text-2xs tabular-nums ${delta > 0 ? "text-warning-foreground" : delta < 0 ? "text-success-foreground" : "text-muted-foreground"}`}
            >
              {delta > 0 ? "+" : ""}
              {formatMetricValue(delta)}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-2 font-mono text-2xs tabular-nums text-muted-foreground">
          <span>{gt`min ${{ v: formatMetricValue(minVal) }}`}</span>
          <span>{gt`max ${{ v: formatMetricValue(maxVal) }}`}</span>
          {scale.logUnavailable ? (
            <span
              data-testid={`mrp-chart-log-fallback-${metricKey}`}
              className="rounded bg-warning/16 px-1 text-warning-foreground"
            >
              {gt`linear (values ≤ 0)`}
            </span>
          ) : scale.kind === "log" ? (
            <span className="rounded bg-muted px-1">{gt`log`}</span>
          ) : null}
        </div>
      </header>

      <div className="flex min-w-0 gap-1.5">
        <div className="flex w-12 shrink-0 flex-col justify-between py-0.5 text-right font-mono text-2xs tabular-nums text-muted-foreground">
          <span>{formatMetricValue(ticks[0])}</span>
          <span>{formatMetricValue(ticks[1])}</span>
          <span>{formatMetricValue(ticks[2])}</span>
        </div>
        <div className="relative h-40 min-w-0 flex-1">
          <svg
            viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
            preserveAspectRatio="none"
            className="absolute inset-0 size-full overflow-visible"
            role="img"
            aria-label={gt`${{ metric: metricKey }} over steps`}
          >
            <defs>
              <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0" stopColor="var(--fd-act, currentColor)" stopOpacity="0.22" />
                <stop offset="1" stopColor="var(--fd-act, currentColor)" stopOpacity="0" />
              </linearGradient>
            </defs>
            {[PAD_Y, VIEW_H / 2, VIEW_H - PAD_Y].map((y) => (
              <path
                key={y}
                d={`M0 ${y}H${VIEW_W}`}
                stroke="var(--fd-track, currentColor)"
                strokeDasharray="2 5"
                vectorEffect="non-scaling-stroke"
                fill="none"
              />
            ))}
            {areaPath ? <path d={areaPath} fill={`url(#${gradientId})`} stroke="none" /> : null}
            {rawPath ? (
              <path
                data-testid={`mrp-line-raw-${metricKey}`}
                d={rawPath}
                fill="none"
                stroke="var(--fd-act, currentColor)"
                strokeOpacity={smoothed ? 0.3 : 1}
                strokeWidth={smoothed ? 1 : 1.6}
                strokeLinejoin="round"
                vectorEffect="non-scaling-stroke"
              />
            ) : null}
            {smoothPath ? (
              <path
                data-testid={`mrp-line-smooth-${metricKey}`}
                d={smoothPath}
                fill="none"
                stroke="var(--fd-act, currentColor)"
                strokeWidth={2}
                strokeLinejoin="round"
                vectorEffect="non-scaling-stroke"
              />
            ) : null}
          </svg>
          {singleY !== null ? (
            <span
              data-testid={`mrp-point-single-${metricKey}`}
              aria-hidden
              className="pointer-events-none absolute left-0 size-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-foreground"
              style={{ top: `${(singleY / VIEW_H) * 100}%` }}
            />
          ) : null}
          {series.length === 0 ? (
            <div className="absolute inset-0 flex items-center justify-center text-2xs text-muted-foreground">
              {gt`No numeric values yet`}
            </div>
          ) : null}
          <ChartHoverOverlay
            metricKey={metricKey}
            series={series}
            smoothed={smoothed}
            stepMin={stepMin}
            stepSpan={stepSpan}
          />
        </div>
      </div>

      <div className="flex justify-between pl-13.5 font-mono text-2xs tabular-nums text-muted-foreground">
        <span>{formatStep(stepMin)}</span>
        <span>{formatStep(stepMin + stepSpan / 2)}</span>
        <span data-testid={`mrp-chart-last-step-${metricKey}`}>{formatStep(stepMax)}</span>
      </div>
    </section>
  );
}
