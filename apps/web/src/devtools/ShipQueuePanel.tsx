/** DevDeck-style Ship Queue panel embedded in T3's Issues page (`Issues | Ship Queue`). */
import { lazy, Suspense, useDeferredValue, useState } from "react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, Var, useGT } from "gt-react";
import { RefreshCwIcon } from "lucide-react";

import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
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
import { findActionableDepHoldForJob } from "./depHoldApprovalBuilder";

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
      <div className="rounded-lg border border-border/60 p-6 text-center text-xs text-muted-foreground">
        <T>Connect an environment to view Ship Queue jobs.</T>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Input
            size="sm"
            className="w-72 max-w-full"
            placeholder={gt("Filter jobs, PRs, branches…")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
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
            <Badge size="sm" variant="info">
              <T>
                <Var>{activeJobs.length}</Var> active
              </T>
            </Badge>
          ) : null}
          {failedRecentCount > 0 ? (
            <Badge size="sm" variant="error">
              <T>
                <Var>{failedRecentCount}</Var> failed
              </T>
            </Badge>
          ) : null}
        </div>
        <Button
          size="xs"
          variant="outline"
          onClick={() => {
            void refreshSharedJobs(environmentId);
            refreshSharedShipQueueDeps(environmentId);
          }}
        >
          <RefreshCwIcon className="mr-1 size-3" />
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

      <div className="@container/sq overflow-hidden rounded-lg border border-border/70 bg-card/40">
        <div
          className={`${SHIP_QUEUE_GRID_COLUMNS} items-center border-b border-border/70 border-l-2 border-l-transparent bg-muted/30 px-3 py-2 text-3xs font-medium uppercase tracking-wide text-muted-foreground`}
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
          <div className="px-4 py-8 text-center text-xs text-muted-foreground">
            <T>Devtools API is not supported on this host.</T>
          </div>
        ) : activeJobs.length === 0 && recentJobs.length === 0 ? (
          <div className="px-4 py-8 text-center text-xs text-muted-foreground">
            {!jobsState.live && jobsState.error ? (
              <T>Disconnected from Ship Queue.</T>
            ) : !jobsState.live ? (
              <T>Connecting to Ship Queue…</T>
            ) : (
              <T>No Ship Queue jobs match the current filter.</T>
            )}
          </div>
        ) : (
          <>
            {activeJobs.length > 0 ? (
              <>
                <div className="flex items-center gap-2 border-b border-border/60 bg-info/8 px-3 py-1.5 text-3xs font-semibold uppercase tracking-wide text-info-foreground">
                  <span className="size-1.5 rounded-full bg-info animate-pulse" aria-hidden />
                  <span>
                    <T>Active</T>
                  </span>
                  <span className="font-mono font-normal opacity-80 tabular-nums">
                    {activeJobs.length}
                  </span>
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
                <div
                  className={`flex items-center gap-2 border-b border-border/60 bg-muted/25 px-3 py-1.5 text-3xs font-semibold uppercase tracking-wide text-muted-foreground ${
                    activeJobs.length > 0 ? "border-t" : ""
                  }`}
                >
                  <span>
                    <T>Recent</T>
                  </span>
                  <span className="font-mono font-normal opacity-80 tabular-nums">
                    {recentJobs.length}
                  </span>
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
