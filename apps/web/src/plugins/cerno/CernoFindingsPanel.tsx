import { useEffect, useState, type ReactNode } from "react";
import type { EnvironmentId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, Var, useGT } from "gt-react";
import { SearchXIcon, ShieldAlertIcon } from "lucide-react";

import { Badge } from "../../components/ui/badge";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import "../../devtools/devtoolsSurface.css";
import { fetchDevtoolsJson } from "../../devtools/devtoolsClient";
import type { CernoStatsPayload } from "../../devtools/devtoolsReviewStatsTypes";
import { DevtoolsErrorBoundary } from "../../devtools/DevtoolsErrorBoundary";
import { DevtoolsStateBanner } from "../../devtools/DevtoolsStateBanner";
import { readCachedCapabilities } from "../../devtools/devtoolsStreams";
import { useSharedJobs } from "../../devtools/jobs/jobsStore";
import { type JobSummary } from "../../devtools/jobs/jobTypes";
import { mergeCernoStatsPayloads } from "../../devtools/usageReviewsMerge";
import { useNowSecond } from "../../hooks/useNowSecond";
import { useClientSettings } from "../../hooks/useSettings";
import { formatBinaryBytes } from "../../lib/formatBytes";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import { CernoLiveWatchersSection } from "./CernoLiveWatchersSection";

type OutcomeFilter = "all" | "PASS" | "FAIL" | "disagreement";

const SURFACE =
  "overflow-hidden rounded-xl border border-border bg-card shadow-xs inset-shadow-2xs inset-shadow-foreground/8";
const TABLE_HEAD =
  "border-y border-border/75 bg-muted/60 text-left font-mono text-3xs tracking-wider uppercase text-muted-foreground dark:bg-code";
const QUIET = "text-muted-foreground/40";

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
  const primaryEnvId = environmentIds[0] ?? null;

  const [hostFilter, setHostFilter] = useState<string>("all");
  const [harnessFilter, setHarnessFilter] = useState<string>("all");
  const [outcomeFilter, setOutcomeFilter] = useState<OutcomeFilter>("all");
  const [reloadTick, setReloadTick] = useState(0);
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [cancellingJobId, setCancellingJobId] = useState<string | null>(null);

  const requestKey = `${envKey}|${hostFilter}|${harnessFilter}|${windowDays}|${reloadTick}`;
  const [loadedRequestKey, setLoadedRequestKey] = useState<string | null>(null);
  const [cerno, setCerno] = useState<CernoStatsPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const loading = environmentIds.length > 0 && loadedRequestKey !== requestKey;

  const jobsSnap = useSharedJobs(primaryEnvId);
  const liveWatchers = jobsSnap.jobs.filter(
    (job) =>
      job.id.startsWith("cerno:") ||
      (job.cerno !== undefined &&
        (job.state === "running" ||
          job.state === "queued" ||
          job.state === "waiting" ||
          job.state === "cancelling")),
  );
  const selectedJob = selectedJobId
    ? (liveWatchers.find((j) => j.id === selectedJobId) ?? null)
    : null;
  const nowMs = useNowSecond(liveWatchers.length > 0 || selectedJob !== null);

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
        setError(null);
      } else {
        setCerno(null);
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

  const handleOpenThread = (threadId: string) => {
    if (!primaryEnvId) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: primaryEnvId, threadId },
    });
  };

  const handleCancelJob = (job: JobSummary) => {
    if (!primaryEnvId) return;
    setCancellingJobId(job.id);
    void fetchDevtoolsJson<{ readonly ok: boolean }>(
      primaryEnvId,
      `/jobs/${encodeURIComponent(job.id)}/cancel`,
      { method: "POST" },
    ).finally(() => {
      setCancellingJobId(null);
    });
  };

  const totals = cerno?.totals ?? null;
  const passPct = totals && totals.captures > 0 ? (100 * totals.pass) / totals.captures : 0;

  return (
    <div data-devtools-surface="" className="@container/cerno space-y-4">
      <CernoLiveWatchersSection
        environmentId={primaryEnvId}
        watchers={liveWatchers}
        selectedJob={selectedJob}
        nowMs={nowMs}
        loading={loading}
        cancelling={selectedJob !== null && cancellingJobId === selectedJob.id}
        onRefresh={() => setReloadTick((tick) => tick + 1)}
        onSelect={setSelectedJobId}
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

      <section className={SURFACE}>
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
          <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
            <span className="flex size-5 items-center justify-center rounded-md border border-warning/35 bg-warning/14 text-warning-foreground dark:bg-warning/20">
              <ShieldAlertIcon className="size-3" />
            </span>
            <T>Finished Captures</T>
            {cerno?.host ? (
              <Badge size="sm" variant="secondary">
                {cerno.host}
              </Badge>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Select value={hostFilter} onValueChange={(v) => v && setHostFilter(v)}>
              <SelectTrigger className="w-auto min-w-36" size="sm" aria-label={gt`Filter by host`}>
                <SelectValue>{hostFilter === "all" ? gt`All hosts` : hostFilter}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="all">{gt`All hosts`}</SelectItem>
                {hostOptions.map((host) => (
                  <SelectItem key={host} value={host}>
                    {host}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>

            <Select value={harnessFilter} onValueChange={(v) => v && setHarnessFilter(v)}>
              <SelectTrigger
                className="w-auto min-w-36"
                size="sm"
                aria-label={gt`Filter by harness`}
              >
                <SelectValue>
                  {harnessFilter === "all" ? gt`All harnesses` : harnessFilter}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="all">{gt`All harnesses`}</SelectItem>
                {harnessOptions.map((harness) => (
                  <SelectItem key={harness} value={harness}>
                    {harness}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>

            <Select
              value={outcomeFilter}
              onValueChange={(v) => {
                if (v === "all" || v === "PASS" || v === "FAIL" || v === "disagreement") {
                  setOutcomeFilter(v);
                }
              }}
            >
              <SelectTrigger
                className="w-auto min-w-36"
                size="sm"
                aria-label={gt`Filter by outcome`}
              >
                <SelectValue>
                  {outcomeFilter === "all"
                    ? gt`All outcomes`
                    : outcomeFilter === "disagreement"
                      ? gt`Disagreements`
                      : outcomeFilter}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="all">{gt`All outcomes`}</SelectItem>
                <SelectItem value="PASS">{gt`PASS`}</SelectItem>
                <SelectItem value="FAIL">{gt`FAIL`}</SelectItem>
                <SelectItem value="disagreement">{gt`Disagreements`}</SelectItem>
              </SelectPopup>
            </Select>
          </div>
        </div>

        {cerno && !cerno.enabled ? (
          <p className="border-t border-border/50 px-3 py-4 text-xs text-muted-foreground">
            <T>
              No Cerno capture index detected on the selected environment
              (~/.config/cerno/telemetry.json).
            </T>
          </p>
        ) : null}

        {cerno && cerno.byHarness.length > 0 ? (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-xs">
              <thead>
                <tr className={TABLE_HEAD}>
                  <th className="px-3 py-1.5 font-medium">{gt`Harness`}</th>
                  <th className="px-2 py-1.5 text-right font-medium">{gt`Captures`}</th>
                  <th className="px-2 py-1.5 text-right font-medium">{gt`Pass`}</th>
                  <th className="px-2 py-1.5 text-right font-medium">{gt`Fail`}</th>
                  <th className="px-2 py-1.5 text-right font-medium">{gt`Alerts`}</th>
                  <th className="px-2 py-1.5 text-right font-medium">{gt`Disagree`}</th>
                  <th className="px-3 py-1.5 text-right font-medium">{gt`Bytes`}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/75 font-mono tabular-nums">
                {cerno.byHarness.map((row) => (
                  <tr key={row.key} className="transition-colors hover:bg-muted/20">
                    <td className="px-3 py-1.5 font-sans font-medium">{row.key}</td>
                    <td className="px-2 py-1.5 text-right">{row.captures}</td>
                    <td
                      className={`px-2 py-1.5 text-right ${row.pass ? "text-success-foreground" : QUIET}`}
                    >
                      {row.pass}
                    </td>
                    <td
                      className={`px-2 py-1.5 text-right ${row.fail ? "text-destructive-foreground" : QUIET}`}
                    >
                      {row.fail}
                    </td>
                    <td
                      className={`px-2 py-1.5 text-right ${row.alerts ? "text-warning-foreground" : QUIET}`}
                    >
                      {row.alerts}
                    </td>
                    <td
                      className={`px-2 py-1.5 text-right ${row.disagreements ? "text-destructive-foreground" : QUIET}`}
                    >
                      {row.disagreements}
                    </td>
                    <td className="px-3 py-1.5 text-right text-muted-foreground">
                      {formatBinaryBytes(row.streamBytes)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}

        {filteredFindings.length > 0 ? (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-xs">
              <thead>
                <tr className={TABLE_HEAD}>
                  <th className="px-3 py-1.5 font-medium">{gt`Outcome`}</th>
                  <th className="px-2 py-1.5 font-medium">{gt`Host`}</th>
                  <th className="px-2 py-1.5 font-medium">{gt`Harness`}</th>
                  <th className="px-2 py-1.5 font-medium">{gt`Mode`}</th>
                  <th className="px-2 py-1.5 text-right font-medium">{gt`Alerts`}</th>
                  <th className="px-3 py-1.5 text-right font-medium">{gt`Time`}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/75 font-mono text-3xs tabular-nums">
                {filteredFindings.slice(0, 50).map((f) => (
                  <tr key={f.sourceId} className="transition-colors hover:bg-muted/20">
                    <td className="px-3 py-1.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge size="sm" variant={f.finalOutcome === "FAIL" ? "error" : "success"}>
                          {f.finalOutcome}
                        </Badge>
                        {f.disagreement ? (
                          <Badge size="sm" variant="warning">
                            {gt`disagreed (${{ raw: f.rawOutcome }})`}
                          </Badge>
                        ) : null}
                      </div>
                    </td>
                    <td className="px-2 py-1.5 text-muted-foreground">{f.host}</td>
                    <td className="px-2 py-1.5 text-foreground">{f.harness}</td>
                    <td className="px-2 py-1.5 text-muted-foreground">{f.mode}</td>
                    <td
                      className={`px-2 py-1.5 text-right ${f.alerts > 0 ? "text-warning-foreground" : QUIET}`}
                    >
                      {f.alerts > 0 ? f.alerts : "-"}
                    </td>
                    <td className="px-3 py-1.5 text-right text-muted-foreground">
                      {formatDayAwareTimestamp(f.timestampUtc, timestampFormat) || f.timestampUtc}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : cerno?.enabled ? (
          <div className="flex items-center gap-2 border-t border-border/50 px-3 py-4 text-xs text-muted-foreground">
            <SearchXIcon aria-hidden className="size-4 shrink-0 text-muted-foreground/45" />
            <span>
              <T>No recent findings match the current filters.</T>
            </span>
          </div>
        ) : null}
      </section>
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
