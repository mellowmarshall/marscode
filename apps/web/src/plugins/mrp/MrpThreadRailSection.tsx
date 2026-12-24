/** Thread details card summarizing the workspace's live MRP training run; renders nothing without runs. */
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react";
import { ChartLineIcon, LayersIcon } from "lucide-react";

import { ThreadDetailsSection } from "../../components/chat/ThreadDetailsSection";
import { Button } from "../../components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { DevtoolsErrorBoundary } from "../../devtools/DevtoolsErrorBoundary";
import { useRightPanelStore, type MrpPanelTarget } from "../../rightPanelStore";
import { useIsPluginEnabled } from "../usePlugin";
import { environmentMrpClient, type MrpClient } from "./mrpClient";
import {
  formatCompactProgress,
  formatMetricDisplay,
  headlineMetricKeys,
  metricLabel,
  stepProgressPercent,
} from "./mrpMetricLabels";
import { MrpStatusDot, mrpCardIdEntries, mrpStatusFillClass } from "./MrpRunList";
import type { MrpRunSummary } from "./mrpTypes";
import {
  pickPreferredMatchedRun,
  resolveThreadMatchedRuns,
  type MrpThreadTargetLayer,
} from "./mrpThreadScope";
import { useMrpThreadTargetLayers } from "./useMrpThreadScope";
import { useMrpRuns } from "./useMrpTraining";
import "./mrpSurface.css";

function hasWorkspaceRun(runs: ReadonlyArray<MrpRunSummary>): boolean {
  return runs.some((r) => r.inWorkspace === true);
}

export function MrpThreadRailCard({
  client,
  onOpen,
  targetLayers,
}: {
  readonly client: MrpClient;
  readonly onOpen: (target: MrpPanelTarget) => void;
  /** When provided (even empty), restricts the rail card strictly to this thread/parent lineage. */
  readonly targetLayers?: ReadonlyArray<MrpThreadTargetLayer> | null | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const scopedToThread = targetLayers !== undefined && targetLayers !== null;
  const runsState = useMrpRuns(client, {
    liveWhen: scopedToThread
      ? (runs) => resolveThreadMatchedRuns(runs, targetLayers).matchedRuns.length > 0
      : hasWorkspaceRun,
  });
  const scopedResult = scopedToThread
    ? resolveThreadMatchedRuns(runsState.runs, targetLayers)
    : null;
  const runs = scopedResult
    ? scopedResult.matchedRuns
    : runsState.runs.filter((r) => r.inWorkspace === true);
  const run = scopedResult
    ? pickPreferredMatchedRun(runs)
    : (runs.find((r) => r.status === "live") ?? runs[0] ?? null);
  if (run === null) return null;
  const metrics = headlineMetricKeys(run.latestMetrics, 3);
  const cardIds = mrpCardIdEntries(run.cardIds);
  const others = runs.length - 1;
  const pct = stepProgressPercent(run.latestStep, run.totalSteps);
  const statusText =
    run.status === "live" ? gt`Live` : run.status === "completed" ? gt`Completed` : gt`Idle`;
  return (
    <ThreadDetailsSection
      data-thread-devtools-panel
      data-testid="mrp-thread-rail"
      headingId="thread-details-mrp-heading"
      title={gt`Training · MRP`}
    >
      <div className="px-2.5" data-devtools-surface="" data-mrp-surface="">
        <div className="space-y-1.5 rounded-lg border border-border bg-card px-2 py-1.5 text-2xs shadow-xs inset-shadow-2xs inset-shadow-foreground/8 transition-colors hover:bg-muted/30">
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  data-testid="mrp-rail-header"
                  aria-label={gt`Watch metrics for ${{ name: run.name }}`}
                  onClick={() => onOpen({ runId: run.runId, tab: "metrics" })}
                  className="flex w-full min-w-0 items-center justify-between gap-1.5 rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                />
              }
            >
              <span className="flex min-w-0 flex-1 items-center gap-1.5">
                <MrpStatusDot status={run.status} />
                <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                  {run.name}
                </span>
              </span>
              <span
                data-testid="mrp-rail-step"
                className="shrink-0 whitespace-nowrap font-mono text-3xs tabular-nums text-muted-foreground"
              >
                {formatCompactProgress(run.latestStep, run.totalSteps)}
              </span>
            </TooltipTrigger>
            <TooltipPopup side="top" className="max-w-xs break-words">
              <div data-testid="mrp-rail-tooltip" className="flex flex-col gap-0.5">
                <span className="font-medium">
                  {run.group ? `${run.group}/${run.name}` : run.name}
                </span>
                <span>{statusText}</span>
                {scopedResult?.inherited ? <span>{gt`Matched from parent thread`}</span> : null}
                {cardIds.map(([label, value]) => (
                  <span key={label} className="font-mono text-3xs">
                    {label}: {value}
                  </span>
                ))}
              </div>
            </TooltipPopup>
          </Tooltip>

          {metrics.length > 0 ? (
            <div className="grid grid-cols-3 gap-1 rounded-md bg-muted/40 px-1.5 py-1 dark:bg-code/60">
              {metrics.map((key) => (
                <div key={key} className="min-w-0" data-testid={`mrp-rail-metric-${key}`}>
                  <div className="truncate text-3xs leading-tight text-muted-foreground">
                    {metricLabel(key, messages)}
                  </div>
                  <div className="truncate font-mono text-2xs leading-tight font-medium text-foreground tabular-nums">
                    {formatMetricDisplay(key, run.latestMetrics[key])}
                  </div>
                </div>
              ))}
            </div>
          ) : null}

          {pct !== null ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <div
                    data-testid="mrp-rail-progress"
                    className="h-1 w-full overflow-hidden rounded-full bg-muted"
                  />
                }
              >
                <div
                  className={`h-full rounded-full transition-[width] duration-500 ease-out ${mrpStatusFillClass(run.status)}`}
                  style={{ width: `${pct}%` }}
                />
              </TooltipTrigger>
              <TooltipPopup side="bottom">
                {gt`Step ${{ step: String(run.latestStep ?? 0) }} of ${{ total: String(run.totalSteps) }} (${{ pct: pct.toFixed(1) }}%)`}
              </TooltipPopup>
            </Tooltip>
          ) : null}

          <div className="flex items-center justify-between gap-1 pt-0.5">
            <div className="flex min-w-0 items-center gap-1">
              <Button
                size="micro"
                variant="outline"
                className="whitespace-nowrap"
                data-testid="mrp-rail-watch"
                onClick={() => onOpen({ runId: run.runId, tab: "metrics" })}
              >
                <ChartLineIcon />
                {gt`Metrics`}
              </Button>
              <Button
                size="micro"
                variant="ghost"
                className="whitespace-nowrap"
                data-testid="mrp-rail-cards"
                onClick={() => onOpen({ runId: run.runId, tab: "cards" })}
              >
                <LayersIcon />
                {gt`Cards`}
              </Button>
            </div>
            {others > 0 ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span
                      data-testid="mrp-rail-others"
                      className="shrink-0 whitespace-nowrap rounded-full bg-muted/70 px-1.5 py-px font-mono text-3xs tabular-nums text-muted-foreground"
                    />
                  }
                >
                  {`+${others}`}
                </TooltipTrigger>
                <TooltipPopup side="top">
                  {scopedResult
                    ? gt`${{ n: runs.length }} runs matched to this thread`
                    : gt`${{ n: runs.length }} runs in workspace`}
                </TooltipPopup>
              </Tooltip>
            ) : null}
          </div>
        </div>
      </div>
    </ThreadDetailsSection>
  );
}

export function MrpThreadRailSection({
  environmentId,
  threadId,
  workspaceRoot,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceRoot: string | null;
}) {
  const enabled = useIsPluginEnabled("mrp", environmentId);
  const targetLayers = useMrpThreadTargetLayers(environmentId, enabled ? threadId : null);
  if (!enabled || !workspaceRoot) return null;
  return (
    <DevtoolsErrorBoundary panelName="MRP Training" compact resetKeys={[workspaceRoot, threadId]}>
      <MrpThreadRailCard
        client={environmentMrpClient(environmentId, workspaceRoot)}
        targetLayers={targetLayers}
        onOpen={(target) =>
          useRightPanelStore.getState().openMrp(scopeThreadRef(environmentId, threadId), target)
        }
      />
    </DevtoolsErrorBoundary>
  );
}
