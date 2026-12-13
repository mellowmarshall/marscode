/** Responsive SVG line chart card for one MRP metric with series color, EMA overlay, log scale, and hover crosshair. */
import { useId, useState, type PointerEvent } from "react";
import { useGT, useMessages } from "gt-react";

import { cn } from "../../lib/utils";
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
import {
  formatMetricDisplay,
  metricDeltaTone,
  metricLabel,
  metricSeriesColor,
} from "./mrpMetricLabels";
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
  color,
  yPct,
}: {
  readonly metricKey: string;
  readonly series: ReadonlyArray<SeriesPoint>;
  readonly smoothed: ReadonlyArray<number> | null;
  readonly stepMin: number;
  readonly stepSpan: number;
  readonly color: string;
  readonly yPct: (value: number) => number;
}) {
  const gt = useGT();
  const [hoverStep, setHoverStep] = useState<number | null>(null);
  const hoverIdx = hoverStep === null ? -1 : nearestIndexByStep(series, hoverStep);
  const hoverPoint = hoverIdx >= 0 ? series[hoverIdx] : undefined;
  const hoverLeftPct = hoverPoint ? ((hoverPoint.step - stepMin) / stepSpan) * 100 : 0;
  const hoverValue = hoverPoint ? (smoothed?.[hoverIdx] ?? hoverPoint.value) : null;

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
            className="pointer-events-none absolute inset-y-0 w-px bg-foreground/25"
            style={{ left: `${hoverLeftPct}%` }}
          />
          {hoverValue !== null ? (
            <span
              aria-hidden
              className="pointer-events-none absolute size-2 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-card"
              style={{
                left: `${hoverLeftPct}%`,
                top: `${yPct(hoverValue)}%`,
                backgroundColor: color,
              }}
            />
          ) : null}
          <div
            data-testid={`mrp-chart-tooltip-${metricKey}`}
            className="pointer-events-none absolute top-1 z-10 flex flex-col gap-0.5 rounded-lg border border-border bg-popover px-2 py-1.5 font-mono text-2xs tabular-nums whitespace-nowrap text-popover-foreground shadow-md"
            style={
              hoverLeftPct > 60
                ? { right: `${100 - hoverLeftPct}%`, marginRight: 8 }
                : { left: `${hoverLeftPct}%`, marginLeft: 8 }
            }
          >
            <div className="text-muted-foreground">
              {gt`step ${{ step: String(hoverPoint.step) }}`}
            </div>
            <div>{gt`raw ${{ v: formatMetricValue(hoverPoint.value) }}`}</div>
            {smoothed ? (
              <div className="font-semibold" style={{ color }}>
                {gt`smoothed ${{ v: formatMetricValue(smoothed[hoverIdx]) }}`}
              </div>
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
  colorIndex = 0,
  compact = false,
}: {
  readonly metricKey: string;
  readonly points: ReadonlyArray<MrpMetricPoint>;
  readonly smoothing: number;
  readonly logScale: boolean;
  readonly colorIndex?: number;
  readonly compact?: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const gradientId = `mrp-area-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const color = metricSeriesColor(metricKey, colorIndex);
  const label = metricLabel(metricKey, messages);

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
  const yPct = (v: number) => (toY(v) / VIEW_H) * 100;
  const rawPath = series.length > 0 ? toPath(xs, raw.map(toY)) : "";
  const smoothPath = smoothed ? toPath(xs, smoothed.map(toY)) : "";
  const mainPath = smoothed ? smoothPath : rawPath;
  const areaPath = series.length > 1 ? `${mainPath} L${VIEW_W} ${VIEW_H} L0 ${VIEW_H} Z` : "";
  const rawBounds = arrayMinMax(raw);
  const minVal = rawBounds?.min ?? null;
  const maxVal = rawBounds?.max ?? null;
  const singleY = series.length === 1 && last ? toY(last.value) : null;
  const endValue = series.length > 1 ? (smoothed?.at(-1) ?? last?.value ?? null) : null;
  const delta = last && prev ? last.value - prev.value : null;
  const ticks = yTicks(scale);

  return (
    <section
      data-testid={`mrp-chart-${metricKey}`}
      className={cn(
        "flex min-w-0 flex-col gap-2 overflow-hidden rounded-xl border border-border bg-card shadow-xs inset-shadow-2xs inset-shadow-foreground/8",
        compact ? "p-2.5" : "p-3",
      )}
    >
      <header className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <div className="flex min-w-0 items-baseline gap-2">
          <span
            aria-hidden
            className="size-2 shrink-0 self-center rounded-full"
            style={{ backgroundColor: color }}
          />
          <h3 className="truncate text-xs font-medium text-foreground">{label}</h3>
          {label.toLowerCase() !== metricKey.toLowerCase() && !compact ? (
            <span className="hidden truncate font-mono text-3xs text-muted-foreground/80 @md:inline">
              {metricKey}
            </span>
          ) : null}
          <span
            data-testid={`mrp-chart-latest-${metricKey}`}
            className="font-mono text-sm font-semibold tabular-nums text-foreground"
          >
            {formatMetricValue(last?.value)}
          </span>
          {delta !== null ? (
            <span
              data-testid={`mrp-chart-delta-${metricKey}`}
              className={cn("font-mono text-2xs tabular-nums", metricDeltaTone(metricKey, delta))}
            >
              {delta > 0 ? "+" : ""}
              {formatMetricValue(delta)}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-2 font-mono text-3xs tabular-nums text-muted-foreground">
          <span>{gt`min ${{ v: formatMetricDisplay(metricKey, minVal) }}`}</span>
          <span>{gt`max ${{ v: formatMetricDisplay(metricKey, maxVal) }}`}</span>
          {scale.logUnavailable ? (
            <span
              data-testid={`mrp-chart-log-fallback-${metricKey}`}
              className="rounded-sm bg-warning/16 px-1 text-warning-foreground"
            >
              {gt`linear (values ≤ 0)`}
            </span>
          ) : scale.kind === "log" ? (
            <span className="rounded-sm border border-border bg-muted/60 px-1 dark:bg-code">
              {gt`log`}
            </span>
          ) : null}
        </div>
      </header>

      <div className="flex min-w-0 gap-1.5">
        <div
          className="flex w-14 shrink-0 flex-col justify-between py-0.5 text-right font-mono text-3xs tabular-nums"
          style={{ color: "var(--mrp-axis)" }}
        >
          <span className="whitespace-nowrap">{formatMetricValue(ticks[0])}</span>
          <span className="whitespace-nowrap">{formatMetricValue(ticks[1])}</span>
          <span className="whitespace-nowrap">{formatMetricValue(ticks[2])}</span>
        </div>
        <div className={cn("relative min-w-0 flex-1", compact ? "h-32" : "h-40")}>
          <svg
            viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
            preserveAspectRatio="none"
            className="absolute inset-0 size-full overflow-visible"
            role="img"
            aria-label={gt`${{ metric: label }} over steps`}
          >
            <defs>
              <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0" stopColor={color} stopOpacity="0.22" />
                <stop offset="1" stopColor={color} stopOpacity="0" />
              </linearGradient>
            </defs>
            {[PAD_Y, VIEW_H / 2, VIEW_H - PAD_Y].map((y) => (
              <path
                key={y}
                d={`M0 ${y}H${VIEW_W}`}
                stroke="var(--mrp-grid)"
                strokeDasharray="3 5"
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
                stroke={color}
                strokeOpacity={smoothed ? 0.25 : 1}
                strokeWidth={smoothed ? 1 : 1.75}
                strokeLinejoin="round"
                vectorEffect="non-scaling-stroke"
              />
            ) : null}
            {smoothPath ? (
              <path
                data-testid={`mrp-line-smooth-${metricKey}`}
                d={smoothPath}
                fill="none"
                stroke={color}
                strokeWidth={2}
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
            ) : null}
          </svg>
          {endValue !== null ? (
            <span
              aria-hidden
              className="pointer-events-none absolute left-full size-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full"
              style={{
                top: `${yPct(endValue)}%`,
                backgroundColor: color,
                boxShadow: `0 0 0 3px color-mix(in srgb, ${color} 22%, transparent), 0 0 8px ${color}`,
              }}
            />
          ) : null}
          {singleY !== null ? (
            <span
              data-testid={`mrp-point-single-${metricKey}`}
              aria-hidden
              className="pointer-events-none absolute left-0 size-2 -translate-x-1/2 -translate-y-1/2 rounded-full"
              style={{ top: `${(singleY / VIEW_H) * 100}%`, backgroundColor: color }}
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
            color={color}
            yPct={yPct}
          />
        </div>
      </div>

      <div
        className="flex justify-between gap-2 pl-15.5 font-mono text-3xs tabular-nums whitespace-nowrap"
        style={{ color: "var(--mrp-axis)" }}
      >
        <span>{formatStep(stepMin)}</span>
        <span>{formatStep(stepMin + stepSpan / 2)}</span>
        <span data-testid={`mrp-chart-last-step-${metricKey}`}>{formatStep(stepMax)}</span>
      </div>
    </section>
  );
}
