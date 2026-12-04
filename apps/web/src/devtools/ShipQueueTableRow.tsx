/** DevDeck-style hairline Ship Queue table row with inline step strip, isolated timer, and modal logs trigger. */
import { startTransition } from "react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleDotIcon,
  CircleSlashIcon,
  ExternalLinkIcon,
  FileTextIcon,
  TriangleAlertIcon,
  XCircleIcon,
} from "lucide-react";

import { PullRequestGlyph } from "../components/pullRequest/pullRequestIcons";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { useNowSecond } from "../hooks/useNowSecond";
import { useClientSettings } from "../hooks/useSettings";
import { useQuietThreadShells } from "../state/entities";
import { formatDayAwareTimestamp } from "../timestampFormat";
import type { ShipQueueJob } from "./devtoolsShipQueueTypes";
import { openFleetConsole } from "./devtoolsStore";
import { CernoSignalBars } from "./jobs/CernoSignalBars";
import type { JobCernoVerdict } from "./jobs/jobTypes";
import {
  buildSafePrUrl,
  formatShipJobElapsed,
  isShipQueueJobLive,
  resolveShipJobDisplayState,
  resolveShipJobGhRepo,
  shipQueueStatusVariant,
} from "./shipQueueJobDisplay";
import { shipJobCiHost, shipJobRepoName, shipJobSync } from "./shipQueueJobFacts";
import { ShipQueueJobDetails } from "./ShipQueueJobDetails";
import { deriveShipJobSteps } from "./ShipQueueSteps";
import { TruncatedText } from "./TruncatedText";

/**
 * Shared by the table header (`ShipQueuePanel`) and every row. Below 40rem of table width (the
 * panel's `@container/sq`), PR and When move under the title so the Title column keeps its width.
 */
export const SHIP_QUEUE_GRID_COLUMNS =
  "grid grid-cols-[1.25rem_4rem_8.5rem_4.25rem_minmax(0,1fr)_5.75rem_4.75rem_3.75rem] gap-x-2.5 @max-[40rem]/sq:grid-cols-[1.25rem_3.5rem_6.25rem_minmax(0,1fr)_5.25rem_2.75rem] @max-[40rem]/sq:gap-x-2";
/** Cells that only have their own column at 40rem of table width and up. */
export const SHIP_QUEUE_WIDE_ONLY = "@max-[40rem]/sq:hidden";

function extractIssueRefs(
  job: ShipQueueJob,
): ReadonlyArray<{ readonly num: number; readonly url: string | null }> {
  const haystack = `${job.branch ?? ""} ${job.title ?? ""}`;
  const found = new Set<number>();
  const re = /(?:issue[-_#\s]?|#|fixes\s+#|closes\s+#)(\d{1,6})\b/gi;
  for (const match of haystack.matchAll(re)) {
    const n = Number(match[1]);
    if (Number.isInteger(n) && n > 0 && String(n) !== String(job.pr ?? "")) {
      found.add(n);
    }
  }
  const safeRepo = resolveShipJobGhRepo(job);
  return [...found].slice(0, 3).map((num) => ({
    num,
    url: safeRepo ? `https://github.com/${safeRepo}/issues/${num}` : null,
  }));
}

function LiveShipJobElapsed({ job }: { readonly job: ShipQueueJob }) {
  const nowMs = useNowSecond(true);
  const elapsed = formatShipJobElapsed(job, nowMs);
  if (!elapsed) return null;
  return <span className="font-mono text-3xs text-muted-foreground tabular-nums">{elapsed}</span>;
}

function ShipJobElapsed({ job, live }: { readonly job: ShipQueueJob; readonly live: boolean }) {
  if (live) return <LiveShipJobElapsed job={job} />;
  const elapsed = formatShipJobElapsed(job, 0);
  if (!elapsed) return null;
  return <span className="font-mono text-3xs text-muted-foreground tabular-nums">{elapsed}</span>;
}

/** Mounted only for jobs with an active dependency hold so normal rows never subscribe to thread shells. */
function DepHoldStateCell({
  job,
  live,
  status,
  environmentId,
  rawThreadId,
  onOpenThread,
}: {
  readonly job: ShipQueueJob;
  readonly live: boolean;
  readonly status: string;
  readonly environmentId: EnvironmentId;
  readonly rawThreadId: string;
  readonly onOpenThread: (threadId: ThreadId) => void;
}) {
  const allThreads = useQuietThreadShells();
  const envThreads = allThreads.filter(
    (t) => t.environmentId === environmentId && t.deletedAt === null && t.archivedAt === null,
  );
  let cur = envThreads.find((t) => t.id === rawThreadId);
  if (!cur) {
    return (
      <>
        <Badge size="sm" variant={shipQueueStatusVariant(status)}>
          {status}
        </Badge>
        <ShipJobElapsed job={job} live={live} />
      </>
    );
  }
  const seen = new Set<ThreadId>([cur.id]);
  while (cur.lineage.relationshipToParent === "subagent" && cur.lineage.parentThreadId !== null) {
    const parent = envThreads.find((t) => t.id === cur!.lineage.parentThreadId);
    if (!parent || seen.has(parent.id)) break;
    seen.add(parent.id);
    cur = parent;
  }
  const targetId = cur.id;
  return (
    <>
      <Badge size="sm" variant="warning">
        <T>Approval</T>
      </Badge>
      <button
        type="button"
        className="font-mono text-3xs text-info-foreground hover:underline"
        onClick={() => onOpenThread(targetId)}
      >
        <T>Open thread</T>
      </button>
    </>
  );
}

function ShipQueueInlineSteps({ job }: { readonly job: ShipQueueJob }) {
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
    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-mono text-3xs">
      {steps.map((step) => {
        if (step.state === "done") {
          return (
            <span key={step.id} className="inline-flex items-center gap-0.5 text-muted-foreground">
              <CheckIcon className="size-2.5 text-success" />
              <span>{step.label}</span>
            </span>
          );
        }
        if (step.state === "active") {
          return (
            <span
              key={step.id}
              className="inline-flex items-center gap-1 font-semibold text-foreground"
            >
              <CircleDotIcon className="size-2.5 animate-pulse text-info-foreground" />
              <span>{step.label}</span>
            </span>
          );
        }
        if (step.state === "waiting") {
          return (
            <span key={step.id} className="inline-flex items-center gap-1 font-medium text-warning">
              <span>{step.label}</span>
            </span>
          );
        }
        if (step.state === "stopped") {
          return (
            <span
              key={step.id}
              className="inline-flex items-center gap-0.5 font-medium text-muted-foreground"
            >
              <CircleSlashIcon className="size-2.5" />
              <span>{step.label}</span>
            </span>
          );
        }
        if (step.state === "warning") {
          return (
            <span
              key={step.id}
              className="inline-flex items-center gap-0.5 font-medium text-warning"
            >
              <TriangleAlertIcon className="size-2.5" />
              <span>{step.label}</span>
            </span>
          );
        }
        if (step.state === "failed") {
          return (
            <span
              key={step.id}
              className="inline-flex items-center gap-0.5 font-semibold text-destructive"
            >
              <XCircleIcon className="size-2.5" />
              <span>{step.label}</span>
            </span>
          );
        }
        return (
          <span key={step.id} className="text-muted-foreground/45">
            {step.label}
          </span>
        );
      })}
    </div>
  );
}

function ShipJobPr({ job, prUrl }: { readonly job: ShipQueueJob; readonly prUrl: string | null }) {
  if (prUrl) {
    return (
      <a
        href={prUrl}
        target="_blank"
        rel="noreferrer"
        className="inline-flex items-center gap-0.5 font-mono text-2xs text-info-foreground hover:underline"
      >
        <PullRequestGlyph.pullRequest className="size-3 shrink-0" />
        <span>{`#${job.pr}`}</span>
      </a>
    );
  }
  if (job.pr !== undefined && String(job.pr).trim() !== "") {
    return <span className="font-mono text-2xs text-foreground/85">{`#${job.pr}`}</span>;
  }
  return <span className="font-mono text-2xs text-muted-foreground/45">-</span>;
}

function SyncWarning({ job }: { readonly job: ShipQueueJob }) {
  const gt = useGT();
  const sync = shipJobSync(job);
  if (!sync || sync.exit === 0 || !sync.merged) return null;
  const text = sync.reason
    ? gt("post-merge sync exit {code}: {reason}", { code: sync.exit, reason: sync.reason })
    : gt("post-merge sync exit {code}", { code: sync.exit });
  return (
    <div className="flex min-w-0 items-center gap-1 font-mono text-3xs text-warning">
      <TriangleAlertIcon className="size-2.5 shrink-0" />
      <TruncatedText as="span" text={text} variant="code" className="min-w-0 truncate" />
    </div>
  );
}

export function ShipQueueTableRow({
  job,
  environmentId,
  depHeld = false,
  cerno,
  anomaly,
  expanded,
  cancelling,
  onToggleExpand,
  onOpenLogs,
  onCancel,
  onOpenThread,
}: {
  readonly job: ShipQueueJob;
  readonly environmentId: EnvironmentId | null;
  readonly depHeld?: boolean;
  readonly cerno?: JobCernoVerdict | undefined;
  readonly anomaly?: string | undefined;
  readonly expanded: boolean;
  readonly cancelling: boolean;
  readonly onToggleExpand: () => void;
  readonly onOpenLogs?: (() => void) | undefined;
  readonly onCancel: () => void;
  readonly onOpenThread?: ((threadId: ThreadId) => void) | undefined;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  const id = job.id ?? `${job.repo ?? "repo"}:${job.branch ?? "job"}`;
  const live = isShipQueueJobLive(job);
  const cancellable = /^[0-9]{1,16}$/.test(id) && live;
  const status = resolveShipJobDisplayState(job);
  const prUrl = buildSafePrUrl(job);
  const issueRefs = extractIssueRefs(job);
  const when = job.submitted_at ? formatDayAwareTimestamp(job.submitted_at, timestampFormat) : "";
  const repoName = shipJobRepoName(job);
  const ciHost = shipJobCiHost(job);

  return (
    <div
      data-testid="ship-queue-row"
      data-live={live}
      className={`border-b border-border/60 border-l-2 last:border-b-0 ${
        live ? "border-l-info/70 bg-info/[0.025]" : "border-l-transparent"
      }`}
    >
      <div
        className={`${SHIP_QUEUE_GRID_COLUMNS} items-start px-3 py-2.5 text-xs transition-colors hover:bg-muted/25`}
      >
        <button
          type="button"
          className="mt-0.5 text-muted-foreground hover:text-foreground"
          aria-label={expanded ? gt("Collapse job details") : gt("Expand job details")}
          onClick={onToggleExpand}
        >
          {expanded ? (
            <ChevronDownIcon className="size-3.5" />
          ) : (
            <ChevronRightIcon className="size-3.5" />
          )}
        </button>

        <button
          type="button"
          className="truncate pt-px text-left font-mono font-medium text-foreground tabular-nums hover:underline"
          onClick={onToggleExpand}
        >
          {`#${id}`}
        </button>

        <div className="min-w-0 space-y-0.5 pt-px font-mono">
          <div className="text-2xs font-medium text-foreground/90 wrap-anywhere">
            {repoName ?? "-"}
          </div>
          {ciHost ? (
            <button
              type="button"
              data-testid="ship-queue-ci-host"
              className="block max-w-full text-left text-3xs text-muted-foreground wrap-anywhere hover:text-foreground hover:underline"
              aria-label={gt("CI host {host}", { host: ciHost })}
              onClick={() =>
                startTransition(() => openFleetConsole({ section: "machines", host: ciHost }))
              }
            >
              {ciHost}
            </button>
          ) : null}
        </div>

        <div className={`min-w-0 pt-px ${SHIP_QUEUE_WIDE_ONLY}`}>
          <ShipJobPr job={job} prUrl={prUrl} />
        </div>

        <div className="min-w-0 space-y-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <button
              type="button"
              className="min-w-0 truncate text-left font-medium text-foreground hover:underline"
              onClick={onToggleExpand}
            >
              {job.title || job.branch || id}
            </button>
            {issueRefs.map((ref) =>
              ref.url ? (
                <a
                  key={ref.num}
                  href={ref.url}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex shrink-0 items-center gap-0.5 rounded bg-muted/60 px-1 py-px font-mono text-3xs text-muted-foreground transition-colors hover:bg-muted hover:text-info-foreground"
                >
                  <span>{`#${ref.num}`}</span>
                  <ExternalLinkIcon className="size-2.5" />
                </a>
              ) : (
                <span
                  key={ref.num}
                  className="shrink-0 rounded bg-muted/50 px-1 py-px font-mono text-3xs text-muted-foreground"
                >
                  {`#${ref.num}`}
                </span>
              ),
            )}
          </div>
          {job.branch ? (
            <div className="truncate font-mono text-3xs text-muted-foreground">{job.branch}</div>
          ) : null}
          <div
            data-testid="ship-queue-narrow-meta"
            className="hidden items-center gap-2 font-mono text-3xs text-muted-foreground tabular-nums @max-[40rem]/sq:flex"
          >
            {job.pr !== undefined && String(job.pr).trim() !== "" ? (
              <ShipJobPr job={job} prUrl={prUrl} />
            ) : null}
            <span>{when || "-"}</span>
          </div>
          {live || status.toLowerCase().includes("fail") ? (
            <ShipQueueInlineSteps job={job} />
          ) : (
            <SyncWarning job={job} />
          )}
          {live && anomaly ? (
            <div
              data-testid="ship-queue-cerno-anomaly"
              className="flex min-w-0 items-center gap-1 font-mono text-3xs text-warning"
            >
              <TriangleAlertIcon className="size-2.5 shrink-0" />
              <TruncatedText as="span" text={anomaly} variant="code" className="min-w-0 truncate" />
            </div>
          ) : null}
        </div>

        <div className="flex flex-col items-end gap-1">
          {depHeld && environmentId && job.thread_id && onOpenThread ? (
            <DepHoldStateCell
              job={job}
              live={live}
              status={status}
              environmentId={environmentId}
              rawThreadId={job.thread_id}
              onOpenThread={onOpenThread}
            />
          ) : (
            <>
              <div className="flex items-center gap-1.5">
                {live && cerno?.pips ? <CernoSignalBars cerno={cerno} /> : null}
                <Badge size="sm" variant={shipQueueStatusVariant(status)}>
                  {status}
                </Badge>
              </div>
              <ShipJobElapsed job={job} live={live} />
            </>
          )}
        </div>

        <div
          className={`pt-0.5 text-right font-mono text-3xs text-muted-foreground tabular-nums ${SHIP_QUEUE_WIDE_ONLY}`}
        >
          {when || "-"}
        </div>

        <div className="flex items-center justify-end gap-0.5">
          {onOpenLogs && job.id ? (
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt("View logs for ship job #{id}", { id })}
              title={gt("View logs")}
              onClick={onOpenLogs}
            >
              <FileTextIcon className="size-3.5 text-muted-foreground" />
            </Button>
          ) : null}
          {cancellable ? (
            <Button
              size="icon-xs"
              variant="ghost"
              disabled={cancelling}
              aria-label={gt("Cancel ship job #{id}", { id })}
              title={gt("Cancel job")}
              onClick={onCancel}
            >
              <XCircleIcon className="size-3.5 text-destructive" />
            </Button>
          ) : null}
        </div>
      </div>

      {expanded ? <ShipQueueJobDetails job={job} onOpenLogs={onOpenLogs} /> : null}
    </div>
  );
}
