import { useEffect, useState } from "react";
import type { EnvironmentId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import {
  ActivityIcon,
  ArrowUpRightIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  XIcon,
} from "lucide-react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { fetchDevtoolsJson } from "../../devtools/devtoolsClient";
import type { CernoStatsPayload } from "../../devtools/devtoolsReviewStatsTypes";
import { DevtoolsErrorBoundary } from "../../devtools/DevtoolsErrorBoundary";
import { DevtoolsStateBanner } from "../../devtools/DevtoolsStateBanner";
import { readCachedCapabilities } from "../../devtools/devtoolsStreams";
import { useSharedJobs } from "../../devtools/jobs/jobsStore";
import { type JobSummary } from "../../devtools/jobs/jobTypes";
import { ManagedJobInspector } from "../../devtools/jobs/ManagedJobInspector";
import { mergeCernoStatsPayloads } from "../../devtools/usageReviewsMerge";
import { useNowSecond } from "../../hooks/useNowSecond";
import { useClientSettings } from "../../hooks/useSettings";
import { formatBinaryBytes } from "../../lib/formatBytes";
import { formatDayAwareTimestamp } from "../../timestampFormat";

type OutcomeFilter = "all" | "PASS" | "FAIL" | "disagreement";

function cernoBadgeVariant(
  tone: NonNullable<JobSummary["cerno"]>["tone"],
): "success" | "warning" | "error" | "info" | "secondary" {
  switch (tone) {
    case "success":
      return "success";
    case "warning":
      return "warning";
    case "destructive":
      return "error";
    case "info":
      return "info";
    default:
      return "secondary";
  }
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
  const liveWatchers = jobsSnap.jobs.filter((job) => job.id.startsWith("cerno:"));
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
      <div className="py-8 text-center text-xs text-muted-foreground">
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

  return (
    <div className="space-y-6">
      {/* Live Watchers from JobRegistry */}
      <section className="space-y-2.5 rounded-lg border border-border/70 bg-card/40 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
            <ActivityIcon className="size-3.5 text-info-foreground" />
            <T>Live Cerno Watchers</T>
            <Badge size="sm" variant="secondary">
              {liveWatchers.length}
            </Badge>
          </div>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => setReloadTick((tick) => tick + 1)}
            disabled={loading}
          >
            <RefreshCwIcon className={loading ? "size-3 animate-spin" : "size-3"} />
            <T>Refresh</T>
          </Button>
        </div>

        {liveWatchers.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            <T>No active cerno watchers detected on the selected environment.</T>
          </p>
        ) : (
          <div className="divide-y divide-border/50 rounded-md border border-border/60 bg-background/50">
            {liveWatchers.map((job) => {
              const verdict = job.cerno;
              const isSelected = selectedJob?.id === job.id;
              return (
                <div
                  key={job.id}
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                >
                  <button
                    type="button"
                    onClick={() => setSelectedJobId(isSelected ? null : job.id)}
                    className="flex min-w-0 flex-1 flex-wrap items-center gap-2 text-left hover:underline"
                  >
                    <span className="truncate font-medium text-foreground">{job.title}</span>
                    {verdict ? (
                      <Badge size="sm" variant={cernoBadgeVariant(verdict.tone)}>
                        {verdict.label ?? verdict.state}
                      </Badge>
                    ) : null}
                    {verdict?.hangLoop ? (
                      <Badge size="sm" variant="error">
                        {gt("Hang loop")}
                      </Badge>
                    ) : null}
                    {verdict?.needsInput ? (
                      <Badge size="sm" variant="warning">
                        {gt("Waiting for input")}
                      </Badge>
                    ) : null}
                    {verdict?.summary ? (
                      <span className="truncate font-mono text-2xs text-muted-foreground">
                        {verdict.summary}
                      </span>
                    ) : null}
                  </button>
                  {job.binding.threadId ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => handleOpenThread(job.binding.threadId!)}
                    >
                      <T>Thread</T>
                      <ArrowUpRightIcon className="size-3" />
                    </Button>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}

        {selectedJob && primaryEnvId ? (
          <div className="rounded-md border border-border/70 bg-background p-3">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-medium text-foreground">{selectedJob.title}</span>
              <Button
                size="xs"
                variant="ghost"
                aria-label={gt("Close inspector")}
                onClick={() => setSelectedJobId(null)}
              >
                <XIcon className="size-3.5" />
              </Button>
            </div>
            <ManagedJobInspector
              environmentId={primaryEnvId}
              job={selectedJob}
              nowMs={nowMs}
              localHost={null}
              hosts={[]}
              cancelling={cancellingJobId === selectedJob.id}
              onCancel={() => handleCancelJob(selectedJob)}
              onOpenThread={handleOpenThread}
            />
          </div>
        ) : null}
      </section>

      {error ? (
        <DevtoolsStateBanner
          status="error"
          title={gt("Could not load Cerno findings")}
          detail={error}
        />
      ) : null}

      {/* Finished Captures & Recent Findings */}
      <section className="space-y-3 rounded-lg border border-border/70 bg-card/40 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
            <ShieldAlertIcon className="size-3.5 text-warning" />
            <T>Finished Captures</T>
            {cerno?.host ? (
              <Badge size="sm" variant="secondary">
                {cerno.host}
              </Badge>
            ) : null}
          </div>
          {cerno ? (
            <div className="flex flex-wrap items-center gap-3 font-mono text-2xs text-muted-foreground tabular-nums">
              <span>{gt("{n} captures", { n: cerno.totals.captures })}</span>
              <span className="text-warning">{gt("{n} alerts", { n: cerno.totals.alerts })}</span>
              <span className="text-destructive">
                {gt("{n} disagreements", { n: cerno.totals.disagreements })}
              </span>
              <span>{formatBinaryBytes(cerno.totals.streamBytes)}</span>
            </div>
          ) : null}
        </div>

        {/* Filters for Host, Harness, and Outcome */}
        <div className="flex flex-wrap items-center gap-2">
          <Select value={hostFilter} onValueChange={(v) => v && setHostFilter(v)}>
            <SelectTrigger className="w-40" size="sm" aria-label={gt("Filter by host")}>
              <SelectValue>{hostFilter === "all" ? gt("All hosts") : hostFilter}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="all">{gt("All hosts")}</SelectItem>
              {hostOptions.map((host) => (
                <SelectItem key={host} value={host}>
                  {host}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>

          <Select value={harnessFilter} onValueChange={(v) => v && setHarnessFilter(v)}>
            <SelectTrigger className="w-40" size="sm" aria-label={gt("Filter by harness")}>
              <SelectValue>
                {harnessFilter === "all" ? gt("All harnesses") : harnessFilter}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="all">{gt("All harnesses")}</SelectItem>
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
            <SelectTrigger className="w-40" size="sm" aria-label={gt("Filter by outcome")}>
              <SelectValue>
                {outcomeFilter === "all"
                  ? gt("All outcomes")
                  : outcomeFilter === "disagreement"
                    ? gt("Disagreements")
                    : outcomeFilter}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="all">{gt("All outcomes")}</SelectItem>
              <SelectItem value="PASS">{gt("PASS")}</SelectItem>
              <SelectItem value="FAIL">{gt("FAIL")}</SelectItem>
              <SelectItem value="disagreement">{gt("Disagreements")}</SelectItem>
            </SelectPopup>
          </Select>
        </div>

        {cerno && !cerno.enabled ? (
          <p className="text-xs text-muted-foreground">
            <T>
              No Cerno capture index detected on the selected environment
              (~/.config/cerno/telemetry.json).
            </T>
          </p>
        ) : null}

        {cerno && cerno.byHarness.length > 0 ? (
          <div className="overflow-x-auto rounded-md border border-border/60">
            <table className="w-full border-collapse text-xs">
              <thead>
                <tr className="border-b border-border/60 bg-muted/15 text-left font-mono text-3xs uppercase text-muted-foreground">
                  <th className="px-3 py-1.5">{gt("Harness")}</th>
                  <th className="px-2 py-1.5 text-right">{gt("Captures")}</th>
                  <th className="px-2 py-1.5 text-right">{gt("Pass")}</th>
                  <th className="px-2 py-1.5 text-right">{gt("Fail")}</th>
                  <th className="px-2 py-1.5 text-right">{gt("Alerts")}</th>
                  <th className="px-2 py-1.5 text-right">{gt("Disagree")}</th>
                  <th className="px-3 py-1.5 text-right">{gt("Bytes")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/50 font-mono tabular-nums">
                {cerno.byHarness.map((row) => (
                  <tr key={row.key} className="hover:bg-muted/20">
                    <td className="px-3 py-1.5 font-sans font-medium">{row.key}</td>
                    <td className="px-2 py-1.5 text-right">{row.captures}</td>
                    <td className="px-2 py-1.5 text-right text-success">{row.pass}</td>
                    <td className="px-2 py-1.5 text-right text-destructive">{row.fail}</td>
                    <td className="px-2 py-1.5 text-right text-warning">{row.alerts}</td>
                    <td className="px-2 py-1.5 text-right text-destructive">{row.disagreements}</td>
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
          <div className="overflow-x-auto rounded-md border border-border/60 bg-background/50">
            <table className="w-full border-collapse text-xs">
              <thead>
                <tr className="border-b border-border/60 bg-muted/15 text-left font-mono text-3xs uppercase text-muted-foreground">
                  <th className="px-3 py-1.5">{gt("Outcome")}</th>
                  <th className="px-2 py-1.5">{gt("Host")}</th>
                  <th className="px-2 py-1.5">{gt("Harness")}</th>
                  <th className="px-2 py-1.5">{gt("Mode")}</th>
                  <th className="px-2 py-1.5 text-right">{gt("Alerts")}</th>
                  <th className="px-3 py-1.5 text-right">{gt("Time")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/50 font-mono text-3xs tabular-nums">
                {filteredFindings.slice(0, 50).map((f) => (
                  <tr key={f.sourceId} className="hover:bg-muted/20">
                    <td className="px-3 py-1.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge size="sm" variant={f.finalOutcome === "FAIL" ? "error" : "outline"}>
                          {f.finalOutcome}
                        </Badge>
                        {f.disagreement ? (
                          <Badge size="sm" variant="warning">
                            {gt("disagreed ({raw})", { raw: f.rawOutcome })}
                          </Badge>
                        ) : null}
                      </div>
                    </td>
                    <td className="px-2 py-1.5 text-muted-foreground">{f.host}</td>
                    <td className="px-2 py-1.5 text-foreground">{f.harness}</td>
                    <td className="px-2 py-1.5 text-muted-foreground">{f.mode}</td>
                    <td className="px-2 py-1.5 text-right text-warning">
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
          <p className="text-xs text-muted-foreground">
            <T>No recent findings match the current filters.</T>
          </p>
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
