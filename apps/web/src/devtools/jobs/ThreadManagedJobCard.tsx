/**
 * Ultra-compact right-rail row for a background job bound to the active thread.
 * Designed for the narrow (~180-220px) Thread Details rail: 1-3 glanceable lines with
 * semantic status dot, thin gradient progress bar, and click-to-open slide-over Job Inspector.
 */
import { T, useGT } from "gt-react";
import { XCircleIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../../components/ui/button";
import { TruncatedText } from "../TruncatedText";
import { CernoSignalBars, formatCernoAriaStatus } from "./CernoSignalBars";
import { JobSparkline } from "./JobCharts";
import {
  formatJobElapsed,
  isJobLive,
  jobKindLabel,
  jobTerminalStateLabel,
  type JobSummary,
} from "./jobTypes";

function statusDotClass(state: JobSummary["state"]): string {
  if (state === "running") return "bg-info animate-pulse";
  if (state === "queued" || state === "waiting") return "bg-warning animate-pulse";
  if (state === "done") return "bg-success";
  if (state === "failed" || state === "cancelled" || state === "cancelling") {
    return "bg-destructive";
  }
  return "bg-muted-foreground";
}

export function ThreadManagedJobCard({
  job,
  nowMs,
  cancelling,
  onCancel,
  onDismiss,
  onInspect,
}: {
  readonly job: JobSummary;
  readonly nowMs: number;
  readonly cancelling: boolean;
  readonly onCancel: () => void;
  readonly onDismiss?: () => void;
  readonly onInspect: () => void;
}) {
  const gt = useGT();
  const [confirmStopJobId, setConfirmStopJobId] = useState<string | null>(null);
  const live = isJobLive(job);
  const confirmingStop = live && confirmStopJobId === job.id && job.state !== "cancelling";
  const pct = job.progress
    ? Math.max(0, Math.min(100, Math.round(job.progress.fraction * 100)))
    : null;
  const elapsed = formatJobElapsed(job.timing, nowMs);
  const label = job.title.trim() || jobKindLabel(job.kind);
  const terminalTone =
    job.state === "failed" || job.state === "cancelled" || job.state === "cancelling"
      ? "text-destructive-foreground"
      : job.state === "done"
        ? "text-success-foreground"
        : "text-muted-foreground";

  const isCernoProcessJob = job.id.startsWith("cerno:");
  const stopsWholeThread = job.source === "background" && !isCernoProcessJob;
  const isStallAnomaly = Boolean(job.anomaly && job.anomaly.startsWith("No output for "));
  const cernoAriaStatus = live ? formatCernoAriaStatus(job.cerno) : null;
  const inspectAriaLabel = cernoAriaStatus
    ? gt("Inspect job: {title} ({status})", { title: label, status: cernoAriaStatus })
    : gt("Inspect job: {title}", { title: label });

  return (
    <div className="group space-y-1.5 rounded-lg border border-border bg-card px-2 py-1.5 text-2xs shadow-xs inset-shadow-2xs inset-shadow-foreground/8 transition-colors duration-150 hover:border-border hover:bg-muted/30">
      <div className="flex items-center justify-between gap-1">
        <button
          type="button"
          aria-label={inspectAriaLabel}
          className="flex min-w-0 flex-1 items-center justify-between gap-1.5 rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          onClick={onInspect}
        >
          <span className="flex min-w-0 flex-1 items-center gap-1.5">
            <span
              aria-hidden
              className={`size-1.5 shrink-0 rounded-full ${statusDotClass(job.state)}`}
            />
            <TruncatedText
              as="span"
              text={label}
              className="min-w-0 flex-1 truncate font-medium text-foreground"
            />
          </span>
          <span className="flex shrink-0 items-center gap-1">
            {live && job.cerno?.pips ? <CernoSignalBars cerno={job.cerno} /> : null}
            {live && pct !== null ? (
              <span
                data-testid="job-progress-pct"
                className="font-mono text-3xs font-medium text-foreground/85 tabular-nums"
              >
                {`${pct}%`}
              </span>
            ) : !live ? (
              <span className={`font-mono text-3xs font-medium tabular-nums ${terminalTone}`}>
                {jobTerminalStateLabel(job.state)}
              </span>
            ) : null}
            {elapsed ? (
              <span
                data-testid="job-elapsed"
                className="whitespace-nowrap font-mono text-3xs text-muted-foreground tabular-nums"
              >
                {elapsed}
              </span>
            ) : null}
          </span>
        </button>
        {live && (job.cancellable || job.state === "cancelling") ? (
          <Button
            size="icon-micro"
            variant="ghost-destructive"
            disabled={cancelling || job.state === "cancelling"}
            aria-label={
              stopsWholeThread
                ? gt("Stop thread (stops active turn and background commands)")
                : isCernoProcessJob
                  ? gt("Stop process")
                  : gt("Cancel job")
            }
            onClick={() => {
              if (job.source === "background") {
                setConfirmStopJobId(confirmingStop ? null : job.id);
              } else {
                onCancel();
              }
            }}
          >
            <XCircleIcon className="size-3" />
          </Button>
        ) : onDismiss ? (
          <Button
            size="icon-micro"
            variant="ghost-muted"
            aria-label={gt("Dismiss")}
            onClick={onDismiss}
          >
            <XIcon className="size-3" />
          </Button>
        ) : null}
      </div>

      {confirmingStop ? (
        <div className="flex flex-wrap items-center justify-between gap-1 rounded-md border border-destructive/40 bg-destructive/12 px-1.5 py-1 text-3xs dark:bg-destructive/20">
          <span className="text-foreground">
            {isCernoProcessJob ? <T>Stop process?</T> : <T>Stop thread?</T>}
          </span>
          <div className="flex items-center gap-1">
            <Button size="xs" variant="ghost" onClick={() => setConfirmStopJobId(null)}>
              <T>Cancel</T>
            </Button>
            <Button
              size="xs"
              variant="destructive"
              disabled={cancelling}
              onClick={() => {
                setConfirmStopJobId(null);
                onCancel();
              }}
            >
              <T>Stop</T>
            </Button>
          </div>
        </div>
      ) : null}

      {pct !== null ? (
        <div
          className="h-1.5 w-full overflow-hidden rounded-full bg-muted/80 dark:bg-code"
          onClick={onInspect}
        >
          <div
            className={`h-full rounded-full bg-info bg-linear-to-r from-background/40 to-transparent transition-[width] duration-500 ease-out ${
              live ? "shadow-sm shadow-info/60" : "opacity-70"
            }`}
            style={{ width: `${pct}%` }}
          />
        </div>
      ) : null}

      {job.anomaly ? (
        <div
          className={`truncate font-mono text-3xs ${
            isStallAnomaly ? "text-warning-foreground" : "text-destructive-foreground"
          }`}
          onClick={onInspect}
        >
          {job.anomaly}
        </div>
      ) : job.sparkline ? (
        <div onClick={onInspect}>
          <JobSparkline sparkline={job.sparkline} />
        </div>
      ) : null}
    </div>
  );
}
