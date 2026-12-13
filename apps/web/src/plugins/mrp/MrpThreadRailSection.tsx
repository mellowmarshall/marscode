/** Thread details card summarizing the workspace's live MRP training run; renders nothing without runs. */
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ChartLineIcon, LayersIcon } from "lucide-react";

import { ThreadDetailsSection } from "../../components/chat/ThreadDetailsSection";
import { DevtoolsErrorBoundary } from "../../devtools/DevtoolsErrorBoundary";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { useRightPanelStore, type MrpPanelTarget } from "../../rightPanelStore";
import { useIsPluginEnabled } from "../usePlugin";
import { formatMetricValue, formatStep } from "./mrpChartMath";
import { environmentMrpClient, type MrpClient } from "./mrpClient";
import { MrpStatusBadge } from "./MrpRunList";
import type { MrpRunSummary } from "./mrpTypes";
import { useMrpRuns } from "./useMrpTraining";

const HEADLINE_METRICS = ["loss", "ce", "wall_tok_per_sec", "lr"] as const;
const RAIL_CARD_CLASS =
  "rounded-lg border border-border bg-card px-2 py-1.5 shadow-xs inset-shadow-2xs inset-shadow-foreground/8";

function headlineMetrics(run: MrpRunSummary): Array<readonly [string, number]> {
  const out: Array<readonly [string, number]> = [];
  for (const key of HEADLINE_METRICS) {
    const value = run.latestMetrics[key];
    if (value !== undefined) out.push([key, value]);
    if (out.length >= 3) break;
  }
  return out;
}

function hasWorkspaceRun(runs: ReadonlyArray<MrpRunSummary>): boolean {
  return runs.some((r) => r.inWorkspace === true);
}

function pickCardIds(run: MrpRunSummary): Array<readonly [string, string]> {
  const ids = run.cardIds ?? {};
  return (["model_card_id", "run_card_id"] as const)
    .filter((key) => typeof ids[key] === "string")
    .map((key) => [key.replace(/_card_id$/, ""), ids[key]!] as const);
}

export function MrpThreadRailCard({
  client,
  onOpen,
}: {
  readonly client: MrpClient;
  readonly onOpen: (target: MrpPanelTarget) => void;
}) {
  const gt = useGT();
  const runsState = useMrpRuns(client, { liveWhen: hasWorkspaceRun });
  const runs = runsState.runs.filter((r) => r.inWorkspace === true);
  const run = runs.find((r) => r.status === "live") ?? runs[0] ?? null;
  if (run === null) return null;
  const metrics = headlineMetrics(run);
  const cardIds = pickCardIds(run);
  const others = runs.length - 1;
  return (
    <ThreadDetailsSection
      data-thread-devtools-panel
      data-testid="mrp-thread-rail"
      headingId="thread-details-mrp-heading"
      title={gt`Training · MRP`}
    >
      <div className="px-2.5">
        <div className={`space-y-1 ${RAIL_CARD_CLASS}`}>
          <div className="flex min-w-0 items-center justify-between gap-1.5">
            <span className="min-w-0 truncate font-mono text-2xs font-medium">{run.name}</span>
            <MrpStatusBadge status={run.status} />
          </div>
          <div className="flex flex-wrap gap-x-2 font-mono text-3xs text-muted-foreground tabular-nums">
            <span data-testid="mrp-rail-step">
              {gt`step ${{ step: run.latestStep === null ? "-" : formatStep(run.latestStep) }}`}
              {run.totalSteps !== null ? ` / ${formatStep(run.totalSteps)}` : ""}
            </span>
            {metrics.map(([key, value]) => (
              <span key={key}>
                {key} <span className="text-foreground">{formatMetricValue(value)}</span>
              </span>
            ))}
          </div>
          {cardIds.length > 0 ? (
            <div className="flex flex-wrap gap-1">
              {cardIds.map(([label, value]) => (
                <Badge key={label} size="sm" variant="outline" className="max-w-full">
                  <span className="truncate">
                    {label}: {value}
                  </span>
                </Badge>
              ))}
            </div>
          ) : null}
          <div className="flex items-center gap-1 pt-0.5">
            <Button
              size="xs"
              variant="outline"
              data-testid="mrp-rail-watch"
              onClick={() => onOpen({ runId: run.runId, tab: "metrics" })}
            >
              <ChartLineIcon />
              {gt`Watch Metrics`}
            </Button>
            <Button
              size="xs"
              variant="ghost"
              data-testid="mrp-rail-cards"
              onClick={() => onOpen({ runId: run.runId, tab: "cards" })}
            >
              <LayersIcon />
              {gt`Cards`}
            </Button>
            {others > 0 ? (
              <span className="ml-auto text-3xs text-muted-foreground">
                {gt`+${{ n: others }} runs`}
              </span>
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
  if (!enabled || !workspaceRoot) return null;
  return (
    <DevtoolsErrorBoundary panelName="MRP Training" compact resetKeys={[workspaceRoot]}>
      <MrpThreadRailCard
        client={environmentMrpClient(environmentId, workspaceRoot)}
        onOpen={(target) =>
          useRightPanelStore.getState().openMrp(scopeThreadRef(environmentId, threadId), target)
        }
      />
    </DevtoolsErrorBoundary>
  );
}
