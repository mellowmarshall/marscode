/** Stream, smoothing, scale, and metric-selection controls for the MRP training view. */
import { useGT, useMessages } from "gt-react";
import { PauseIcon, PlayIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../../components/ui/button";
import { cn } from "../../lib/utils";
import { metricLabel, metricSeriesColor } from "./mrpMetricLabels";

const CHIP_LIMIT = 8;
const SEGMENT_CLASS =
  "rounded-sm px-2 py-0.5 text-2xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

function visibleChipKeys(
  keys: ReadonlyArray<string>,
  selected: ReadonlySet<string>,
  expanded: boolean,
): ReadonlyArray<string> {
  if (expanded || keys.length <= CHIP_LIMIT) return keys;
  return keys.filter((key, index) => index < CHIP_LIMIT || selected.has(key));
}

export function MrpToolbar({
  paused,
  onPausedChange,
  pendingCount,
  smoothing,
  onSmoothingChange,
  logScale,
  onLogScaleChange,
  metricKeys,
  selectedMetrics,
  onToggleMetric,
}: {
  readonly paused: boolean;
  readonly onPausedChange: (paused: boolean) => void;
  readonly pendingCount: number;
  readonly smoothing: number;
  readonly onSmoothingChange: (value: number) => void;
  readonly logScale: boolean;
  readonly onLogScaleChange: (log: boolean) => void;
  readonly metricKeys: ReadonlyArray<string>;
  readonly selectedMetrics: ReadonlyArray<string>;
  readonly onToggleMetric: (key: string) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [expanded, setExpanded] = useState(false);
  const selected = new Set(selectedMetrics);
  const chips = visibleChipKeys(metricKeys, selected, expanded);
  const hidden = metricKeys.length - chips.length;
  return (
    <div className="flex flex-col gap-2 rounded-xl border border-border bg-card p-2.5 shadow-xs inset-shadow-2xs inset-shadow-foreground/8">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <Button
          size="xs"
          variant="outline"
          aria-pressed={!paused}
          data-testid="mrp-live-toggle"
          onClick={() => onPausedChange(!paused)}
        >
          <span
            aria-hidden
            className={cn(
              "size-1.5 rounded-full",
              paused ? "bg-warning" : "animate-pulse bg-success motion-reduce:animate-none",
            )}
          />
          {paused ? <PlayIcon /> : <PauseIcon />}
          {paused
            ? pendingCount > 0
              ? gt`Paused (${{ count: pendingCount }} pending)`
              : gt`Paused`
            : gt`Live`}
        </Button>

        <label className="flex items-center gap-2 text-2xs text-muted-foreground">
          <span>{gt`Smoothing`}</span>
          <input
            type="range"
            min={0}
            max={0.95}
            step={0.05}
            value={smoothing}
            data-testid="mrp-smoothing"
            aria-label={gt`EMA smoothing`}
            onChange={(event) => onSmoothingChange(Number(event.currentTarget.value))}
            className="w-24 accent-info"
          />
          <span className="w-8 rounded-sm bg-muted/60 px-1 text-center font-mono text-3xs tabular-nums text-foreground dark:bg-code">
            {smoothing.toFixed(2)}
          </span>
        </label>

        <div
          role="group"
          aria-label={gt`Y-axis scale`}
          className="inline-flex rounded-md border border-border bg-muted/50 p-0.5 dark:bg-code"
        >
          <button
            type="button"
            aria-pressed={!logScale}
            onClick={() => onLogScaleChange(false)}
            className={cn(
              SEGMENT_CLASS,
              logScale
                ? "text-muted-foreground hover:text-foreground"
                : "bg-card text-foreground shadow-xs",
            )}
          >
            {gt`Linear`}
          </button>
          <button
            type="button"
            aria-pressed={logScale}
            data-testid="mrp-log-toggle"
            onClick={() => onLogScaleChange(true)}
            className={cn(
              SEGMENT_CLASS,
              logScale
                ? "bg-card text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {gt`Log`}
          </button>
        </div>
      </div>

      {metricKeys.length > 0 ? (
        <div role="group" aria-label={gt`Metrics`} className="flex flex-wrap gap-1">
          {chips.map((key) => {
            const on = selected.has(key);
            const label = metricLabel(key, messages);
            return (
              <button
                key={key}
                type="button"
                aria-pressed={on}
                data-testid={`mrp-metric-chip-${key}`}
                onClick={() => onToggleMetric(key)}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-2xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  on
                    ? "border-border bg-muted/60 text-foreground shadow-xs dark:bg-code"
                    : "border-transparent text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                )}
              >
                <span
                  aria-hidden
                  className={cn("size-1.5 rounded-full", on ? "" : "opacity-40")}
                  style={{ backgroundColor: metricSeriesColor(key, metricKeys.indexOf(key)) }}
                />
                {label}
              </button>
            );
          })}
          {expanded || hidden > 0 ? (
            <button
              type="button"
              aria-expanded={expanded}
              data-testid="mrp-metric-chips-more"
              onClick={() => setExpanded(!expanded)}
              className="rounded-full border border-dashed border-border px-2 py-0.5 font-mono text-2xs tabular-nums text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
            >
              {expanded ? gt`Show less` : gt`+${{ n: hidden }} more`}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
