/** Stream, smoothing, scale, and metric-selection controls for the MRP training view. */
import { useGT } from "gt-react";
import { PauseIcon, PlayIcon } from "lucide-react";

import { Button } from "../../components/ui/button";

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
  const selected = new Set(selectedMetrics);
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border/80 bg-card/60 p-2.5">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <Button
          size="compact"
          variant="outline"
          aria-pressed={!paused}
          data-testid="mrp-live-toggle"
          onClick={() => onPausedChange(!paused)}
        >
          {paused ? <PlayIcon /> : <PauseIcon />}
          {paused
            ? pendingCount > 0
              ? gt`Paused (${{ count: pendingCount }} pending)`
              : gt`Paused`
            : gt`Live`}
        </Button>

        <label className="flex items-center gap-2 text-xs text-muted-foreground">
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
            className="w-28 accent-info"
          />
          <span className="w-8 font-mono tabular-nums text-foreground">{smoothing.toFixed(2)}</span>
        </label>

        <div role="group" aria-label={gt`Y-axis scale`} className="flex items-center gap-1">
          <Button
            size="compact"
            variant={logScale ? "ghost" : "outline"}
            aria-pressed={!logScale}
            onClick={() => onLogScaleChange(false)}
          >
            {gt`Linear`}
          </Button>
          <Button
            size="compact"
            variant={logScale ? "outline" : "ghost"}
            aria-pressed={logScale}
            data-testid="mrp-log-toggle"
            onClick={() => onLogScaleChange(true)}
          >
            {gt`Log`}
          </Button>
        </div>
      </div>

      {metricKeys.length > 0 ? (
        <div role="group" aria-label={gt`Metrics`} className="flex flex-wrap gap-1.5">
          {metricKeys.map((key) => {
            const on = selected.has(key);
            return (
              <button
                key={key}
                type="button"
                aria-pressed={on}
                data-testid={`mrp-metric-chip-${key}`}
                onClick={() => onToggleMetric(key)}
                className={`rounded-full border px-2 py-0.5 font-mono text-2xs transition-colors ${
                  on
                    ? "border-info/50 bg-info/12 text-foreground"
                    : "border-border text-muted-foreground hover:bg-muted/50 hover:text-foreground"
                }`}
              >
                {key}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
