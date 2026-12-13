/** Fleet Console "Training" workspace: live MRP run selector, toolbar, chart grid, and recent steps. */
import type { EnvironmentId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { ChartLineIcon, SettingsIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "../../components/ui/button";
import { closeFleetConsole } from "../../devtools/devtoolsStore";
import { defaultSelectedMetrics, formatStep, orderMetricKeys } from "./mrpChartMath";
import { MrpLiveChart } from "./MrpLiveChart";
import { MrpRecentTable } from "./MrpRecentTable";
import { MrpRunList } from "./MrpRunList";
import { MrpToolbar } from "./MrpToolbar";
import { environmentMrpClient, type MrpClient } from "./mrpClient";
import { useMrpRuns, useMrpRunStream } from "./useMrpTraining";

function useNowMs(intervalMs: number): number {
  const [now, setNow] = useState(() => performance.timeOrigin + performance.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ticks a wall clock for "updated N ago" labels
  useEffect(() => {
    const timer = setInterval(() => setNow(performance.timeOrigin + performance.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

function MrpEmptyState({ hasRoots }: { readonly hasRoots: boolean }) {
  const gt = useGT();
  const navigate = useNavigate();
  return (
    <div
      data-testid="mrp-empty-state"
      className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center"
    >
      <ChartLineIcon className="size-6 text-muted-foreground/60" />
      <div className="space-y-1">
        <p className="text-sm font-medium text-foreground">
          {hasRoots ? gt`No training runs found` : gt`No run directories configured`}
        </p>
        <p className="max-w-md text-xs text-muted-foreground">
          {hasRoots
            ? gt`MarsCode looks for metrics.jsonl in each run root, one or two levels deep. Start a run or add another root.`
            : gt`Add a directory that holds your training runs in Settings → Plugins → MRP Training, or set MRP_RUNS_ROOT on the server.`}
        </p>
      </div>
      <Button
        size="compact"
        variant="outline"
        onClick={() => {
          closeFleetConsole();
          void navigate({ to: "/settings/plugins" });
        }}
      >
        <SettingsIcon />
        {gt`Open MRP settings`}
      </Button>
    </div>
  );
}

export function MrpTrainingPanel({ environmentId }: { readonly environmentId: EnvironmentId }) {
  return <MrpTrainingView client={environmentMrpClient(environmentId)} />;
}

export function MrpTrainingView({ client }: { readonly client: MrpClient }) {
  const gt = useGT();
  const nowMs = useNowMs(15_000);
  const runsState = useMrpRuns(client);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [smoothing, setSmoothing] = useState(0.6);
  const [logScale, setLogScale] = useState(false);
  const [metricSel, setMetricSel] = useState<{
    readonly runId: string;
    readonly keys: ReadonlyArray<string>;
  } | null>(null);

  const runs = runsState.runs;
  const effectiveRunId =
    (selectedRunId && runs.some((r) => r.runId === selectedRunId) ? selectedRunId : null) ??
    runsState.defaultRunId;
  const stream = useMrpRunStream(client, effectiveRunId);
  const view = stream.view;
  const run = view?.run ?? runs.find((r) => r.runId === effectiveRunId) ?? null;

  const orderedKeys = orderMetricKeys(view?.metricKeys ?? []);
  const selectedMetrics = orderMetricKeys(
    metricSel && metricSel.runId === effectiveRunId
      ? metricSel.keys
      : defaultSelectedMetrics(view?.metricKeys ?? []),
  );

  const toggleMetric = (key: string) => {
    if (!effectiveRunId) return;
    const next = selectedMetrics.includes(key)
      ? selectedMetrics.filter((k) => k !== key)
      : [...selectedMetrics, key];
    setMetricSel({ runId: effectiveRunId, keys: next });
  };

  const hasRoots = runsState.configuredRoots.length > 0 || runsState.envRoots.length > 0;

  if (runsState.loading && runs.length === 0) {
    return (
      <div className="p-6 text-xs text-muted-foreground" data-testid="mrp-loading">
        {gt`Looking for training runs…`}
      </div>
    );
  }

  if (runs.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {runsState.error ? (
          <p className="mx-4 mt-4 rounded-md border border-destructive/30 bg-destructive/8 px-3 py-2 text-xs text-destructive-foreground">
            {gt`Unable to load training runs: ${{ error: runsState.error }}`}
          </p>
        ) : null}
        <MrpEmptyState hasRoots={hasRoots} />
      </div>
    );
  }

  return (
    <div
      data-testid="mrp-training-panel"
      className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4 lg:flex-row"
    >
      <MrpRunList
        runs={runs}
        selectedRunId={effectiveRunId}
        onSelect={setSelectedRunId}
        onRefresh={() => {
          runsState.refresh();
          stream.reload();
        }}
        nowMs={nowMs}
      />

      <div className="flex min-w-0 flex-1 flex-col gap-3">
        {run ? (
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div className="flex min-w-0 items-baseline gap-2">
              <h2 className="truncate font-mono text-sm font-semibold text-foreground">
                {run.group ? `${run.group}/` : ""}
                {run.name}
              </h2>
              <span
                data-testid="mrp-latest-step"
                className="font-mono text-xs tabular-nums text-muted-foreground"
              >
                {gt`step ${{ step: run.latestStep === null ? "-" : String(run.latestStep) }}`}
                {run.totalSteps !== null ? ` / ${formatStep(run.totalSteps)}` : ""}
              </span>
            </div>
            <div className="flex items-center gap-2 text-2xs text-muted-foreground">
              {view?.downsampled ? (
                <span>{gt`history downsampled from ${{ rows: view.totalRows }} rows`}</span>
              ) : view ? (
                <span>{gt`${{ rows: view.totalRows }} rows`}</span>
              ) : null}
              {view?.missing ? (
                <span className="text-warning-foreground">{gt`metrics file missing`}</span>
              ) : null}
              <span
                data-testid="mrp-stream-state"
                className={stream.live ? "text-success-foreground" : "text-muted-foreground"}
              >
                {stream.live ? gt`connected` : gt`connecting…`}
              </span>
            </div>
          </div>
        ) : null}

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
          <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
            {selectedMetrics.map((key) => (
              <MrpLiveChart
                key={key}
                metricKey={key}
                points={view.points}
                smoothing={smoothing}
                logScale={logScale}
              />
            ))}
          </div>
        ) : (
          <div className="rounded-lg border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
            {view ? gt`Waiting for the first metrics row…` : gt`Loading run metrics…`}
          </div>
        )}

        {view ? <MrpRecentTable points={view.points} metrics={selectedMetrics} /> : null}
      </div>
    </div>
  );
}
