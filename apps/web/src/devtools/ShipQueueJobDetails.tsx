/**
 * Expanded Ship Queue row: lightweight in-memory job facts (step timings, failure/waiting reasons,
 * playbook challenge, post-merge sync, commits) plus an on-demand trigger for the logs modal.
 */
import { T, Var, useGT } from "gt-react";
import { FileTextIcon, ShieldAlertIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "../components/ui/button";
import { useClientSettings } from "../hooks/useSettings";
import { formatShortTimestamp } from "../timestampFormat";
import "./devtoolsSurface.css";
import type { ShipQueueJob } from "./devtoolsShipQueueTypes";
import { isShipQueueJobLive } from "./shipQueueJobDisplay";
import { shipJobChallenge, shipJobSync, shortSha } from "./shipQueueJobFacts";
import { ShipQueueStepWaterfall } from "./ShipQueueStepWaterfall";
import { TruncatedText } from "./TruncatedText";

const SHA_PILL =
  "rounded-sm border border-border bg-muted/60 px-1 py-px font-mono text-3xs text-foreground/90 tabular-nums dark:bg-code";

function Fact({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <>
      <dt className="whitespace-nowrap text-muted-foreground/90">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </>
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
  const depsExpiresText = job.deps_expires_at
    ? formatShortTimestamp(job.deps_expires_at, timestampFormat) || job.deps_expires_at
    : null;
  const waiting =
    [
      waitingFor === "action"
        ? actionExpiresText
          ? `${gt`the owner's approval`} (${gt`Expires ${{ date: actionExpiresText }}`})`
          : gt`the owner's approval`
        : waitingFor === "dependencies"
          ? depsExpiresText
            ? `${gt`dependency approval`} (${gt`Expires ${{ date: depsExpiresText }}`})`
            : gt`dependency approval`
          : waitingFor === "challenge"
            ? gt`on hold pending agent review`
            : waitingFor === "deploy"
              ? gt`Post-merge deploy approval`
              : waitingFor === "watcher"
                ? gt`a watcher`
                : waitingFor || null,
      job.waiting?.trim() || job.ci_wait?.reason?.trim() || null,
    ]
      .filter(Boolean)
      .join(" · ") || null;
  const rebased = shortSha(job.rebased_onto);
  const pushed = shortSha(job.pushed_sha);
  const exits = [
    job.push_exit !== undefined
      ? {
          key: "push",
          code: String(job.push_exit),
          text: gt`push ${{ code: String(job.push_exit) }}`,
        }
      : null,
    job.merge_exit !== undefined
      ? {
          key: "merge",
          code: String(job.merge_exit),
          text: gt`merge ${{ code: String(job.merge_exit) }}`,
        }
      : null,
  ].filter((part): part is { key: string; code: string; text: string } => part !== null);

  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-2 self-start text-2xs">
      {failed && job.reason ? (
        <Fact label={gt`Reason`}>
          <span className="block rounded-md border border-destructive/35 bg-destructive/12 px-2 py-1 font-mono text-3xs text-destructive-foreground wrap-anywhere dark:bg-destructive/20">
            {job.reason}
          </span>
        </Fact>
      ) : null}
      {live && waiting ? (
        <Fact label={gt`Waiting`}>
          <TruncatedText
            text={waiting}
            variant="code"
            className="truncate font-mono text-3xs text-warning"
          />
        </Fact>
      ) : null}
      {challenge ? (
        <Fact label={gt`Review`}>
          <div className="flex min-w-0 items-start gap-1.5 rounded-md border border-warning/35 bg-warning-surface px-2 py-1.5">
            <ShieldAlertIcon aria-hidden className="mt-px size-3 shrink-0 text-warning" />
            {challenge.kind === "overridden" ? (
              <div className="min-w-0 space-y-0.5">
                <div className="font-medium text-warning-foreground">
                  {challenge.at
                    ? gt`Resumed after review at ${{ time: formatShortTimestamp(challenge.at, timestampFormat) || challenge.at }}`
                    : gt`Resumed after review`}
                </div>
                <TruncatedText
                  text={challenge.reason}
                  className="line-clamp-2 text-3xs text-muted-foreground"
                />
              </div>
            ) : (
              <span className="min-w-0 font-medium text-warning-foreground">
                {live
                  ? gt`On hold at ${{ sha: challenge.tip.slice(0, 7) }}; pending agent review`
                  : gt`Challenged at ${{ sha: challenge.tip.slice(0, 7) }}`}
              </span>
            )}
          </div>
        </Fact>
      ) : null}
      {sync ? (
        <Fact label={gt`Post-merge sync`}>
          {sync.exit === 0 ? (
            <span className="inline-flex items-center gap-1.5 font-mono text-3xs text-success-foreground">
              <span aria-hidden className="size-1.5 rounded-full bg-success" />
              {gt`exit 0`}
            </span>
          ) : (
            <span
              data-testid="ship-job-sync"
              className={
                sync.merged
                  ? "font-mono text-3xs text-warning wrap-anywhere"
                  : "font-mono text-3xs text-destructive-foreground"
              }
            >
              {sync.reason
                ? gt`exit ${{ code: sync.exit }}: ${{ reason: sync.reason }}`
                : gt`exit ${{ code: sync.exit }}`}
              {sync.merged && job.pr ? (
                <span className="text-muted-foreground">
                  {` · ${gt`PR #${{ pr: String(job.pr) }} stays merged`}`}
                </span>
              ) : null}
            </span>
          )}
        </Fact>
      ) : null}
      {exits.length > 0 ? (
        <Fact label={gt`Exits`}>
          <span className="flex flex-wrap items-center gap-1">
            {exits.map((exit) => (
              <span
                key={exit.key}
                className={
                  exit.code === "0"
                    ? "rounded-sm bg-success/10 px-1 py-px font-mono text-3xs text-success-foreground tabular-nums dark:bg-success/16"
                    : "rounded-sm bg-destructive/12 px-1 py-px font-mono text-3xs font-semibold text-destructive-foreground tabular-nums dark:bg-destructive/20"
                }
              >
                {exit.text}
              </span>
            ))}
          </span>
        </Fact>
      ) : null}
      {rebased || pushed ? (
        <Fact label={gt`Commits`}>
          <span className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-3xs text-muted-foreground">
            {rebased ? (
              <span>
                <T>
                  onto{" "}
                  <code className={SHA_PILL}>
                    <Var>{rebased}</Var>
                  </code>
                </T>
              </span>
            ) : null}
            {pushed ? (
              <span>
                <T>
                  pushed{" "}
                  <code className={SHA_PILL}>
                    <Var>{pushed}</Var>
                  </code>
                </T>
              </span>
            ) : null}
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
      data-devtools-surface=""
      data-testid="ship-job-details"
      className="@container/sjd border-t border-border/75 bg-muted/45 inset-shadow-2xs inset-shadow-foreground/6 dark:bg-code"
    >
      <div className="grid gap-x-6 gap-y-3 px-4 py-3 @2xl/sjd:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)] @2xl/sjd:pl-9">
        <ShipQueueStepWaterfall job={job} />
        <div className="flex min-w-0 flex-col gap-3 @2xl/sjd:border-l @2xl/sjd:border-border/75 @2xl/sjd:pl-6">
          <JobFacts job={job} />
          {onOpenLogs && job.id ? (
            <div className="mt-auto flex items-center justify-end">
              <Button size="xs" variant="outline" onClick={onOpenLogs}>
                <FileTextIcon className="size-3" />
                <T>View logs</T>
              </Button>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
