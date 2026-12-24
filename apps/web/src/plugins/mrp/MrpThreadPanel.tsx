/** Thread right-panel "MRP Training" tab: run picker plus live Watch Metrics graphs and run/workspace cards. */
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { ChartLineIcon, LayersIcon, SettingsIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "../../components/ui/button";
import { cn } from "../../lib/utils";
import { MrpCardsViewer } from "./MrpCardsViewer";
import { environmentMrpClient, type MrpClient } from "./mrpClient";
import { MrpRunList } from "./MrpRunList";
import {
  partitionThreadRuns,
  pickPreferredMatchedRun,
  resolveThreadMatchedRuns,
  type MrpThreadTargetLayer,
} from "./mrpThreadScope";
import type { MrpPanelTab, MrpRunSummary } from "./mrpTypes";
import { MrpWatchMetrics } from "./MrpWatchMetrics";
import { useMrpThreadTargetLayers } from "./useMrpThreadScope";
import { useMrpRuns, useMrpRunStream } from "./useMrpTraining";
import "./mrpSurface.css";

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

function hasAnyRun(runs: ReadonlyArray<MrpRunSummary>): boolean {
  return runs.length > 0;
}

export function MrpThreadPanel({
  environmentId,
  threadId,
  workspaceRoot,
  preferredRunId,
  preferredTab,
  requestSeq,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId?: ThreadId | null | undefined;
  readonly workspaceRoot: string | null;
  readonly preferredRunId?: string | undefined;
  readonly preferredTab?: MrpPanelTab | undefined;
  readonly requestSeq?: number | undefined;
}) {
  const targetLayers = useMrpThreadTargetLayers(environmentId, threadId);
  return (
    <MrpThreadView
      client={environmentMrpClient(environmentId, workspaceRoot)}
      targetLayers={targetLayers}
      preferredRunId={preferredRunId}
      preferredTab={preferredTab}
      requestSeq={requestSeq}
    />
  );
}

export function MrpThreadView({
  client,
  targetLayers,
  preferredRunId,
  preferredTab,
  requestSeq,
}: {
  readonly client: MrpClient;
  readonly targetLayers?: ReadonlyArray<MrpThreadTargetLayer> | null | undefined;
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
  const scopedToThread = targetLayers !== undefined && targetLayers !== null;
  const scopedResult = scopedToThread ? resolveThreadMatchedRuns(runs, targetLayers) : null;
  const { orderedRuns, otherRunIds } = partitionThreadRuns(
    runs,
    scopedResult?.matchedRuns ?? [],
    scopedToThread,
  );
  const preferredMatchedRunId = scopedResult
    ? (pickPreferredMatchedRun(scopedResult.matchedRuns)?.runId ?? null)
    : null;
  const effectiveRunId =
    (selectedRunId && runs.some((r) => r.runId === selectedRunId) ? selectedRunId : null) ??
    preferredMatchedRunId ??
    (scopedToThread ? null : runsState.defaultRunId);
  const listedRun = runs.find((r) => r.runId === effectiveRunId) ?? null;
  const stream = useMrpRunStream(client, effectiveRunId);
  const liveRun = stream.view?.run?.runId === effectiveRunId ? stream.view.run : listedRun;
  const [reloadNonce, setReloadNonce] = useState(0);

  if (runsState.loading && runs.length === 0) {
    return (
      <div className="p-4 text-xs text-muted-foreground" data-testid="mrp-loading">
        {gt`Looking for training runs…`}
      </div>
    );
  }

  const tabs = [
    { id: "metrics", label: gt`Watch Metrics`, Icon: ChartLineIcon },
    { id: "cards", label: gt`Cards`, Icon: LayersIcon },
  ] as const;

  return (
    <div
      data-testid="mrp-thread-panel"
      data-devtools-surface=""
      data-mrp-surface=""
      className="@container flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3"
    >
      {runsState.error ? (
        <p className="rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-xs text-destructive-foreground">
          {gt`Unable to load training runs: ${{ error: runsState.error }}`}
        </p>
      ) : null}
      <div className="flex flex-col gap-2">
        {orderedRuns.length > 0 ? (
          <MrpRunList
            runs={orderedRuns}
            selectedRunId={effectiveRunId}
            otherRunIds={otherRunIds}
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
          className="inline-flex w-fit items-center gap-0.5 rounded-lg border border-border bg-muted/50 p-0.5 dark:bg-code"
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
                "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                tab === entry.id
                  ? "bg-card text-foreground shadow-xs inset-shadow-2xs inset-shadow-foreground/8"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <entry.Icon className="size-3.5" />
              {entry.label}
            </button>
          ))}
        </div>
      </div>

      {tab === "cards" ? (
        <MrpCardsViewer key={reloadNonce} client={client} runId={effectiveRunId} run={liveRun} />
      ) : effectiveRunId ? (
        <MrpWatchMetrics stream={stream} run={listedRun} runId={effectiveRunId} />
      ) : scopedToThread && runs.length > 0 ? (
        <div
          data-testid="mrp-thread-unmatched-state"
          className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground"
        >
          {gt`No training runs matched this thread or its parent. Select a run above to inspect it.`}
        </div>
      ) : (
        <MrpEmptyState scoped={client.workspace !== null} />
      )}
    </div>
  );
}
