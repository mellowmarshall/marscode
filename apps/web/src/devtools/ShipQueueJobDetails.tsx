/**
 * Expanded Ship Queue row: lightweight in-memory job facts (step timings, failure/waiting reasons,
 * playbook challenge, post-merge sync, commits) plus an on-demand trigger for the logs modal.
 */
import { T, useGT } from "gt-react";
import { FileTextIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "../components/ui/button";
import { useClientSettings } from "../hooks/useSettings";
import { formatShortTimestamp } from "../timestampFormat";
import type { ShipQueueJob } from "./devtoolsShipQueueTypes";
import { isShipQueueJobLive } from "./shipQueueJobDisplay";
import {
  formatStepDuration,
  shipJobChallenge,
  shipJobSteps,
  shipJobSync,
  shortSha,
} from "./shipQueueJobFacts";
import { TruncatedText } from "./TruncatedText";

function Fact({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <>
      <dt className="whitespace-nowrap text-muted-foreground">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </>
  );
}

function StepTimings({ job }: { readonly job: ShipQueueJob }) {
  const gt = useGT();
  const steps = shipJobSteps(job);
  if (steps.length === 0) {
    return (
      <p className="self-start text-3xs text-muted-foreground">
        <T>No step timings recorded for this job.</T>
      </p>
    );
  }
  return (
    <table
      className="w-full self-start border-collapse font-mono text-3xs"
      aria-label={gt("Step timings")}
    >
      <thead>
        <tr className="text-left uppercase tracking-wide text-muted-foreground">
          <th className="pb-1 pr-3 font-medium">{gt("Step")}</th>
          <th className="pb-1 pr-3 font-medium">{gt("Host")}</th>
          <th className="pb-1 pr-3 text-right font-medium">{gt("Time")}</th>
          <th className="pb-1 text-right font-medium">{gt("Exit")}</th>
        </tr>
      </thead>
      <tbody>
        {steps.map((step) => {
          const failed = typeof step.exit === "number" && step.exit !== 0;
          return (
            <tr key={step.name} className="border-t border-border/40">
              <td className="py-0.5 pr-3 text-foreground/90">{step.name}</td>
              <td className="py-0.5 pr-3 text-muted-foreground wrap-anywhere">
                {step.host || "-"}
              </td>
              <td className="py-0.5 pr-3 text-right tabular-nums text-foreground/85">
                {formatStepDuration(step.ms) ?? "-"}
              </td>
              <td
                className={
                  failed
                    ? "py-0.5 text-right font-semibold tabular-nums text-destructive"
                    : "py-0.5 text-right tabular-nums text-success"
                }
              >
                {typeof step.exit === "number" ? step.exit : "-"}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function JobFacts({ job }: { readonly job: ShipQueueJob }) {
  const gt = useGT();
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  const live = isShipQueueJobLive(job);
  const failed = /fail|cancel/.test((job.state ?? "").toLowerCase());
  const challenge = shipJobChallenge(job);
  const sync = shipJobSync(job);
  const waitingFor = job.waiting_for?.trim().toLowerCase();
  const actionExpiresText = job.action_expires_at
    ? formatShortTimestamp(job.action_expires_at, timestampFormat) || job.action_expires_at
    : null;
  const waiting =
    [
      waitingFor === "action"
        ? actionExpiresText
          ? `${gt("the owner's approval")} (${gt("Expires {date}", { date: actionExpiresText })})`
          : gt("the owner's approval")
        : waitingFor === "challenge"
          ? gt("on hold pending agent review")
          : waitingFor === "deploy"
            ? gt("Post-merge deploy approval")
            : waitingFor === "watcher"
              ? gt("a watcher")
              : waitingFor || null,
      job.waiting?.trim() || job.ci_wait?.reason?.trim() || null,
    ]
      .filter(Boolean)
      .join(" · ") || null;
  const rebased = shortSha(job.rebased_onto);
  const pushed = shortSha(job.pushed_sha);
  const exits = [
    job.push_exit !== undefined ? gt("push {code}", { code: String(job.push_exit) }) : null,
    job.merge_exit !== undefined ? gt("merge {code}", { code: String(job.merge_exit) }) : null,
  ].filter((part): part is string => part !== null);

  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1 self-start text-2xs">
      {failed && job.reason ? (
        <Fact label={gt("Reason")}>
          <span className="font-mono text-destructive wrap-anywhere">{job.reason}</span>
        </Fact>
      ) : null}
      {live && waiting ? (
        <Fact label={gt("Waiting")}>
          <TruncatedText
            text={waiting}
            variant="code"
            className="truncate font-mono text-3xs text-warning"
          />
        </Fact>
      ) : null}
      {challenge ? (
        <Fact label={gt("Review")}>
          {challenge.kind === "overridden" ? (
            <div className="min-w-0 space-y-0.5">
              <div className="font-medium text-warning">
                {challenge.at
                  ? gt("Resumed after review at {time}", {
                      time: formatShortTimestamp(challenge.at, timestampFormat) || challenge.at,
                    })
                  : gt("Resumed after review")}
              </div>
              <TruncatedText
                text={challenge.reason}
                className="line-clamp-2 text-3xs text-muted-foreground"
              />
            </div>
          ) : (
            <span className="font-medium text-warning">
              {live
                ? gt("On hold at {sha}; pending agent review", {
                    sha: challenge.tip.slice(0, 7),
                  })
                : gt("Challenged at {sha}", { sha: challenge.tip.slice(0, 7) })}
            </span>
          )}
        </Fact>
      ) : null}
      {sync ? (
        <Fact label={gt("Post-merge sync")}>
          {sync.exit === 0 ? (
            <span className="text-success">{gt("exit 0")}</span>
          ) : (
            <span
              data-testid="ship-job-sync"
              className={
                sync.merged ? "font-mono text-warning wrap-anywhere" : "font-mono text-destructive"
              }
            >
              {sync.reason
                ? gt("exit {code}: {reason}", { code: sync.exit, reason: sync.reason })
                : gt("exit {code}", { code: sync.exit })}
              {sync.merged && job.pr ? (
                <span className="text-muted-foreground">
                  {` · ${gt("PR #{pr} stays merged", { pr: String(job.pr) })}`}
                </span>
              ) : null}
            </span>
          )}
        </Fact>
      ) : null}
      {exits.length > 0 ? (
        <Fact label={gt("Exits")}>
          <span className="font-mono text-foreground/85">{exits.join(" · ")}</span>
        </Fact>
      ) : null}
      {rebased || pushed ? (
        <Fact label={gt("Commits")}>
          <span className="font-mono text-foreground/85">
            {[
              rebased ? gt("onto {sha}", { sha: rebased }) : null,
              pushed ? gt("pushed {sha}", { sha: pushed }) : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        </Fact>
      ) : null}
    </dl>
  );
}

export function ShipQueueJobDetails({
  job,
  onOpenLogs,
}: {
  readonly job: ShipQueueJob;
  readonly onOpenLogs?: (() => void) | undefined;
}) {
  return (
    <div
      data-testid="ship-job-details"
      className="grid gap-x-6 gap-y-3 border-t border-border/50 bg-muted/15 px-6 py-3 md:grid-cols-[minmax(0,24rem)_minmax(0,1fr)]"
    >
      <StepTimings job={job} />
      <JobFacts job={job} />
      {onOpenLogs && job.id ? (
        <div className="flex items-center justify-end border-t border-border/40 pt-2 md:col-span-2">
          <Button size="xs" variant="outline" onClick={onOpenLogs}>
            <FileTextIcon className="mr-1.5 size-3" />
            <T>View logs</T>
          </Button>
        </div>
      ) : null}
    </div>
  );
}
