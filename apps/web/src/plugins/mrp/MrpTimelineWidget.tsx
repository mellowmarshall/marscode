/** Inline chat-timeline cards for `mrp train`, `mrp watch-metrics`, and `mrp card` commands. */
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ChartLineIcon, LayersIcon, PanelRightIcon } from "lucide-react";
import { useState } from "react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { cn } from "../../lib/utils";
import { useRightPanelStore, type MrpPanelTarget } from "../../rightPanelStore";
import { formatMetricValue, formatStep, orderMetricKeys } from "./mrpChartMath";
import { environmentMrpClient, type MrpClient } from "./mrpClient";
import { MrpLiveChart } from "./MrpLiveChart";
import { MrpStatusBadge } from "./MrpRunList";
import {
  MRP_TIMELINE_CARD_CLASS,
  MRP_VERB_LABEL,
  MrpTimelineCardShell,
} from "./MrpTimelineCardShell";
import { MrpTimelineCardTarget } from "./MrpTimelineCardTarget";
import { matchRunForHint, type MrpTimelineTarget } from "./mrpTimelineCommand";
import type { MrpRunSummary } from "./mrpTypes";
import { useMrpInlineRunMetrics } from "./useMrpInlineRunMetrics";
import { useMrpRuns } from "./useMrpTraining";

const HEADLINE_METRICS = ["loss", "ce", "lr", "wall_tok_per_sec", "acc_ema"] as const;
function runTitle(run: MrpRunSummary): string {
  return run.group ? `${run.group}/${run.name}` : run.name;
}

function headline(run: MrpRunSummary): Array<readonly [string, number]> {
  const out: Array<readonly [string, number]> = [];
  for (const key of HEADLINE_METRICS) {
    const value = run.latestMetrics[key];
    if (value !== undefined && out.length < 4) out.push([key, value]);
  }
  return out;
}

function cardIdBadges(run: MrpRunSummary): Array<readonly [string, string]> {
  const ids = run.cardIds ?? {};
  return (["model_card_id", "run_card_id"] as const)
    .filter((key) => typeof ids[key] === "string")
    .map((key) => [key.replace(/_card_id$/, ""), ids[key]!] as const);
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
  const [expandedChoice, setExpandedChoice] = useState<boolean | null>(null);
  const expanded = expandedChoice ?? (defaultExpanded || listedRun.status === "live");
  const metrics = useMrpInlineRunMetrics(
    client,
    listedRun.runId,
    listedRun.status === "live",
    expanded,
  );
  const run = metrics.run?.runId === listedRun.runId ? metrics.run : listedRun;
  const chartKeys = orderMetricKeys(metrics.metricKeys).slice(0, 2);
  const cardIds = cardIdBadges(run);
  return (
    <MrpTimelineCardShell
      testId="mrp-timeline-run"
      icon={<ChartLineIcon />}
      title={runTitle(run)}
      verb={target.verb}
      expanded={expanded}
      onToggle={() => setExpandedChoice(!expanded)}
      badges={
        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          <span
            data-testid="mrp-timeline-step"
            className="font-mono text-2xs tabular-nums text-muted-foreground"
          >
            {gt`step ${{ step: run.latestStep === null ? "-" : formatStep(run.latestStep) }}`}
            {run.totalSteps !== null ? ` / ${formatStep(run.totalSteps)}` : ""}
          </span>
          <MrpStatusBadge status={run.status} />
        </span>
      }
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-2xs tabular-nums text-muted-foreground">
        {headline(run).map(([key, value]) => (
          <span key={key} data-testid={`mrp-timeline-metric-${key}`}>
            {key} <span className="text-foreground">{formatMetricValue(value)}</span>
          </span>
        ))}
        {cardIds.map(([label, value]) => (
          <Badge key={label} size="sm" variant="outline" className="max-w-full">
            <span className="truncate">
              {label}: {value}
            </span>
          </Badge>
        ))}
      </div>
      {expanded ? (
        metrics.points.length > 0 && chartKeys.length > 0 ? (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2" data-testid="mrp-timeline-charts">
            {chartKeys.map((key) => (
              <MrpLiveChart
                key={key}
                metricKey={key}
                points={metrics.points}
                smoothing={0.6}
                logScale={false}
              />
            ))}
          </div>
        ) : (
          <p className="rounded-md border border-dashed border-border px-2 py-3 text-center text-2xs text-muted-foreground">
            {metrics.loading ? gt`Loading run metrics…` : gt`Waiting for the first metrics row…`}
          </p>
        )
      ) : null}
      <div className="flex flex-wrap items-center gap-1">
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
      className={cn(
        MRP_TIMELINE_CARD_CLASS,
        "flex min-w-0 flex-wrap items-center gap-2 px-2.5 py-1.5",
      )}
    >
      <ChartLineIcon className="size-3.5 shrink-0 text-muted-foreground" />
      <Badge size="sm" variant="outline" className="shrink-0">
        {MRP_VERB_LABEL[target.verb]}
      </Badge>
      {target.runHint ? (
        <span className="min-w-0 truncate font-mono text-foreground">{target.runHint}</span>
      ) : null}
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
  return (
    <div className="flex flex-col gap-1.5" data-testid="mrp-timeline-widget">
      {targets.map((target, index) => {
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
        return run ? (
          <MrpRunTargetCard
            key={`${key}:${run.runId}`}
            client={client}
            target={target}
            run={run}
            defaultExpanded={isLast}
            onOpen={onOpen}
          />
        ) : (
          <MrpWaitingCard
            key={key}
            target={target}
            loading={runsState.loading}
            isLiveTurn={isLiveTurn}
            onOpen={onOpen}
          />
        );
      })}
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
