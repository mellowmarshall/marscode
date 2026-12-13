/** Watch Metrics view of the MRP thread panel: hero run header, KPI strip, controls, charts, and recent rows. */
import { useGT, useMessages } from "gt-react";
import { ChartLineIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { defaultSelectedMetrics, formatStep, orderMetricKeys } from "./mrpChartMath";
import { MrpLiveChart } from "./MrpLiveChart";
import {
  formatMetricDisplay,
  headlineMetricKeys,
  metricDeltaTone,
  metricLabel,
  stepProgressPercent,
} from "./mrpMetricLabels";
import { MrpRecentTable } from "./MrpRecentTable";
import { mrpCardIdEntries, mrpStatusFillClass } from "./MrpRunList";
import { MrpToolbar } from "./MrpToolbar";
import type { MrpMetricPoint, MrpRunSummary } from "./mrpTypes";
import type { useMrpRunStream } from "./useMrpTraining";

type MrpRunStream = ReturnType<typeof useMrpRunStream>;

const KPI_LABEL = "text-3xs font-medium tracking-wider text-muted-foreground uppercase";
const KPI_CELL = "flex min-w-0 flex-col gap-1 border-t border-l border-border/70 px-3 py-2";
const KPI_VALUE = "font-mono text-base font-semibold tabular-nums text-foreground";

function previousValue(points: ReadonlyArray<MrpMetricPoint>, key: string): number | null {
  let seen = 0;
  for (let i = points.length - 1; i >= 0; i -= 1) {
    const value = points[i]!.metrics[key];
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    seen += 1;
    if (seen === 2) return value;
  }
  return null;
}

function MrpRunHero({
  run,
  stream,
}: {
  readonly run: MrpRunSummary;
  readonly stream: MrpRunStream;
}) {
  const gt = useGT();
  const messages = useMessages();
  const view = stream.view;
  const pct = stepProgressPercent(run.latestStep, run.totalSteps);
  const kpis = headlineMetricKeys(run.latestMetrics, 3);
  const cardIds = mrpCardIdEntries(run.cardIds).slice(0, 4);
  return (
    <div className="overflow-hidden rounded-xl border border-border bg-card shadow-xs inset-shadow-2xs inset-shadow-foreground/8">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/75 px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex size-5 shrink-0 items-center justify-center rounded-md border border-info/35 bg-info/14 text-info-foreground dark:bg-info/20">
            <ChartLineIcon className="size-3" />
          </span>
          <h2 className="min-w-0 truncate text-sm font-semibold text-foreground">
            {run.group ? `${run.group}/` : ""}
            {run.name}
          </h2>
          <span
            data-testid="mrp-latest-step"
            className="shrink-0 font-mono text-2xs tabular-nums text-muted-foreground"
          >
            {gt`step ${{ step: run.latestStep === null ? "-" : String(run.latestStep) }}`}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-2xs text-muted-foreground">
          {view?.downsampled ? (
            <span>{gt`history downsampled from ${{ rows: view.totalRows }} rows`}</span>
          ) : view ? (
            <span className="font-mono tabular-nums">{gt`${{ rows: view.totalRows }} rows`}</span>
          ) : null}
          {view?.missing ? (
            <span className="text-warning-foreground">{gt`metrics file missing`}</span>
          ) : null}
          <span
            data-testid="mrp-stream-state"
            className={cn(
              "inline-flex items-center gap-1",
              stream.live ? "text-success-foreground" : "text-muted-foreground",
            )}
          >
            <span
              aria-hidden
              className={cn(
                "size-1.5 rounded-full",
                stream.live ? "bg-success" : "animate-pulse bg-muted-foreground/60",
              )}
            />
            {stream.live ? gt`connected` : gt`connecting…`}
          </span>
        </div>
        {cardIds.length > 0 ? (
          <div className="flex w-full flex-wrap gap-1" data-testid="mrp-card-ids">
            {cardIds.map(([label, value]) => (
              <span
                key={label}
                className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-full border border-border bg-muted/50 px-1.5 py-px font-mono text-3xs dark:bg-code"
              >
                <span className="text-muted-foreground">{label}</span>
                <span className="truncate text-foreground">{value}</span>
              </span>
            ))}
          </div>
        ) : null}
      </div>
      <div className="-mt-px -ml-px grid grid-cols-2 @xl:grid-cols-4">
        <div className={KPI_CELL}>
          <span className={KPI_LABEL}>{gt`Progress`}</span>
          <span className={KPI_VALUE}>
            {run.latestStep === null ? "-" : formatStep(run.latestStep)}
            {run.totalSteps !== null ? (
              <span className="text-xs font-medium text-muted-foreground">
                {` / ${formatStep(run.totalSteps)}`}
              </span>
            ) : null}
          </span>
          {pct !== null ? (
            <span className="h-1 w-full overflow-hidden rounded-full bg-muted">
              <span
                className={cn("block h-full rounded-full", mrpStatusFillClass(run.status))}
                style={{ width: `${pct}%` }}
              />
            </span>
          ) : null}
        </div>
        {kpis.map((key) => {
          const latest = run.latestMetrics[key] ?? null;
          const prev = view ? previousValue(view.points, key) : null;
          const delta = latest !== null && prev !== null ? latest - prev : null;
          return (
            <div key={key} data-testid={`mrp-kpi-${key}`} className={KPI_CELL}>
              <span className={KPI_LABEL}>{metricLabel(key, messages)}</span>
              <span className={cn(KPI_VALUE, "truncate")}>{formatMetricDisplay(key, latest)}</span>
              {delta !== null ? (
                <span
                  className={cn("font-mono text-3xs tabular-nums", metricDeltaTone(key, delta))}
                >
                  {delta > 0 ? "▲" : delta < 0 ? "▼" : "•"}{" "}
                  {formatMetricDisplay(key, Math.abs(delta))}
                </span>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function MrpWatchMetrics({
  stream,
  run: listedRun,
  runId,
}: {
  readonly stream: MrpRunStream;
  readonly run: MrpRunSummary | null;
  readonly runId: string;
}) {
  const gt = useGT();
  const [smoothing, setSmoothing] = useState(0.6);
  const [logScale, setLogScale] = useState(false);
  const [metricSel, setMetricSel] = useState<{
    readonly runId: string;
    readonly keys: ReadonlyArray<string>;
  } | null>(null);
  const view = stream.view;
  const run = view?.run ?? listedRun;
  const orderedKeys = orderMetricKeys(view?.metricKeys ?? []);
  const selectedMetrics = orderMetricKeys(
    metricSel && metricSel.runId === runId
      ? metricSel.keys
      : defaultSelectedMetrics(view?.metricKeys ?? []),
  );

  const toggleMetric = (key: string) =>
    setMetricSel({
      runId,
      keys: selectedMetrics.includes(key)
        ? selectedMetrics.filter((k) => k !== key)
        : [...selectedMetrics, key],
    });

  return (
    <div className="flex flex-col gap-3" data-testid="mrp-watch-metrics">
      {run ? <MrpRunHero run={run} stream={stream} /> : null}

      <MrpToolbar
        paused={stream.paused}
        onPausedChange={stream.setPaused}
        pendingCount={stream.pendingCount}
        smoothing={smoothing}
        onSmoothingChange={setSmoothing}
        logScale={logScale}
        onLogScaleChange={setLogScale}
        metricKeys={orderedKeys}
        selectedMetrics={selectedMetrics}
        onToggleMetric={toggleMetric}
      />

      {view && view.points.length > 0 ? (
        <div className="grid grid-cols-1 gap-3 @3xl:grid-cols-2">
          {selectedMetrics.map((key) => (
            <MrpLiveChart
              key={key}
              metricKey={key}
              colorIndex={orderedKeys.indexOf(key)}
              points={view.points}
              smoothing={smoothing}
              logScale={logScale}
            />
          ))}
        </div>
      ) : (
        <div className="rounded-xl border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
          {view ? gt`Waiting for the first metrics row…` : gt`Loading run metrics…`}
        </div>
      )}

      {view ? <MrpRecentTable points={view.points} metrics={selectedMetrics} /> : null}
    </div>
  );
}
