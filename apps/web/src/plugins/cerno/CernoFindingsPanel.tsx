import { useEffect, useState, type ReactNode } from "react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import { T, Var, useGT } from "gt-react";

import "../../devtools/devtoolsSurface.css";
import { fetchDevtoolsJson } from "../../devtools/devtoolsClient";
import type { CernoStatsPayload } from "../../devtools/devtoolsReviewStatsTypes";
import { DevtoolsErrorBoundary } from "../../devtools/DevtoolsErrorBoundary";
import { DevtoolsStateBanner } from "../../devtools/DevtoolsStateBanner";
import { readCachedCapabilities } from "../../devtools/devtoolsStreams";
import {
  cancelTrackedJob,
  refreshSharedJobs,
  useSharedJobsForEnvironments,
  type EnvScopedJob,
} from "../../devtools/jobs/jobsStore";
import { mergeCernoStatsPayloads } from "../../devtools/usageReviewsMerge";
import { toastManager } from "../../components/ui/toast";
import { useNowSecond } from "../../hooks/useNowSecond";
import { useClientSettings } from "../../hooks/useSettings";
import { formatBinaryBytes } from "../../lib/formatBytes";
import { CernoFindingsTables, type CernoOutcomeFilter } from "./CernoFindingsTables";
import { CernoLiveWatchersSection } from "./CernoLiveWatchersSection";

const SURFACE =
  "overflow-hidden rounded-xl border border-border bg-card shadow-xs inset-shadow-2xs inset-shadow-foreground/8";

const KPI_FIGURE = "font-mono text-xl leading-none font-semibold tabular-nums";
const KPI_LABEL = "text-3xs font-medium tracking-wider text-muted-foreground uppercase";

function CernoKpi({
  children,
  detail,
}: {
  readonly children: ReactNode;
  readonly detail?: ReactNode;
}) {
  return (
    <div className="space-y-1.5 px-3.5 py-3">
      <div className="flex flex-col-reverse gap-1">{children}</div>
      {detail}
    </div>
  );
}

function CernoFindingsPanelInner({
  environmentIds,
  windowDays,
}: {
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly windowDays: number;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  const envKey = environmentIds.join("\0");
  const [hostFilter, setHostFilter] = useState<string>("all");
  const [harnessFilter, setHarnessFilter] = useState<string>("all");
  const [outcomeFilter, setOutcomeFilter] = useState<CernoOutcomeFilter>("all");
  const [reloadTick, setReloadTick] = useState(0);
  const [selectedWatcherKey, setSelectedWatcherKey] = useState<string | null>(null);
  const [cancellingWatcherKey, setCancellingWatcherKey] = useState<string | null>(null);

  const requestKey = `${envKey}|${hostFilter}|${harnessFilter}|${windowDays}|${reloadTick}`;
  const [loadedRequestKey, setLoadedRequestKey] = useState<string | null>(null);
  const [cerno, setCerno] = useState<CernoStatsPayload | null>(null);
  const [mergedSourceCount, setMergedSourceCount] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const loading = environmentIds.length > 0 && loadedRequestKey !== requestKey;

  const allEnvJobs = useSharedJobsForEnvironments(environmentIds);
  const liveWatchers = allEnvJobs.filter(
    ({ job }) =>
      job.id.startsWith("cerno:") ||
      (job.cerno !== undefined &&
        (job.state === "running" ||
          job.state === "queued" ||
          job.state === "waiting" ||
          job.state === "cancelling")),
  );
  const watcherKeyOf = (entry: EnvScopedJob) => `${entry.environmentId}\0${entry.job.id}`;
  const selectedWatcher = selectedWatcherKey
    ? (liveWatchers.find((entry) => watcherKeyOf(entry) === selectedWatcherKey) ?? null)
    : null;
  const nowMs = useNowSecond(liveWatchers.length > 0 || selectedWatcher !== null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- queries all cerno-enabled environments in parallel and merges their telemetry payloads
  useEffect(() => {
    const rawCandidates = envKey ? (envKey.split("\0") as EnvironmentId[]) : [];
    if (rawCandidates.length === 0) return;
    const filtered = rawCandidates.filter((id) => readCachedCapabilities(id)?.unsupported !== true);
    const candidates = filtered.length > 0 ? filtered : rawCandidates;

    const controller = new AbortController();
    const query: Record<string, string> = {
      days: String(windowDays),
      ...(hostFilter !== "all" ? { host: hostFilter } : {}),
      ...(harnessFilter !== "all" ? { harness: harnessFilter } : {}),
      ...(reloadTick > 0 ? { _r: String(reloadTick) } : {}),
    };

    void Promise.all(
      candidates.map((envId) =>
        fetchDevtoolsJson<CernoStatsPayload>(envId, "/stats/cerno", {
          query,
          signal: controller.signal,
        }),
      ),
    ).then((results) => {
      if (controller.signal.aborted) return;
      const payloads: CernoStatsPayload[] = [];
      let firstError: string | null = null;
      for (const res of results) {
        if (res.ok && res.data) {
          payloads.push(res.data);
        } else if (firstError === null && res.error) {
          firstError = res.error;
        }
      }
      setLoadedRequestKey(requestKey);
      if (payloads.length > 0) {
        setCerno(mergeCernoStatsPayloads(payloads));
        setMergedSourceCount(payloads.length);
        setError(null);
      } else {
        setCerno(null);
        setMergedSourceCount(0);
        setError(firstError ?? "");
      }
    });
    return () => controller.abort();
  }, [envKey, hostFilter, harnessFilter, windowDays, reloadTick, requestKey]);

  if (environmentIds.length === 0) {
    return (
      <div
        data-devtools-surface=""
        className="rounded-xl border border-dashed border-border bg-card/75 p-8 text-center text-xs text-muted-foreground"
      >
        <T>Enable Cerno on a connected environment to inspect stream findings and live watchers.</T>
      </div>
    );
  }

  const hostOptions = Array.from(new Set(cerno?.facets.hosts ?? []))
    .filter(Boolean)
    .toSorted();
  const harnessOptions = Array.from(new Set(cerno?.facets.harnesses ?? []))
    .filter(Boolean)
    .toSorted();

  const filteredFindings = (cerno?.recentFindings ?? []).filter((f) => {
    if (outcomeFilter === "PASS") return f.finalOutcome === "PASS";
    if (outcomeFilter === "FAIL") return f.finalOutcome === "FAIL";
    if (outcomeFilter === "disagreement") return f.disagreement;
    return true;
  });

  const handleOpenThread = (envId: EnvironmentId, threadId: string) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: envId, threadId },
    });
  };

  const handleCancelJob = (watcher: EnvScopedJob) => {
    const key = watcherKeyOf(watcher);
    setCancellingWatcherKey(key);
    void cancelTrackedJob(watcher.environmentId, watcher.job.id)
      .then((res) => {
        if (!res.ok) {
          toastManager.add({
            type: "error",
            title: res.error ?? gt`Could not cancel watcher`,
          });
        }
      })
      .finally(() => {
        setCancellingWatcherKey(null);
      });
  };

  const handleRefreshAll = () => {
    setReloadTick((tick) => tick + 1);
    for (const envId of environmentIds) {
      void refreshSharedJobs(envId);
    }
  };

  const totals = cerno?.totals ?? null;
  const passPct = totals && totals.captures > 0 ? (100 * totals.pass) / totals.captures : 0;

  return (
    <div data-devtools-surface="" className="@container/cerno space-y-4">
      <CernoLiveWatchersSection
        watchers={liveWatchers}
        selectedWatcher={selectedWatcher}
        nowMs={nowMs}
        loading={loading}
        cancelling={
          selectedWatcher !== null && cancellingWatcherKey === watcherKeyOf(selectedWatcher)
        }
        onRefresh={handleRefreshAll}
        onSelect={setSelectedWatcherKey}
        onCancel={handleCancelJob}
        onOpenThread={handleOpenThread}
      />

      {error ? (
        <DevtoolsStateBanner
          status="error"
          title={gt`Could not load Cerno findings`}
          detail={error}
        />
      ) : null}

      {totals ? (
        <div
          className={`${SURFACE} grid grid-cols-2 *:border-border/75 [&>*:nth-child(even)]:border-l [&>*:nth-child(n+3)]:border-t @xl/cerno:grid-cols-4 @xl/cerno:[&>*:nth-child(n+2)]:border-l @xl/cerno:[&>*:nth-child(n+3)]:border-t-0`}
        >
          <CernoKpi
            detail={
              totals.captures > 0 ? (
                <>
                  <div
                    aria-hidden
                    className="flex h-1.5 gap-px overflow-hidden rounded-full bg-muted/80 dark:bg-code"
                  >
                    <span
                      className="h-full bg-linear-to-r from-success/60 to-success"
                      style={{ width: `${passPct}%` }}
                    />
                    <span className="h-full flex-1 bg-destructive/70" />
                  </div>
                  <div className="font-mono text-3xs text-muted-foreground tabular-nums">
                    {gt`${{ pass: totals.pass }} pass · ${{ fail: totals.fail }} fail`}
                  </div>
                </>
              ) : null
            }
          >
            <T>
              <span className={`${KPI_FIGURE} text-foreground`}>
                <Var>{totals.captures}</Var>
              </span>{" "}
              <span className={KPI_LABEL}>captures</span>
            </T>
          </CernoKpi>
          <CernoKpi>
            <T>
              <span
                className={`${KPI_FIGURE} ${totals.alerts > 0 ? "text-warning-foreground" : "text-foreground"}`}
              >
                <Var>{totals.alerts}</Var>
              </span>{" "}
              <span className={KPI_LABEL}>alerts</span>
            </T>
          </CernoKpi>
          <CernoKpi>
            <T>
              <span
                className={`${KPI_FIGURE} ${totals.disagreements > 0 ? "text-destructive-foreground" : "text-foreground"}`}
              >
                <Var>{totals.disagreements}</Var>
              </span>{" "}
              <span className={KPI_LABEL}>disagreements</span>
            </T>
          </CernoKpi>
          <CernoKpi>
            <T>
              <span className={`${KPI_FIGURE} text-foreground`}>
                <Var>{formatBinaryBytes(totals.streamBytes) || "0"}</Var>
              </span>{" "}
              <span className={KPI_LABEL}>stream volume</span>
            </T>
          </CernoKpi>
        </div>
      ) : null}

      <CernoFindingsTables
        cerno={cerno}
        mergedSourceCount={mergedSourceCount}
        hostFilter={hostFilter}
        harnessFilter={harnessFilter}
        outcomeFilter={outcomeFilter}
        hostOptions={hostOptions}
        harnessOptions={harnessOptions}
        filteredFindings={filteredFindings}
        timestampFormat={timestampFormat}
        onHostFilterChange={setHostFilter}
        onHarnessFilterChange={setHarnessFilter}
        onOutcomeFilterChange={setOutcomeFilter}
      />
    </div>
  );
}

export function CernoFindingsPanel(props: {
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly windowDays: number;
}) {
  return (
    <DevtoolsErrorBoundary
      panelName="Cerno Findings"
      resetKeys={[props.environmentIds.join("\0"), props.windowDays]}
    >
      <CernoFindingsPanelInner {...props} />
    </DevtoolsErrorBoundary>
  );
}
