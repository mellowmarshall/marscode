/** Connected single-line pipeline track for a Ship Queue row (queued → watcher → CI → push → PR → merge → deploy). */
import { useGT } from "gt-react";
import { CheckIcon, CircleSlashIcon, TriangleAlertIcon, XIcon } from "lucide-react";

import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import type { ShipQueueJob } from "./devtoolsShipQueueTypes";
import { deriveShipJobSteps, type StepState } from "./ShipQueueSteps";

const CONNECTOR_CLASS: Record<StepState, string> = {
  done: "bg-success/65",
  active: "bg-linear-to-r from-success/65 to-info",
  waiting: "bg-warning/75",
  warning: "bg-warning/75",
  failed: "bg-destructive/75",
  stopped: "bg-muted-foreground/45",
  pending: "bg-border",
};

const STAGE_CLASS: Record<StepState, string> = {
  done: "px-0.5 text-muted-foreground",
  active:
    "bg-info/14 px-1.5 font-semibold text-info-foreground ring-1 ring-inset ring-info/35 dark:bg-info/22",
  waiting:
    "bg-warning/14 px-1.5 font-medium text-warning-foreground ring-1 ring-inset ring-warning/35 dark:bg-warning/22",
  warning: "px-0.5 font-medium text-warning-foreground",
  failed:
    "bg-destructive/14 px-1.5 font-semibold text-destructive-foreground ring-1 ring-inset ring-destructive/35 dark:bg-destructive/22",
  stopped: "px-0.5 font-medium text-muted-foreground",
  pending: "px-0.5 text-muted-foreground/65",
};

const CURRENT_STATES: ReadonlySet<StepState> = new Set(["active", "waiting", "failed", "stopped"]);

function StageNode({ state }: { readonly state: StepState }) {
  if (state === "done") {
    return (
      <span className="flex size-3 shrink-0 items-center justify-center rounded-full bg-success/20 text-success-foreground dark:bg-success/26">
        <CheckIcon className="size-2" strokeWidth={3.5} />
      </span>
    );
  }
  if (state === "active") {
    return (
      <span className="flex size-3 shrink-0 items-center justify-center rounded-full border border-info/80 bg-info/20">
        <span className="size-1.5 animate-pulse rounded-full bg-info" />
      </span>
    );
  }
  if (state === "waiting") {
    return (
      <span className="flex size-3 shrink-0 items-center justify-center rounded-full border border-warning/80 bg-warning/20">
        <span className="size-1 rounded-full bg-warning" />
      </span>
    );
  }
  if (state === "failed") {
    return (
      <span className="flex size-3 shrink-0 items-center justify-center rounded-full bg-destructive/20 text-destructive-foreground dark:bg-destructive/28">
        <XIcon className="size-2" strokeWidth={3.5} />
      </span>
    );
  }
  if (state === "warning") {
    return <TriangleAlertIcon className="size-3 shrink-0 text-warning" />;
  }
  if (state === "stopped") {
    return <CircleSlashIcon className="size-3 shrink-0" />;
  }
  return (
    <span className="flex size-3 shrink-0 items-center justify-center">
      <span className="size-1.5 rounded-full border border-muted-foreground/40" />
    </span>
  );
}

export function ShipQueueStepper({
  job,
  className,
}: {
  readonly job: ShipQueueJob;
  readonly className?: string | undefined;
}) {
  const gt = useGT();
  const steps = deriveShipJobSteps(job, {
    queued: gt("queued"),
    watcher: gt("watcher"),
    ci: gt("CI"),
    push: gt("push"),
    pr: gt("PR"),
    merge: gt("merge"),
    land: gt("deploy"),
  });
  return (
    <ol
      aria-label={gt("Pipeline")}
      data-testid="ship-queue-stepper"
      className={`flex w-full max-w-[31rem] flex-nowrap items-center gap-1 font-mono text-3xs leading-4 whitespace-nowrap ${className ?? ""}`}
    >
      {steps.map((step, index) => {
        const current = CURRENT_STATES.has(step.state);
        const stage = (
          <span
            className={`inline-flex shrink-0 items-center gap-1 rounded-full py-px transition-colors duration-300 ${STAGE_CLASS[step.state]}`}
          >
            <StageNode state={step.state} />
            <span className={current ? undefined : "@max-[34rem]/sq:hidden"}>{step.label}</span>
          </span>
        );
        return (
          <li
            key={step.id}
            data-step={step.id}
            data-state={step.state}
            className={index > 0 ? "flex grow items-center gap-1" : "flex shrink-0 items-center"}
          >
            {index > 0 ? (
              <span
                aria-hidden
                className={`h-px min-w-2 flex-1 rounded-full transition-colors duration-300 ${CONNECTOR_CLASS[step.state]}`}
              />
            ) : null}
            {step.detail ? (
              <Tooltip>
                <TooltipTrigger render={stage} />
                <TooltipPopup side="top" className="max-w-xs break-words">
                  {step.detail}
                </TooltipPopup>
              </Tooltip>
            ) : (
              stage
            )}
          </li>
        );
      })}
    </ol>
  );
}
