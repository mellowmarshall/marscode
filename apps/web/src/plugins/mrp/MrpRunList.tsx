/** Compact, horizontally scrolling MRP run picker with live/idle/completed badges for the thread panel. */
import { useGT } from "gt-react";
import { RefreshCwIcon } from "lucide-react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { cn } from "../../lib/utils";
import { formatStep } from "./mrpChartMath";
import type { MrpRunSummary } from "./mrpTypes";

function relativeAge(updatedAtMs: number, nowMs: number): string {
  const s = Math.max(0, Math.round((nowMs - updatedAtMs) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86_400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86_400)}d`;
}

export function MrpStatusBadge({ status }: { readonly status: MrpRunSummary["status"] }) {
  const gt = useGT();
  if (status === "live") {
    return (
      <Badge size="sm" variant="success" data-testid="mrp-run-status-live">
        <span className="relative mr-1 flex size-1.5">
          <span className="absolute inline-flex size-full animate-ping rounded-full bg-success opacity-70 motion-reduce:animate-none" />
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
    <div className="flex min-w-0 items-center gap-1.5">
      <ul
        role="listbox"
        aria-label={gt`Training runs`}
        aria-orientation="horizontal"
        className="flex min-w-0 flex-1 gap-1.5 overflow-x-auto pb-0.5"
      >
        {runs.map((run) => {
          const active = run.runId === selectedRunId;
          return (
            <li key={run.runId} className="shrink-0">
              <button
                type="button"
                role="option"
                aria-selected={active}
                data-testid={`mrp-run-${run.name}`}
                onClick={() => onSelect(run.runId)}
                className={cn(
                  "flex max-w-56 flex-col gap-0.5 rounded-md border px-2 py-1 text-left transition-colors",
                  active
                    ? "border-info/40 bg-info/8"
                    : "border-border/70 hover:border-border hover:bg-muted/40",
                )}
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate font-mono text-xs font-medium text-foreground">
                    {run.name}
                  </span>
                  <MrpStatusBadge status={run.status} />
                </span>
                <span className="truncate font-mono text-2xs tabular-nums text-muted-foreground">
                  {gt`step ${{ step: run.latestStep === null ? "-" : formatStep(run.latestStep) }}`}
                  {` · ${relativeAge(run.updatedAtMs, nowMs)}`}
                  {run.inWorkspace ? "" : ` · ${gt`run root`}`}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label={gt`Refresh training runs`}
        onClick={onRefresh}
      >
        <RefreshCwIcon />
      </Button>
    </div>
  );
}
