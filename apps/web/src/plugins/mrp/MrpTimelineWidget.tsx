/** Inline chat-timeline cards for MRP commands and for training/sync commands that match a discovered run. */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT, useMessages } from "gt-react";
import { ChartLineIcon, LayersIcon, PanelRightIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../../components/ui/button";
import { cn } from "../../lib/utils";
import { useRightPanelStore, type MrpPanelTarget } from "../../rightPanelStore";
import { orderMetricKeys } from "./mrpChartMath";
import { environmentMrpClient, type MrpClient } from "./mrpClient";
import { MrpLiveChart } from "./MrpLiveChart";
import {
  formatCompactProgress,
  formatMetricDisplay,
  headlineMetricKeys,
  metricLabel,
} from "./mrpMetricLabels";
import { MrpStatusBadge, mrpCardIdEntries } from "./MrpRunList";
import {
  MRP_TIMELINE_CARD_CLASS,
  MrpTimelineCardShell,
  MrpTimelineIconBadge,
  MrpVerbTag,
} from "./MrpTimelineCardShell";
import { MrpTimelineCardTarget } from "./MrpTimelineCardTarget";
import { matchRunForHint, type MrpTimelineTarget } from "./mrpTimelineCommand";
import type { MrpRunSummary } from "./mrpTypes";
import { useMrpInlineRunMetrics } from "./useMrpInlineRunMetrics";
import { useMrpRuns } from "./useMrpTraining";

function runTitle(run: MrpRunSummary): string {
  return run.group ? `${run.group}/${run.name}` : run.name;
}

function MrpRunTargetCard({
  client,
  target,
  run: listedRun,
  defaultExpanded,
  onOpen,
}: {
  readonly client: MrpClient;
  readonly target: MrpTimelineTarget;
  readonly run: MrpRunSummary;
  readonly defaultExpanded: boolean;
  readonly onOpen: (target: MrpPanelTarget) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [expandedChoice, setExpandedChoice] = useState<boolean | null>(null);
  const expanded = expandedChoice ?? (defaultExpanded || listedRun.status === "live");
  const metrics = useMrpInlineRunMetrics(
    client,
    listedRun.runId,
    listedRun.status === "live",
    expanded,
  );
  const run = metrics.run?.runId === listedRun.runId ? metrics.run : listedRun;
  const orderedKeys = orderMetricKeys(metrics.metricKeys);
  const chartKeys = orderedKeys.slice(0, 2);
  const kpis = headlineMetricKeys(run.latestMetrics, 4);
  const cardIds = mrpCardIdEntries(run.cardIds).slice(0, 2);
  return (
    <MrpTimelineCardShell
      testId="mrp-timeline-run"
      icon={<ChartLineIcon />}
      title={runTitle(run)}
      verb={target.verb}
      expanded={expanded}
      onToggle={() => setExpandedChoice(!expanded)}
      badges={
        <>
          <span
            data-testid="mrp-timeline-step"
            className="font-mono text-2xs tabular-nums whitespace-nowrap text-muted-foreground"
          >
            {gt`step ${{ step: formatCompactProgress(run.latestStep, run.totalSteps) }}`}
          </span>
          <MrpStatusBadge status={run.status} />
        </>
      }
    >
      {kpis.length > 0 ? (
        <div className="grid grid-cols-2 gap-2 rounded-lg bg-muted/35 px-2.5 py-1.5 sm:grid-cols-4 dark:bg-code/55">
          {kpis.map((key) => (
            <div key={key} data-testid={`mrp-timeline-metric-${key}`} className="min-w-0">
              <div className="truncate text-3xs text-muted-foreground">
                {metricLabel(key, messages)}
              </div>
              <div className="truncate font-mono text-xs font-semibold tabular-nums text-foreground">
                {formatMetricDisplay(key, run.latestMetrics[key])}
              </div>
            </div>
          ))}
        </div>
      ) : null}
      {cardIds.length > 0 ? (
        <div
          data-testid="mrp-timeline-card-ids"
          className="flex min-w-0 flex-wrap gap-x-3 gap-y-0.5 font-mono text-3xs text-muted-foreground"
        >
          {cardIds.map(([label, value]) => (
            <span key={label} className="min-w-0 truncate">
              {label}: <span className="text-foreground">{value}</span>
            </span>
          ))}
        </div>
      ) : null}
      {expanded ? (
        metrics.points.length > 0 && chartKeys.length > 0 ? (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2" data-testid="mrp-timeline-charts">
            {chartKeys.map((key) => (
              <MrpLiveChart
                key={key}
                metricKey={key}
                colorIndex={orderedKeys.indexOf(key)}
                points={metrics.points}
                smoothing={0.6}
                logScale={false}
                compact
              />
            ))}
          </div>
        ) : (
          <p className="rounded-lg border border-dashed border-border px-2 py-3 text-center text-2xs text-muted-foreground">
            {metrics.loading ? gt`Loading run metrics…` : gt`Waiting for the first metrics row…`}
          </p>
        )
      ) : null}
      <div className="flex flex-wrap items-center gap-1 pt-0.5">
        <Button
          size="xs"
          variant="outline"
          data-testid="mrp-timeline-watch"
          onClick={() => onOpen({ runId: run.runId, tab: "metrics" })}
        >
          <PanelRightIcon />
          {gt`Watch in Sidebar`}
        </Button>
        <Button
          size="xs"
          variant="ghost"
          data-testid="mrp-timeline-cards"
          onClick={() => onOpen({ runId: run.runId, tab: "cards" })}
        >
          <LayersIcon />
          {gt`View Cards`}
        </Button>
      </div>
    </MrpTimelineCardShell>
  );
}

function MrpWaitingCard({
  target,
  loading,
  isLiveTurn,
  onOpen,
}: {
  readonly target: MrpTimelineTarget;
  readonly loading: boolean;
  readonly isLiveTurn: boolean;
  readonly onOpen: (target: MrpPanelTarget) => void;
}) {
  const gt = useGT();
  const statusText =
    target.runHint === null && !isLiveTurn
      ? null
      : loading
        ? gt`Looking for training runs…`
        : gt`Waiting for metrics.jsonl…`;
  return (
    <section
      data-testid="mrp-timeline-waiting"
      data-devtools-surface=""
      data-mrp-surface=""
      className={cn(MRP_TIMELINE_CARD_CLASS, "flex min-w-0 flex-wrap items-center gap-2 px-3 py-2")}
    >
      <MrpTimelineIconBadge>
        <ChartLineIcon />
      </MrpTimelineIconBadge>
      {target.runHint ? (
        <span className="min-w-0 truncate font-medium text-foreground">{target.runHint}</span>
      ) : null}
      <MrpVerbTag verb={target.verb} />
      {statusText ? <span className="text-2xs text-muted-foreground">{statusText}</span> : null}
      <Button
        size="xs"
        variant="ghost"
        className="ml-auto"
        data-testid="mrp-timeline-open-sidebar"
        onClick={() => onOpen({ tab: "metrics" })}
      >
        <PanelRightIcon />
        {gt`Open MRP Sidebar`}
      </Button>
    </section>
  );
}

function hasAnyRun(runs: ReadonlyArray<MrpRunSummary>): boolean {
  return runs.length > 0;
}

export function MrpTimelineWidgetCards({
  client,
  threadRef,
  targets,
  isLiveTurn = false,
}: {
  readonly client: MrpClient;
  readonly threadRef: ScopedThreadRef;
  readonly targets: ReadonlyArray<MrpTimelineTarget>;
  readonly isLiveTurn?: boolean;
}) {
  const needsRuns = targets.some((t) => t.runHint !== null || isLiveTurn);
  const runsState = useMrpRuns(needsRuns ? client : null, { liveWhen: hasAnyRun });
  const onOpen = (target: MrpPanelTarget) =>
    useRightPanelStore.getState().openMrp(threadRef, target);
  const cards = targets
    .map((target, index) => {
      const key = `${target.verb}:${target.runHint ?? ""}:${target.cardHint ?? ""}`;
      const isLast = index === targets.length - 1;
      if (target.verb === "card") {
        return (
          <MrpTimelineCardTarget
            key={key}
            client={client}
            target={target}
            run={isLiveTurn ? matchRunForHint(runsState.runs, null) : null}
            defaultExpanded={isLast}
            onOpen={onOpen}
          />
        );
      }
      const run =
        target.runHint !== null
          ? matchRunForHint(runsState.runs, target.runHint)
          : isLiveTurn
            ? matchRunForHint(runsState.runs, null)
            : null;
      if (run) {
        return (
          <MrpRunTargetCard
            key={`${key}:${run.runId}`}
            client={client}
            target={target}
            run={run}
            defaultExpanded={isLast}
            onOpen={onOpen}
          />
        );
      }
      if (target.onlyWhenMatched === true) return null;
      return (
        <MrpWaitingCard
          key={key}
          target={target}
          loading={runsState.loading}
          isLiveTurn={isLiveTurn}
          onOpen={onOpen}
        />
      );
    })
    .filter((card) => card !== null);
  if (cards.length === 0) return null;
  return (
    <div className="flex flex-col gap-1.5" data-testid="mrp-timeline-widget">
      {cards}
    </div>
  );
}

export function MrpTimelineWidget({
  environmentId,
  workspaceRoot,
  threadRef,
  targets,
  isLiveTurn = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string | null;
  readonly threadRef: ScopedThreadRef;
  readonly targets: ReadonlyArray<MrpTimelineTarget>;
  readonly isLiveTurn?: boolean;
}) {
  return (
    <MrpTimelineWidgetCards
      client={environmentMrpClient(environmentId, workspaceRoot)}
      threadRef={threadRef}
      targets={targets}
      isLiveTurn={isLiveTurn}
    />
  );
}
