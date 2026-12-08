/** DevDeck-style Ship Queue panel embedded in T3's Issues page (`Issues | Ship Queue`). */
import { lazy, Suspense, useDeferredValue, useState } from "react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, Var, useGT } from "gt-react";
import { InboxIcon, RefreshCwIcon, SearchIcon } from "lucide-react";

import { Button } from "../components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../components/ui/input-group";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import "./devtoolsSurface.css";
import type { ShipQueueJob } from "./devtoolsShipQueueTypes";
import { refreshSharedShipQueueDeps, useSharedShipQueueDeps } from "./devtoolsDepsStore";
import { DevtoolsErrorBoundary } from "./DevtoolsErrorBoundary";
import { DevtoolsStateBanner } from "./DevtoolsStateBanner";
import type { JobCernoVerdict } from "./jobs/jobTypes";
import { cancelTrackedJob, refreshSharedJobs, useSharedJobs } from "./jobs/jobsStore";
import {
  compareShipJobsNewestFirst,
  compareShipJobsOldestFirst,
  shipJobRepoName,
} from "./shipQueueJobFacts";
import { isShipQueueJobLive } from "./shipQueueJobDisplay";
import {
  SHIP_QUEUE_GRID_COLUMNS,
  SHIP_QUEUE_WIDE_ONLY,
  ShipQueueTableRow,
} from "./ShipQueueTableRow";
import { ShipQueueDepsStrip } from "./ShipQueueDepsStrip";
import { findActionableDepHoldForJob } from "@t3tools/client-runtime/state/devtools-dep-holds";

const ShipQueueLogModal = lazy(() => import("./ShipQueueLogModal"));

function ShipQueuePanelInner({ environmentId }: { readonly environmentId: EnvironmentId | null }) {
  const gt = useGT();
  const navigate = useNavigate();
  const jobsState = useSharedJobs(environmentId);
  const [repoFilter, setRepoFilter] = useState<string>("all");
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [logModalTarget, setLogModalTarget] = useState<{
    readonly id: string;
    readonly job: ShipQueueJob;
  } | null>(null);
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const revisionsById = new Map<string, number>();
  const jobsByRowId = new Map<string, ShipQueueJob>();
  const cernoByRowId = new Map<string, JobCernoVerdict>();
  const anomalyByRowId = new Map<string, string>();
  const shipJobs: ReadonlyArray<ShipQueueJob> = jobsState.jobs.flatMap((j) => {
    if (j.source !== "ship-queue" || !j.shipJob) return [];
    if (j.shipJob.id) {
      const key = String(j.shipJob.id);
      revisionsById.set(key, j.revision);
      jobsByRowId.set(key, j.shipJob);
      if (j.cerno) cernoByRowId.set(key, j.cerno);
      if (j.anomaly) anomalyByRowId.set(key, j.anomaly);
    }
    return [j.shipJob];
  });
  const depsState = useSharedShipQueueDeps(environmentId, !jobsState.unsupported);
  const depsRepos = depsState.payload?.repos ?? [];

  const repos = Array.from(
    new Set(shipJobs.map((j) => j.repo).filter(Boolean) as string[]),
  ).toSorted();
  const needle = deferredQuery.trim().toLowerCase();
  const filtered = shipJobs.filter((j) => {
    if (repoFilter !== "all" && j.repo !== repoFilter) return false;
    if (!needle) return true;
    const hay =
      `${j.id ?? ""} ${j.repo ?? ""} ${j.title ?? ""} ${j.branch ?? ""} ${j.pr ?? ""}`.toLowerCase();
    return hay.includes(needle);
  });

  const activeJobs = filtered.filter(isShipQueueJobLive).toSorted(compareShipJobsOldestFirst);
  const recentJobs = filtered
    .filter((j) => !isShipQueueJobLive(j))
    .toSorted(compareShipJobsNewestFirst)
    .slice(0, 40);
  const repoLabel = (repo: string) => shipJobRepoName({ repo }) ?? repo;
  const failedRecentCount = recentJobs.filter((j) =>
    (j.state ?? j.display_state ?? "").toLowerCase().includes("fail"),
  ).length;
  const logModalJob = logModalTarget
    ? (jobsByRowId.get(logModalTarget.id) ?? logModalTarget.job)
    : null;
  const logModalRevision = logModalTarget ? (revisionsById.get(logModalTarget.id) ?? 0) : 0;
  const logModalCerno = logModalTarget ? cernoByRowId.get(logModalTarget.id) : undefined;
  const logModalAnomaly = logModalTarget ? anomalyByRowId.get(logModalTarget.id) : undefined;

  const handleCancel = async (id: string) => {
    if (!environmentId) return;
    setCancellingId(id);
    setActionError(null);
    const res = await cancelTrackedJob(environmentId, `ship:${id}`);
    setCancellingId(null);
    if (!res.ok) {
      setActionError(res.error ?? gt("Failed to cancel ship job"));
    } else {
      void refreshSharedJobs(environmentId);
    }
  };

  const handleOpenThread = (threadId: ThreadId) => {
    if (!environmentId) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId },
    });
  };

  if (!environmentId) {
    return (
      <div
        data-devtools-surface=""
        className="rounded-xl border border-dashed border-border bg-card/75 p-8 text-center text-xs text-muted-foreground"
      >
        <T>Connect an environment to view Ship Queue jobs.</T>
      </div>
    );
  }

  return (
    <div data-devtools-surface="" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card px-2.5 py-2 shadow-xs inset-shadow-2xs inset-shadow-foreground/8">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <InputGroup className="max-w-80 min-w-52 flex-1">
            <InputGroupAddon>
              <SearchIcon aria-hidden />
            </InputGroupAddon>
            <InputGroupInput
              size="sm"
              type="search"
              placeholder={gt("Filter jobs, PRs, branches…")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </InputGroup>
          {repos.length > 1 ? (
            <Select value={repoFilter} onValueChange={(v) => v && setRepoFilter(v)}>
              <SelectTrigger size="sm" className="w-40" aria-label={gt("Filter by repository")}>
                <SelectValue>
                  {repoFilter === "all" ? gt("All repos") : repoLabel(repoFilter)}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="start">
                <SelectItem value="all">{gt("All repos")}</SelectItem>
                {repos.map((r) => (
                  <SelectItem key={r} value={r}>
                    {repoLabel(r)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}
          {activeJobs.length > 0 ? (
            <span className="inline-flex h-6 items-center gap-1.5 rounded-full border border-info/35 bg-info/12 px-2 text-2xs font-medium text-info-foreground tabular-nums dark:bg-info/20">
              <span className="relative flex size-1.5" aria-hidden>
                <span className="absolute inset-0 animate-ping rounded-full bg-info/60" />
                <span className="relative size-1.5 rounded-full bg-info" />
              </span>
              <span>
                <T>
                  <Var>{activeJobs.length}</Var> active
                </T>
              </span>
            </span>
          ) : null}
          {failedRecentCount > 0 ? (
            <span className="inline-flex h-6 items-center gap-1.5 rounded-full border border-destructive/35 bg-destructive/12 px-2 text-2xs font-medium text-destructive-foreground tabular-nums dark:bg-destructive/22">
              <span className="size-1.5 rounded-full bg-destructive/80" aria-hidden />
              <span>
                <T>
                  <Var>{failedRecentCount}</Var> failed
                </T>
              </span>
            </span>
          ) : null}
        </div>
        <Button
          size="xs"
          variant="ghost"
          onClick={() => {
            void refreshSharedJobs(environmentId);
            refreshSharedShipQueueDeps(environmentId);
          }}
        >
          <RefreshCwIcon className="size-3" />
          <T>Refresh</T>
        </Button>
      </div>

      {actionError || jobsState.error ? (
        <DevtoolsStateBanner
          compact
          status={
            actionError
              ? "error"
              : jobsState.status === "ready" || jobsState.status === "connecting"
                ? "error"
                : jobsState.status
          }
          title={actionError ?? jobsState.error ?? gt("Ship Queue error")}
          onRetry={() => {
            setActionError(null);
            void refreshSharedJobs(environmentId);
            refreshSharedShipQueueDeps(environmentId);
          }}
        />
      ) : null}

      <ShipQueueDepsStrip
        environmentId={environmentId}
        repos={depsRepos}
        scanningRepos={depsState.scanningRepos}
        decidingRepos={depsState.decidingRepos}
        onError={setActionError}
      />

      <div className="@container/sq overflow-hidden rounded-xl border border-border bg-card shadow-xs inset-shadow-2xs inset-shadow-foreground/8">
        <div
          className={`${SHIP_QUEUE_GRID_COLUMNS} items-center border-b border-border/75 border-l-2 border-l-transparent bg-muted/60 px-3 py-2 text-3xs font-medium uppercase tracking-wider text-muted-foreground dark:bg-code`}
        >
          <span />
          <span>
            <T>Queue #</T>
          </span>
          <span>
            <T>Repo · CI host</T>
          </span>
          <span className={SHIP_QUEUE_WIDE_ONLY}>
            <T>PR</T>
          </span>
          <span>
            <T>Title</T>
          </span>
          <span className="text-right">
            <T>State</T>
          </span>
          <span className={`text-right ${SHIP_QUEUE_WIDE_ONLY}`}>
            <T>When</T>
          </span>
          <span className="text-right">
            <T>Actions</T>
          </span>
        </div>

        {jobsState.unsupported ? (
          <div className="flex flex-col items-center gap-2 px-4 py-10 text-center text-xs text-muted-foreground">
            <InboxIcon aria-hidden className="size-5 text-muted-foreground/45" />
            <span>
              <T>Devtools API is not supported on this host.</T>
            </span>
          </div>
        ) : activeJobs.length === 0 && recentJobs.length === 0 ? (
          <div className="flex flex-col items-center gap-2 px-4 py-10 text-center text-xs text-muted-foreground">
            <InboxIcon aria-hidden className="size-5 text-muted-foreground/45" />
            <span>
              {!jobsState.live && jobsState.error ? (
                <T>Disconnected from Ship Queue.</T>
              ) : !jobsState.live ? (
                <T>Connecting to Ship Queue…</T>
              ) : (
                <T>No Ship Queue jobs match the current filter.</T>
              )}
            </span>
          </div>
        ) : (
          <>
            {activeJobs.length > 0 ? (
              <>
                <div className="flex items-center gap-2 border-b border-border/75 border-l-2 border-l-info bg-linear-to-r from-info/16 via-info/7 to-transparent px-3 py-1.5 text-3xs font-semibold uppercase tracking-wider text-info-foreground">
                  <span className="size-1.5 animate-pulse rounded-full bg-info" aria-hidden />
                  <span>
                    <T>Active</T>
                  </span>
                  <span className="rounded-full bg-info/16 px-1.5 font-mono font-medium tabular-nums dark:bg-info/24">
                    {activeJobs.length}
                  </span>
                  <span
                    className="h-px flex-1 bg-linear-to-r from-info/25 to-transparent"
                    aria-hidden
                  />
                </div>
                {activeJobs.map((job, idx) => {
                  const id = job.id
                    ? String(job.id)
                    : `${job.repo ?? "repo"}:${job.branch ?? "job"}:${job.submitted_at ?? idx}`;
                  const depHold = job.thread_id
                    ? findActionableDepHoldForJob(job, depsRepos)
                    : null;
                  return (
                    <ShipQueueTableRow
                      key={id}
                      job={job}
                      environmentId={environmentId}
                      depHeld={depHold !== null}
                      cerno={cernoByRowId.get(id)}
                      anomaly={anomalyByRowId.get(id)}
                      expanded={expandedId === id}
                      cancelling={cancellingId === id}
                      onToggleExpand={() => setExpandedId((cur) => (cur === id ? null : id))}
                      onOpenLogs={
                        job.id ? () => setLogModalTarget({ id: String(job.id), job }) : undefined
                      }
                      onCancel={() => job.id && void handleCancel(job.id)}
                      onOpenThread={handleOpenThread}
                    />
                  );
                })}
              </>
            ) : null}
            {recentJobs.length > 0 ? (
              <>
                <div className="flex items-center gap-2 border-b border-border/75 border-l-2 border-l-transparent bg-muted/45 px-3 py-1.5 text-3xs font-semibold uppercase tracking-wider text-muted-foreground dark:bg-code/75">
                  <span>
                    <T>Recent</T>
                  </span>
                  <span className="rounded-full bg-muted/80 px-1.5 font-mono font-medium tabular-nums dark:bg-muted">
                    {recentJobs.length}
                  </span>
                  <span className="h-px flex-1 bg-border/75" aria-hidden />
                </div>
                {recentJobs.map((job, idx) => {
                  const id = job.id
                    ? String(job.id)
                    : `${job.repo ?? "repo"}:${job.branch ?? "job"}:${job.submitted_at ?? idx}`;
                  return (
                    <ShipQueueTableRow
                      key={id}
                      job={job}
                      environmentId={environmentId}
                      expanded={expandedId === id}
                      cancelling={cancellingId === id}
                      onToggleExpand={() => setExpandedId((cur) => (cur === id ? null : id))}
                      onOpenLogs={
                        job.id ? () => setLogModalTarget({ id: String(job.id), job }) : undefined
                      }
                      onCancel={() => job.id && void handleCancel(job.id)}
                      onOpenThread={handleOpenThread}
                    />
                  );
                })}
              </>
            ) : null}
          </>
        )}
      </div>

      {logModalTarget !== null ? (
        <DevtoolsErrorBoundary compact panelName="Ship Queue Logs" resetKeys={[logModalTarget.id]}>
          <Suspense fallback={null}>
            <ShipQueueLogModal
              open={true}
              onOpenChange={(open) => {
                if (!open) setLogModalTarget(null);
              }}
              job={logModalJob}
              cerno={logModalCerno}
              anomaly={logModalAnomaly}
              environmentId={environmentId}
              revision={logModalRevision}
            />
          </Suspense>
        </DevtoolsErrorBoundary>
      ) : null}
    </div>
  );
}

export function ShipQueuePanel(props: { readonly environmentId: EnvironmentId | null }) {
  return (
    <DevtoolsErrorBoundary panelName="Ship Queue" resetKeys={[props.environmentId]}>
      <ShipQueuePanelInner {...props} />
    </DevtoolsErrorBoundary>
  );
}
