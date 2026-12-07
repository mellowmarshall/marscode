/** Step timings table for an expanded Ship Queue job, with a duration waterfall scaled to the job's longest step. */
import { T, useGT } from "gt-react";
import { TimerOffIcon } from "lucide-react";

import type { ShipQueueJob } from "./devtoolsShipQueueTypes";
import { formatStepDuration, shipJobSteps } from "./shipQueueJobFacts";

const TH = "pb-1.5 font-medium";

export function ShipQueueStepWaterfall({ job }: { readonly job: ShipQueueJob }) {
  const gt = useGT();
  const steps = shipJobSteps(job);
  if (steps.length === 0) {
    return (
      <p className="flex items-center gap-1.5 self-start text-3xs text-muted-foreground">
        <TimerOffIcon aria-hidden className="size-3 shrink-0 text-muted-foreground/50" />
        <span>
          <T>No step timings recorded for this job.</T>
        </span>
      </p>
    );
  }
  const maxMs = Math.max(
    1,
    ...steps.map((step) =>
      typeof step.ms === "number" && Number.isFinite(step.ms) && step.ms > 0 ? step.ms : 0,
    ),
  );
  return (
    <div className="min-w-0 self-start overflow-x-auto">
      <table
        className="w-full table-auto border-collapse font-mono text-3xs"
        aria-label={gt("Step timings")}
      >
        <thead>
          <tr className="text-left uppercase tracking-wider text-muted-foreground/80">
            <th className={`${TH} pr-3`}>{gt("Step")}</th>
            <th className={`${TH} pr-3`}>{gt("Host")}</th>
            <th className={`${TH} w-full pr-3 text-right`}>{gt("Time")}</th>
            <th className={`${TH} text-right`}>{gt("Exit")}</th>
          </tr>
        </thead>
        <tbody>
          {steps.map((step) => {
            const hasExit = typeof step.exit === "number";
            const failed = hasExit && step.exit !== 0;
            const ms =
              typeof step.ms === "number" && Number.isFinite(step.ms) && step.ms > 0 ? step.ms : 0;
            const widthPct = ms > 0 ? Math.max(3, Math.round((ms / maxMs) * 100)) : 0;
            return (
              <tr
                key={step.name}
                className="border-t border-border/75 transition-colors hover:bg-muted/25"
              >
                <td className="py-1 pr-3 whitespace-nowrap text-foreground/90">
                  <span
                    aria-hidden
                    className={`mr-1.5 inline-block size-1.5 rounded-full align-middle ${
                      failed ? "bg-destructive" : hasExit ? "bg-success" : "bg-muted-foreground/40"
                    }`}
                  />
                  {step.name}
                </td>
                <td className="py-1 pr-3 whitespace-nowrap">
                  {step.host ? (
                    <span className="inline-block rounded-sm border border-border bg-muted/60 px-1 text-muted-foreground dark:bg-code">
                      {step.host}
                    </span>
                  ) : (
                    <span className="text-muted-foreground/60">-</span>
                  )}
                </td>
                <td className="py-1 pr-3">
                  <span className="flex items-center justify-end gap-2">
                    <span
                      aria-hidden
                      className="h-1.5 min-w-6 flex-1 overflow-hidden rounded-full bg-muted/80 dark:bg-code @max-[26rem]/sjd:hidden"
                    >
                      <span
                        className={`block h-full rounded-full transition-[width] duration-500 ${
                          failed
                            ? "bg-linear-to-r from-destructive/55 to-destructive"
                            : "bg-linear-to-r from-info/60 to-success/80"
                        }`}
                        style={{ width: `${widthPct}%` }}
                      />
                    </span>
                    <span className="shrink-0 text-right whitespace-nowrap tabular-nums text-foreground/85">
                      {formatStepDuration(step.ms) ?? "-"}
                    </span>
                  </span>
                </td>
                <td className="py-1 text-right">
                  <span
                    className={
                      failed
                        ? "inline-block min-w-4 rounded-sm bg-destructive/16 px-1 text-center font-semibold tabular-nums text-destructive-foreground dark:bg-destructive/24"
                        : hasExit
                          ? "inline-block min-w-4 rounded-sm bg-success/14 px-1 text-center tabular-nums text-success-foreground dark:bg-success/20"
                          : "tabular-nums text-muted-foreground/60"
                    }
                  >
                    {hasExit ? step.exit : "-"}
                  </span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
