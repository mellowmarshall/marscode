/**
 * Ultra-compact 2-line Ship Queue status card for the narrow Thread Details right rail.
 */
import { useGT } from "gt-react";
import { ExternalLinkIcon, ServerIcon, TriangleAlertIcon, XCircleIcon, XIcon } from "lucide-react";

import { Button } from "../components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import type { ShipQueueJob } from "./devtoolsShipQueueTypes";
import { CernoSignalBars } from "./jobs/CernoSignalBars";
import type { JobCernoVerdict } from "./jobs/jobTypes";
import {
  buildSafePrUrl,
  formatShipJobElapsed,
  isShipQueueJobLive,
  resolveShipJobDisplayState,
} from "./shipQueueJobDisplay";
import { shipJobCiHost } from "./shipQueueJobFacts";
import { deriveShipJobSteps, type StepState } from "./ShipQueueSteps";

const STAGE_SEGMENT_CLASS: Record<StepState, string> = {
  done: "bg-success/85",
  active: "bg-info shadow-sm shadow-info/60",
  waiting: "bg-warning",
  warning: "bg-warning",
  failed: "bg-destructive",
  stopped: "bg-muted-foreground/40",
  pending: "bg-muted",
};

export function ShipQueueMiniCard({
  job,
  cerno,
  anomaly,
  nowMs,
  cancelling,
  actionError,
  onCancel,
  onDismiss,
  onInspect,
}: {
  readonly job: ShipQueueJob;
  readonly cerno?: JobCernoVerdict | undefined;
  readonly anomaly?: string | undefined;
  readonly nowMs: number;
  readonly cancelling: boolean;
  readonly actionError: string | null;
  readonly onCancel: () => void;
  readonly onDismiss: () => void;
  readonly onInspect?: (() => void) | undefined;
}) {
  const gt = useGT();
  const activeElapsed = formatShipJobElapsed(job, nowMs);
  const prUrl = buildSafePrUrl(job);
  const steps = deriveShipJobSteps(job, {
    queued: gt`Queued`,
    watcher: gt`Watcher`,
    ci: gt`CI`,
    push: gt`Push`,
    pr: gt`PR`,
    merge: gt`Merge`,
    land: gt`Deploy`,
  });
  const current =
    steps.find((s) => s.state === "failed") ??
    steps.find((s) => s.state === "warning") ??
    steps.find((s) => s.state === "stopped") ??
    steps.find((s) => s.state === "active") ??
    steps.find((s) => s.state === "waiting") ??
    steps.findLast((s) => s.state === "done") ??
    steps[0];
  const dotCls =
    current?.state === "failed"
      ? "bg-destructive"
      : current?.state === "waiting" || current?.state === "warning"
        ? "bg-warning"
        : current?.state === "active"
          ? "bg-info animate-pulse"
          : current?.state === "done"
            ? "bg-success"
            : "bg-muted-foreground/45";
  const txtCls =
    current?.state === "failed"
      ? "text-destructive-foreground"
      : current?.state === "waiting" || current?.state === "warning"
        ? "text-warning-foreground"
        : current?.state === "active"
          ? "text-info-foreground"
          : current?.state === "done"
            ? "text-success-foreground"
            : "text-muted-foreground";
  const live = isShipQueueJobLive(job);
  const isOnHold = live && (job.waiting_for ?? "").trim().toLowerCase() === "challenge";
  const statusLabel = isOnHold ? gt`On hold` : (current?.label ?? resolveShipJobDisplayState(job));
  const ciHost = shipJobCiHost(job);

  const tooltipDetail =
    ciHost && current?.id === "ci"
      ? `${current.detail ?? current.label} · ${ciHost}`
      : (current?.detail ?? statusLabel);
  const inspectTitle =
    job.title?.trim() || job.branch?.trim() || (job.id ? `#${job.id}` : statusLabel);
  const inspectAriaLabel = gt`Inspect job: ${{ title: inspectTitle }}`;

  return (
    <div
      data-testid="ship-queue-mini-card"
      onClick={
        onInspect
          ? (event) => {
              if (event.target instanceof Element && event.target.closest("a, button")) return;
              onInspect();
            }
          : undefined
      }
      className={`space-y-1.5 rounded-lg border border-border bg-card px-2 py-1.5 shadow-xs inset-shadow-2xs inset-shadow-foreground/8 transition-colors hover:border-border${
        onInspect ? " cursor-pointer hover:bg-muted/30" : ""
      }`}
    >
      <div className="flex items-center justify-between gap-1.5 text-2xs">
        <Tooltip>
          <TooltipTrigger
            render={
              onInspect ? (
                <button
                  type="button"
                  aria-label={inspectAriaLabel}
                  onClick={onInspect}
                  className={`inline-flex min-w-0 flex-1 items-center gap-1.5 rounded-sm text-left font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${txtCls}`}
                >
                  <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${dotCls}`} />
                  <span className="truncate">{statusLabel}</span>
                </button>
              ) : (
                <span className={`inline-flex min-w-0 items-center gap-1.5 font-medium ${txtCls}`}>
                  <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${dotCls}`} />
                  <span className="truncate">{statusLabel}</span>
                </span>
              )
            }
          />
          <TooltipPopup side="top" className="max-w-xs break-words">
            {tooltipDetail}
          </TooltipPopup>
        </Tooltip>
        <div className="flex shrink-0 items-center gap-1">
          {live && cerno?.pips ? <CernoSignalBars cerno={cerno} /> : null}
          {activeElapsed ? (
            <span className="font-mono text-3xs text-muted-foreground tabular-nums">
              {activeElapsed}
            </span>
          ) : null}
          {prUrl ? (
            <a
              href={prUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-0.5 rounded-full border border-info/35 bg-info/12 px-1.5 font-mono text-3xs text-info-foreground tabular-nums transition-colors hover:border-info/55 hover:bg-info/20 dark:bg-info/20"
              aria-label={gt`Open Pull Request`}
            >
              <span>{job.pr ? `#${job.pr}` : ""}</span>
              <ExternalLinkIcon className="size-2.5" />
            </a>
          ) : null}
          {job.id && /^[0-9]{1,16}$/.test(job.id) && live ? (
            <Button
              size="icon-micro"
              variant="ghost-destructive"
              disabled={cancelling}
              aria-label={gt`Cancel job`}
              onClick={onCancel}
            >
              <XCircleIcon className="size-3" />
            </Button>
          ) : !live ? (
            <Button
              size="icon-micro"
              variant="ghost-muted"
              aria-label={gt`Dismiss`}
              onClick={onDismiss}
            >
              <XIcon className="size-3" />
            </Button>
          ) : null}
        </div>
      </div>

      {ciHost ? (
        <div className="flex items-center gap-1 text-3xs text-muted-foreground">
          <ServerIcon className="size-2.5 shrink-0 opacity-70" />
          <span data-testid="ship-queue-host" className="truncate font-mono">
            {ciHost}
          </span>
        </div>
      ) : null}

      {live && anomaly ? (
        <div
          data-testid="ship-queue-mini-anomaly"
          className="flex items-center gap-1 rounded-sm bg-warning-surface px-1 py-px text-3xs text-warning-foreground"
        >
          <TriangleAlertIcon className="size-2.5 shrink-0 text-warning" />
          <span className="truncate font-mono">{anomaly}</span>
        </div>
      ) : null}

      {actionError ? (
        <div className="text-3xs text-destructive-foreground">{actionError}</div>
      ) : null}

      <div className="-my-1 flex gap-0.5">
        {steps.map((step) => (
          <Tooltip key={step.id}>
            <TooltipTrigger
              render={
                <span aria-hidden className="flex flex-1 py-1">
                  <span
                    className={`h-1 flex-1 rounded-full transition-colors duration-300 ${STAGE_SEGMENT_CLASS[step.state]}`}
                  />
                </span>
              }
            />
            <TooltipPopup side="bottom" className="max-w-xs break-words">
              {step.detail ? `${step.label} · ${step.detail}` : step.label}
            </TooltipPopup>
          </Tooltip>
        ))}
      </div>
    </div>
  );
}
