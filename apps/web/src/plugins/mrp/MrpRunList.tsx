/** Horizontally scrolling MRP run picker plus the shared status dot, pill, and card-ID helpers. */
import { useGT, useMessages } from "gt-react";
import { RefreshCwIcon } from "lucide-react";

import { Button } from "../../components/ui/button";
import type { MessageResolver } from "../../i18n/messages";
import { cn } from "../../lib/utils";
import { formatStep } from "./mrpChartMath";
import { formatMetricDisplay, headlineMetricKeys, metricLabel } from "./mrpMetricLabels";
import type { MrpRunSummary } from "./mrpTypes";

const PRIMARY_CARD_KEYS = ["model_card_id", "run_card_id"];

export function mrpCardIdEntries(
  cardIds: Readonly<Record<string, string>> | undefined,
): Array<readonly [string, string]> {
  const seen = new Set<string>();
  const out: Array<readonly [string, string]> = [];
  const sorted = Object.entries(cardIds ?? {})
    .filter(([, value]) => typeof value === "string" && value.length > 0)
    .toSorted(([a], [b]) => {
      const ai = PRIMARY_CARD_KEYS.indexOf(a);
      const bi = PRIMARY_CARD_KEYS.indexOf(b);
      return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi);
    });
  for (const [key, value] of sorted) {
    const label = key.replace(/_id$/, "").replace(/_card$/, "");
    if (seen.has(label)) continue;
    seen.add(label);
    out.push([label, value] as const);
  }
  return out;
}

export function mrpStatusFillClass(status: MrpRunSummary["status"]): string {
  if (status === "live") return "bg-success";
  if (status === "completed") return "bg-info";
  return "bg-muted-foreground/50";
}

function relativeAge(updatedAtMs: number, nowMs: number): string {
  const s = Math.max(0, Math.round((nowMs - updatedAtMs) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86_400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86_400)}d`;
}

export function MrpStatusDot({ status }: { readonly status: MrpRunSummary["status"] }) {
  const gt = useGT();
  if (status === "live") {
    return (
      <span
        data-testid="mrp-run-status-live"
        role="img"
        aria-label={gt`Live`}
        className="size-1.5 shrink-0 animate-pulse rounded-full bg-success motion-reduce:animate-none"
      />
    );
  }
  return (
    <span
      aria-hidden
      className={cn(
        "size-1.5 shrink-0 rounded-full",
        status === "completed" ? "bg-info" : "bg-muted-foreground/45",
      )}
    />
  );
}

export function MrpStatusBadge({ status }: { readonly status: MrpRunSummary["status"] }) {
  const gt = useGT();
  const live = status === "live";
  return (
    <span
      data-testid={live ? "mrp-run-status-live" : undefined}
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-px text-3xs font-medium whitespace-nowrap",
        live
          ? "border-success/35 bg-success/12 text-success-foreground dark:bg-success/20"
          : status === "completed"
            ? "border-info/35 bg-info/12 text-info-foreground dark:bg-info/20"
            : "border-border bg-muted/60 text-muted-foreground",
      )}
    >
      {live ? (
        <span className="relative flex size-1.5">
          <span className="absolute inline-flex size-full animate-ping rounded-full bg-success opacity-70 motion-reduce:animate-none" />
          <span className="relative inline-flex size-1.5 rounded-full bg-success" />
        </span>
      ) : (
        <span aria-hidden className={cn("size-1.5 rounded-full", mrpStatusFillClass(status))} />
      )}
      {live ? gt`Live` : status === "completed" ? gt`Completed` : gt`Idle`}
    </span>
  );
}

function runMetaLine(
  run: MrpRunSummary,
  nowMs: number,
  stepWord: string,
  messages: MessageResolver,
): string {
  const parts = [`${stepWord} ${run.latestStep === null ? "-" : formatStep(run.latestStep)}`];
  const [lead] = headlineMetricKeys(run.latestMetrics, 1);
  if (lead) {
    parts.push(
      `${metricLabel(lead, messages).toLowerCase()} ${formatMetricDisplay(lead, run.latestMetrics[lead])}`,
    );
  }
  parts.push(relativeAge(run.updatedAtMs, nowMs));
  return parts.join(" · ");
}

export function MrpRunList({
  runs,
  selectedRunId,
  onSelect,
  onRefresh,
  nowMs,
  otherRunIds,
}: {
  readonly runs: ReadonlyArray<MrpRunSummary>;
  readonly selectedRunId: string | null;
  readonly onSelect: (runId: string) => void;
  readonly onRefresh: () => void;
  readonly nowMs: number;
  readonly otherRunIds?: ReadonlySet<string> | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const stepWord = gt`step`;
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
                  "flex max-w-60 min-w-36 flex-col gap-0.5 rounded-lg border px-2.5 py-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  active
                    ? "border-info/45 bg-info/10 shadow-xs"
                    : "border-border bg-card hover:bg-muted/40",
                )}
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <MrpStatusDot status={run.status} />
                  <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                    {run.name}
                  </span>
                  {run.status === "live" ? (
                    <span className="shrink-0 rounded-full bg-success/14 px-1 text-3xs font-medium text-success-foreground dark:bg-success/22">
                      {gt`Live`}
                    </span>
                  ) : null}
                </span>
                <span className="truncate font-mono text-3xs tabular-nums text-muted-foreground">
                  {runMetaLine(run, nowMs, stepWord, messages)}
                  {otherRunIds?.has(run.runId) ? ` · ${gt`other thread`}` : ""}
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
