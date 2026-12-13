/** Thread right-panel "MRP Training" tab: run picker plus live Watch Metrics graphs and run/workspace cards. */
import type { EnvironmentId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { ChartLineIcon, SettingsIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { cn } from "../../lib/utils";
import { MrpCardsViewer } from "./MrpCardsViewer";
import { defaultSelectedMetrics, formatStep, orderMetricKeys } from "./mrpChartMath";
import { environmentMrpClient, type MrpClient } from "./mrpClient";
import { MrpLiveChart } from "./MrpLiveChart";
import { MrpRecentTable } from "./MrpRecentTable";
import { MrpRunList } from "./MrpRunList";
import { MrpToolbar } from "./MrpToolbar";
import type { MrpPanelTab, MrpRunSummary } from "./mrpTypes";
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

function MrpEmptyState({ scoped }: { readonly scoped: boolean }) {
  const gt = useGT();
  const navigate = useNavigate();
  return (
    <div
      data-testid="mrp-empty-state"
      className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center"
    >
      <ChartLineIcon className="size-6 text-muted-foreground/60" />
      <div className="space-y-1">
        <p className="text-sm font-medium text-foreground">{gt`No training runs found`}</p>
        <p className="max-w-sm text-xs text-muted-foreground">
          {scoped
            ? gt`MarsCode looks for metrics.jsonl in this thread's workspace (runs/<run>, projects/<project>/runs/<run>) and in the run roots from Settings → Plugins → MRP Training.`
            : gt`Add a directory that holds your training runs in Settings → Plugins → MRP Training, or set MRP_RUNS_ROOT on the server.`}
        </p>
      </div>
      <Button
        size="compact"
        variant="outline"
        onClick={() => void navigate({ to: "/settings/plugins" })}
      >
        <SettingsIcon />
        {gt`Open MRP settings`}
      </Button>
    </div>
  );
}

function CardIdPills({
  cardIds,
}: {
  readonly cardIds: Readonly<Record<string, string>> | undefined;
}) {
  const entries = Object.entries(cardIds ?? {}).slice(0, 4);
  if (entries.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-1" data-testid="mrp-card-ids">
      {entries.map(([key, value]) => (
        <Badge key={key} size="sm" variant="outline" className="max-w-full">
          <span className="truncate">
            {key.replace(/_id$/, "").replace(/_card$/, "")}: {value}
          </span>
        </Badge>
      ))}
    </div>
  );
}

type MrpRunStream = ReturnType<typeof useMrpRunStream>;

function MrpWatchMetrics({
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
      {run ? (
        <div className="flex flex-col gap-1.5">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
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
          <CardIdPills cardIds={run.cardIds} />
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
        <div className="grid grid-cols-1 gap-3 @3xl:grid-cols-2">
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
  );
}

function hasAnyRun(runs: ReadonlyArray<MrpRunSummary>): boolean {
  return runs.length > 0;
}

export function MrpThreadPanel({
  environmentId,
  workspaceRoot,
  preferredRunId,
  preferredTab,
  requestSeq,
}: {
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string | null;
  readonly preferredRunId?: string | undefined;
  readonly preferredTab?: MrpPanelTab | undefined;
  readonly requestSeq?: number | undefined;
}) {
  return (
    <MrpThreadView
      client={environmentMrpClient(environmentId, workspaceRoot)}
      preferredRunId={preferredRunId}
      preferredTab={preferredTab}
      requestSeq={requestSeq}
    />
  );
}

export function MrpThreadView({
  client,
  preferredRunId,
  preferredTab,
  requestSeq,
}: {
  readonly client: MrpClient;
  readonly preferredRunId?: string | undefined;
  readonly preferredTab?: MrpPanelTab | undefined;
  readonly requestSeq?: number | undefined;
}) {
  const gt = useGT();
  const nowMs = useNowMs(15_000);
  const runsState = useMrpRuns(client, { liveWhen: hasAnyRun });
  const [selectedRunId, setSelectedRunId] = useState<string | null>(preferredRunId ?? null);
  const [tab, setTab] = useState<MrpPanelTab>(preferredTab ?? "metrics");
  const [appliedPreferred, setAppliedPreferred] = useState<{
    readonly runId: string | undefined;
    readonly tab: MrpPanelTab | undefined;
    readonly seq: number | undefined;
  }>({ runId: preferredRunId, tab: preferredTab, seq: requestSeq });
  if (
    appliedPreferred.seq !== requestSeq ||
    appliedPreferred.runId !== preferredRunId ||
    appliedPreferred.tab !== preferredTab
  ) {
    const seqChanged = appliedPreferred.seq !== requestSeq;
    setAppliedPreferred({ runId: preferredRunId, tab: preferredTab, seq: requestSeq });
    if (preferredRunId !== undefined && (seqChanged || preferredRunId !== appliedPreferred.runId)) {
      setSelectedRunId(preferredRunId);
    }
    if (preferredTab !== undefined && (seqChanged || preferredTab !== appliedPreferred.tab)) {
      setTab(preferredTab);
    }
  }
  const runs = runsState.runs;
  const effectiveRunId =
    (selectedRunId && runs.some((r) => r.runId === selectedRunId) ? selectedRunId : null) ??
    runsState.defaultRunId;
  const listedRun = runs.find((r) => r.runId === effectiveRunId) ?? null;
  const stream = useMrpRunStream(client, effectiveRunId);
  const [reloadNonce, setReloadNonce] = useState(0);

  if (runsState.loading && runs.length === 0) {
    return (
      <div className="p-4 text-xs text-muted-foreground" data-testid="mrp-loading">
        {gt`Looking for training runs…`}
      </div>
    );
  }

  const tabs: ReadonlyArray<{ readonly id: MrpPanelTab; readonly label: string }> = [
    { id: "metrics", label: gt`Watch Metrics` },
    { id: "cards", label: gt`Cards` },
  ];

  return (
    <div
      data-testid="mrp-thread-panel"
      className="@container flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3"
    >
      {runsState.error ? (
        <p className="rounded-md border border-destructive/30 bg-destructive/8 px-3 py-2 text-xs text-destructive-foreground">
          {gt`Unable to load training runs: ${{ error: runsState.error }}`}
        </p>
      ) : null}
      <div className="flex flex-col gap-2">
        {runs.length > 0 ? (
          <MrpRunList
            runs={runs}
            selectedRunId={effectiveRunId}
            onSelect={setSelectedRunId}
            onRefresh={() => {
              runsState.refresh();
              stream.reload();
              setReloadNonce((n) => n + 1);
            }}
            nowMs={nowMs}
          />
        ) : null}
        <div
          role="tablist"
          aria-label={gt`MRP view`}
          className="inline-flex w-fit rounded-md border border-border bg-muted/40 p-0.5"
        >
          {tabs.map((entry) => (
            <button
              key={entry.id}
              type="button"
              role="tab"
              aria-selected={tab === entry.id}
              data-testid={`mrp-tab-${entry.id}`}
              onClick={() => setTab(entry.id)}
              className={cn(
                "rounded-sm px-2.5 py-1 text-xs font-medium transition-colors",
                tab === entry.id
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {entry.label}
            </button>
          ))}
        </div>
      </div>

      {tab === "cards" ? (
        <MrpCardsViewer key={reloadNonce} client={client} runId={effectiveRunId} run={listedRun} />
      ) : effectiveRunId ? (
        <MrpWatchMetrics stream={stream} run={listedRun} runId={effectiveRunId} />
      ) : (
        <MrpEmptyState scoped={client.workspace !== null} />
      )}
    </div>
  );
}
