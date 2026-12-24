/** Spacious on-demand terminal dialog for a Ship Queue job's log tail (lazy-loaded only when opened). */
import { useState } from "react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg, T, useGT } from "gt-react";
import { CheckIcon, CopyIcon, RefreshCwIcon, SearchIcon, TerminalIcon } from "lucide-react";

import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../components/ui/dialog";
import { Input } from "../components/ui/input";
import { Skeleton } from "../components/ui/skeleton";
import { useCopyToClipboard } from "../hooks/useCopyToClipboard";
import "./devtoolsSurface.css";
import type { ShipQueueJob } from "./devtoolsShipQueueTypes";
import { DevtoolsStateBanner } from "./DevtoolsStateBanner";
import { CernoSignalBars } from "./jobs/CernoSignalBars";
import type { JobCernoVerdict } from "./jobs/jobTypes";
import { useJobDetail } from "./jobs/jobsStore";
import { shipJobRepoName } from "./shipQueueJobFacts";
import { ShipQueueJobDetails } from "./ShipQueueJobDetails";
import {
  isShipQueueJobLive,
  resolveShipJobDisplayState,
  shipQueueStatusVariant,
} from "./shipQueueJobDisplay";

const LOG_ERROR_RE = /\b(?:ERROR|FAIL(?:ED|URE)?|FATAL)\b|\berror[:\s]|EXIT=[1-9]/;
const LOG_WARN_RE = /\b(?:WARN(?:ING)?|CHALLENGED)\b|\bwarning[:\s]/;
const LOG_SUCCESS_RE = /\b(?:PASS(?:ED)?|MERGED)\b|EXIT=0\b/;

const LOG_LINE_BASE =
  "relative border-l-2 border-transparent py-px pr-3.5 pl-13 whitespace-pre-wrap wrap-anywhere before:absolute before:top-px before:left-0 before:w-10 before:text-right before:text-muted-foreground/45 before:tabular-nums before:font-normal before:select-none before:content-[attr(data-n)]";

function logLineClass(line: string): string {
  if (LOG_ERROR_RE.test(line)) {
    return `${LOG_LINE_BASE} bg-destructive/8 font-medium text-destructive-foreground border-l-destructive dark:bg-destructive/14`;
  }
  if (LOG_WARN_RE.test(line)) {
    return `${LOG_LINE_BASE} bg-warning/8 font-medium text-warning-foreground border-l-warning dark:bg-warning/12`;
  }
  if (LOG_SUCCESS_RE.test(line)) {
    return `${LOG_LINE_BASE} bg-success/6 font-medium text-success-foreground border-l-success/70 dark:bg-success/10`;
  }
  if (line.startsWith(" ")) return `${LOG_LINE_BASE} text-muted-foreground`;
  return `${LOG_LINE_BASE} font-medium text-foreground`;
}

export interface ShipQueueLogModalProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly job: ShipQueueJob | null;
  readonly cerno?: JobCernoVerdict | undefined;
  readonly anomaly?: string | undefined;
  readonly environmentId: EnvironmentId | null;
  readonly revision: number;
  readonly showDetails?: boolean | undefined;
}

export default function ShipQueueLogModal({
  open,
  onOpenChange,
  job,
  cerno,
  anomaly,
  environmentId,
  revision,
  showDetails = false,
}: ShipQueueLogModalProps) {
  const gt = useGT();
  const jobId = open && job?.id ? `ship:${job.id}` : null;
  const { detail, loading, error, retry } = useJobDetail(
    open ? environmentId : null,
    jobId,
    revision,
  );
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "ship-queue-log",
      unavailableMessage: msg("Clipboard API is unavailable while copying job logs."),
      failureMessage: msg("Failed to copy job logs to the clipboard."),
    },
  });

  const [filter, setFilter] = useState("");
  const lines = detail?.logTail ?? [];
  const needle = filter.trim().toLowerCase();
  const numbered = lines.map((line, idx) => ({ line, n: idx + 1 }));
  const visible = needle
    ? numbered.filter((entry) => entry.line.toLowerCase().includes(needle))
    : numbered;
  const activeCerno = detail?.cerno ?? cerno;
  const status = job ? resolveShipJobDisplayState(job) : "";
  const live = job ? isShipQueueJobLive(job) : false;
  const repoName = job ? shipJobRepoName(job) : null;
  const displayId = job?.id ? `#${job.id}` : "";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup
        data-devtools-surface=""
        data-testid="ship-queue-log-modal"
        className="flex h-[min(84dvh,54rem)] w-[min(94vw,74rem)] max-w-6xl flex-col overflow-hidden"
      >
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-border/75 bg-muted/50 px-5 py-3.5 pr-12 inset-shadow-2xs inset-shadow-foreground/8 dark:bg-code/80">
          <div className="flex min-w-0 flex-1 items-start gap-3">
            <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md border border-border bg-card text-muted-foreground shadow-xs inset-shadow-2xs inset-shadow-foreground/8">
              <TerminalIcon className="size-3.5" />
            </span>
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <DialogTitle className="min-w-0">
                  <span className="block truncate text-sm font-semibold">
                    {displayId ? (
                      <span className="mr-1.5 font-mono text-muted-foreground tabular-nums">
                        {displayId}
                      </span>
                    ) : null}
                    <span>{job?.title || job?.branch || gt`Job logs`}</span>
                  </span>
                </DialogTitle>
                {status ? (
                  <Badge size="sm" variant={shipQueueStatusVariant(status)}>
                    {status}
                  </Badge>
                ) : null}
                {live && activeCerno?.pips ? <CernoSignalBars cerno={activeCerno} /> : null}
                {live && anomaly ? (
                  <Badge size="sm" variant="warning">
                    {anomaly}
                  </Badge>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center gap-2 font-mono text-2xs text-muted-foreground">
                {repoName ? <span>{repoName}</span> : null}
                {repoName && job?.branch ? <span aria-hidden>·</span> : null}
                {job?.branch ? <span className="truncate">{job.branch}</span> : null}
                {live ? (
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-info/25 bg-info/8 px-1.5 py-px font-sans text-3xs font-medium text-info-foreground dark:bg-info/14">
                    <span className="relative flex size-1.5" aria-hidden>
                      <span className="absolute inset-0 animate-ping rounded-full bg-info/60" />
                      <span className="relative size-1.5 rounded-full bg-info" />
                    </span>
                    <span>
                      <T>Live tail</T>
                    </span>
                  </span>
                ) : null}
              </div>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {lines.length > 0 ? (
              <Button
                size="xs"
                variant="outline"
                onClick={() => copyToClipboard(visible.map((entry) => entry.line).join("\n"))}
              >
                {isCopied ? (
                  <CheckIcon className="size-3 text-success" />
                ) : (
                  <CopyIcon className="size-3" />
                )}
                {isCopied ? <T>Copied</T> : <T>Copy</T>}
              </Button>
            ) : null}
            <Button
              size="xs"
              variant="outline"
              disabled={loading || !jobId}
              aria-label={gt`Refresh job logs`}
              onClick={retry}
            >
              <RefreshCwIcon className={`size-3${loading ? " animate-spin" : ""}`} />
              <T>Refresh</T>
            </Button>
          </div>
        </div>

        {showDetails && job ? (
          <div className="max-h-[40%] shrink-0 overflow-auto border-b border-border/75 [&>[data-testid='ship-job-details']]:border-t-0">
            <ShipQueueJobDetails job={job} />
          </div>
        ) : null}

        <div className="flex min-h-0 flex-1 flex-col p-3">
          {error && lines.length === 0 ? (
            <DevtoolsStateBanner compact status="error" title={error} onRetry={retry} />
          ) : loading && lines.length === 0 ? (
            <div className="space-y-2 rounded-lg border border-border/60 bg-background/70 p-4">
              <Skeleton className="h-3.5 w-3/4" />
              <Skeleton className="h-3.5 w-full" />
              <Skeleton className="h-3.5 w-5/6" />
              <Skeleton className="h-3.5 w-2/3" />
              <Skeleton className="h-3.5 w-11/12" />
            </div>
          ) : lines.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border/60 bg-muted/15 p-6 text-xs text-muted-foreground">
              <TerminalIcon aria-hidden className="size-5 text-muted-foreground/45" />
              <span>
                <T>No log output recorded for this job.</T>
              </span>
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-border bg-background dark:bg-code">
              <div className="flex shrink-0 items-center gap-2 border-b border-border/75 bg-muted/50 px-2.5 dark:bg-card/80">
                <SearchIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground/70" />
                <Input
                  unstyled
                  size="compact"
                  font="mono"
                  type="search"
                  className="min-w-0 flex-1"
                  aria-label={gt`Filter logs`}
                  placeholder={gt`Filter logs…`}
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                />
                <span className="shrink-0 font-mono text-3xs text-muted-foreground tabular-nums">
                  {needle
                    ? gt`${{ shown: visible.length }} / ${{ count: lines.length }} lines`
                    : gt`${{ count: lines.length }} lines`}
                </span>
              </div>
              <div
                role="log"
                tabIndex={0}
                aria-label={gt`Job log`}
                data-testid="ship-job-log"
                className={`flex min-h-0 flex-1 overflow-auto py-2 font-mono text-xs leading-relaxed outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 ${
                  needle ? "flex-col" : "flex-col-reverse"
                }`}
              >
                <div className="min-h-full shrink-0">
                  {visible.map((entry) => (
                    <div key={entry.n} data-n={entry.n} className={logLineClass(entry.line)}>
                      {entry.line}
                    </div>
                  ))}
                  {visible.length === 0 ? (
                    <p className="px-3.5 py-6 text-center font-sans text-xs text-muted-foreground">
                      <T>No log lines match the filter.</T>
                    </p>
                  ) : null}
                </div>
              </div>
            </div>
          )}
        </div>
      </DialogPopup>
    </Dialog>
  );
}
