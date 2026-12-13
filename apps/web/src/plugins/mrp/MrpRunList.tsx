/** Selectable list of discovered MRP training runs with live/idle/completed badges. */
import { useGT } from "gt-react";
import { RefreshCwIcon } from "lucide-react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { formatMetricValue, formatStep } from "./mrpChartMath";
import { MRP_PRIORITY_METRICS, type MrpRunSummary } from "./mrpTypes";

function relativeAge(updatedAtMs: number, nowMs: number): string {
  const s = Math.max(0, Math.round((nowMs - updatedAtMs) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86_400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86_400)}d`;
}

function headlineMetric(run: MrpRunSummary): readonly [string, number] | null {
  for (const key of MRP_PRIORITY_METRICS) {
    const v = run.latestMetrics[key];
    if (v !== undefined) return [key, v];
  }
  return null;
}

function StatusBadge({ status }: { readonly status: MrpRunSummary["status"] }) {
  const gt = useGT();
  if (status === "live") {
    return (
      <Badge size="sm" variant="success" data-testid="mrp-run-status-live">
        <span className="relative mr-1 flex size-1.5">
          <span className="absolute inline-flex size-full animate-ping rounded-full bg-success opacity-70" />
          <span className="relative inline-flex size-1.5 rounded-full bg-success" />
        </span>
        {gt`Live`}
      </Badge>
    );
  }
  return (
    <Badge size="sm" variant={status === "completed" ? "info" : "secondary"}>
      {status === "completed" ? gt`Completed` : gt`Idle`}
    </Badge>
  );
}

export function MrpRunList({
  runs,
  selectedRunId,
  onSelect,
  onRefresh,
  nowMs,
}: {
  readonly runs: ReadonlyArray<MrpRunSummary>;
  readonly selectedRunId: string | null;
  readonly onSelect: (runId: string) => void;
  readonly onRefresh: () => void;
  readonly nowMs: number;
}) {
  const gt = useGT();
  return (
    <aside className="flex shrink-0 flex-col gap-2 lg:min-h-0 lg:w-72">
      <div className="flex items-center justify-between">
        <h2 className="text-xs font-medium text-muted-foreground">
          {gt`Runs (${{ count: runs.length }})`}
        </h2>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Refresh training runs`}
          onClick={onRefresh}
        >
          <RefreshCwIcon />
        </Button>
      </div>
      <ul
        role="listbox"
        aria-label={gt`Training runs`}
        className="flex max-h-64 flex-col gap-1 overflow-y-auto lg:max-h-none"
      >
        {runs.map((run) => {
          const active = run.runId === selectedRunId;
          const headline = headlineMetric(run);
          return (
            <li key={run.runId}>
              <button
                type="button"
                role="option"
                aria-selected={active}
                data-testid={`mrp-run-${run.name}`}
                onClick={() => onSelect(run.runId)}
                className={`flex w-full flex-col gap-1 rounded-md border px-2.5 py-2 text-left transition-colors ${
                  active
                    ? "border-info/40 bg-info/8"
                    : "border-transparent hover:border-border hover:bg-muted/40"
                }`}
              >
                <div className="flex min-w-0 items-center justify-between gap-2">
                  <span className="truncate font-mono text-xs font-medium text-foreground">
                    {run.name}
                  </span>
                  <StatusBadge status={run.status} />
                </div>
                <div className="flex min-w-0 items-center justify-between gap-2 font-mono text-2xs tabular-nums text-muted-foreground">
                  <span className="truncate">
                    {run.group ? `${run.group} · ` : ""}
                    {gt`step ${{ step: run.latestStep === null ? "-" : formatStep(run.latestStep) }}`}
                    {headline ? ` · ${headline[0]} ${formatMetricValue(headline[1])}` : ""}
                  </span>
                  <span className="shrink-0">
                    {gt`${{ age: relativeAge(run.updatedAtMs, nowMs) }} ago`}
                  </span>
                </div>
              </button>
            </li>
          );
        })}
      </ul>
    </aside>
  );
}
