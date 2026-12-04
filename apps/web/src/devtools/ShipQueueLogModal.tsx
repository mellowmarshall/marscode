/** Spacious on-demand modal for viewing a Ship Queue job's log tail (lazy-loaded only when opened). */
import type { EnvironmentId } from "@t3tools/contracts";
import { msg, T, useGT } from "gt-react";
import { CheckIcon, CopyIcon, FileTextIcon, RefreshCwIcon } from "lucide-react";

import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../components/ui/dialog";
import { Skeleton } from "../components/ui/skeleton";
import { useCopyToClipboard } from "../hooks/useCopyToClipboard";
import type { ShipQueueJob } from "./devtoolsShipQueueTypes";
import { DevtoolsStateBanner } from "./DevtoolsStateBanner";
import { CernoSignalBars } from "./jobs/CernoSignalBars";
import type { JobCernoVerdict } from "./jobs/jobTypes";
import { useJobDetail } from "./jobs/jobsStore";
import { shipJobRepoName } from "./shipQueueJobFacts";
import {
  isShipQueueJobLive,
  resolveShipJobDisplayState,
  shipQueueStatusVariant,
} from "./shipQueueJobDisplay";

export interface ShipQueueLogModalProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly job: ShipQueueJob | null;
  readonly cerno?: JobCernoVerdict | undefined;
  readonly anomaly?: string | undefined;
  readonly environmentId: EnvironmentId | null;
  readonly revision: number;
}

export default function ShipQueueLogModal({
  open,
  onOpenChange,
  job,
  cerno,
  anomaly,
  environmentId,
  revision,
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

  const lines = detail?.logTail ?? [];
  const activeCerno = detail?.cerno ?? cerno;
  const status = job ? resolveShipJobDisplayState(job) : "";
  const live = job ? isShipQueueJobLive(job) : false;
  const repoName = job ? shipJobRepoName(job) : null;
  const displayId = job?.id ? `#${job.id}` : "";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup
        data-testid="ship-queue-log-modal"
        className="flex h-[min(84dvh,54rem)] w-[min(94vw,74rem)] max-w-6xl flex-col overflow-hidden"
      >
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-border/70 bg-muted/20 px-5 py-3.5 pr-12">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <FileTextIcon className="size-4 shrink-0 text-muted-foreground" />
              <DialogTitle className="min-w-0">
                <span className="block truncate text-sm font-semibold">
                  {displayId ? (
                    <span className="mr-1.5 font-mono text-muted-foreground">{displayId}</span>
                  ) : null}
                  <span>{job?.title || job?.branch || gt("Job logs")}</span>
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
              {lines.length > 0 ? (
                <Badge size="sm" variant="outline">
                  <span className="font-mono tabular-nums">
                    {gt("{count} lines", { count: lines.length })}
                  </span>
                </Badge>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-2 font-mono text-2xs text-muted-foreground">
              {repoName ? <span>{repoName}</span> : null}
              {repoName && job?.branch ? <span aria-hidden>·</span> : null}
              {job?.branch ? <span className="truncate">{job.branch}</span> : null}
              {live ? (
                <>
                  <span aria-hidden>·</span>
                  <span className="text-info-foreground">
                    <T>Live tail</T>
                  </span>
                </>
              ) : null}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {lines.length > 0 ? (
              <Button size="xs" variant="outline" onClick={() => copyToClipboard(lines.join("\n"))}>
                {isCopied ? (
                  <CheckIcon className="mr-1 size-3 text-success" />
                ) : (
                  <CopyIcon className="mr-1 size-3" />
                )}
                {isCopied ? <T>Copied</T> : <T>Copy</T>}
              </Button>
            ) : null}
            <Button
              size="xs"
              variant="outline"
              disabled={loading || !jobId}
              aria-label={gt("Refresh job logs")}
              onClick={retry}
            >
              <RefreshCwIcon className={`mr-1 size-3${loading ? " animate-spin" : ""}`} />
              <T>Refresh</T>
            </Button>
          </div>
        </div>

        <div className="flex min-h-0 flex-1 flex-col p-4">
          {error && lines.length === 0 ? (
            <DevtoolsStateBanner compact status="error" title={error} onRetry={retry} />
          ) : loading && lines.length === 0 ? (
            <div className="space-y-2 rounded-md border border-border/60 bg-background/70 p-4">
              <Skeleton className="h-3.5 w-3/4" />
              <Skeleton className="h-3.5 w-full" />
              <Skeleton className="h-3.5 w-5/6" />
              <Skeleton className="h-3.5 w-2/3" />
              <Skeleton className="h-3.5 w-11/12" />
            </div>
          ) : lines.length === 0 ? (
            <div className="flex flex-1 items-center justify-center rounded-md border border-border/60 bg-muted/15 p-6 text-xs text-muted-foreground">
              <T>No log output recorded for this job.</T>
            </div>
          ) : (
            // column-reverse pins the viewport to the newest lines without a scroll effect.
            <div
              role="log"
              tabIndex={0}
              aria-label={gt("Job log")}
              data-testid="ship-job-log"
              className="flex min-h-0 flex-1 flex-col-reverse overflow-auto rounded-md border border-border/70 bg-background px-3.5 py-2.5 font-mono text-xs leading-relaxed"
            >
              <div className="min-h-full shrink-0">
                {lines.map((line, idx) => (
                  <div
                    // oxlint-disable-next-line react/no-array-index-key -- log lines repeat; position is their identity
                    key={idx}
                    className={
                      line.startsWith(" ")
                        ? "whitespace-pre-wrap text-muted-foreground wrap-anywhere"
                        : "whitespace-pre-wrap font-medium text-foreground wrap-anywhere"
                    }
                  >
                    {line}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </DialogPopup>
    </Dialog>
  );
}
