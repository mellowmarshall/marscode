/** Status, offline telemetry, host problem, and storage report banners for Fleet Console. */
import { useState } from "react";
import type { EnvironmentId } from "@t3tools/contracts";
import { T, Var, useGT } from "gt-react";
import {
  AlertTriangleIcon,
  CpuIcon,
  Maximize2Icon,
  RefreshCwIcon,
  WrenchIcon,
  XIcon,
} from "lucide-react";

import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { formatBinaryBytes } from "../lib/formatBytes";
import { aggregateFleetAlerts, isAlertFiring, type MergedFleetHost } from "./devdeckTypes";
import { DevtoolsStateBanner } from "./DevtoolsStateBanner";
import type { DevtoolsResourceStatus } from "./devtoolsState";
import { refreshSharedDevdeck } from "./devtoolsStreams";
import {
  formatJobElapsed,
  isJobLive,
  jobKindLabel,
  jobStateBadgeVariant,
  type JobSummary,
} from "./jobs/jobTypes";

export interface FleetStorageBannerData {
  readonly hostName: string;
  readonly sourceLabel: string;
  readonly mounts: ReadonlyArray<{
    readonly mount: string;
    readonly usedPct: number;
    readonly availBytes?: number;
  }>;
}

export function FleetOfflineBanner({
  environmentId,
  devdeckStatus,
  devdeckError,
}: {
  readonly environmentId: EnvironmentId;
  readonly devdeckStatus?: Exclude<DevtoolsResourceStatus, "ready"> | undefined;
  readonly devdeckError: string | null;
}) {
  const [retrying, setRetrying] = useState(false);

  const handleRetry = async () => {
    setRetrying(true);
    await refreshSharedDevdeck(environmentId);
    setRetrying(false);
  };

  const resolvedStatus: Exclude<DevtoolsResourceStatus, "ready"> =
    devdeckStatus ?? (devdeckError ? "offline" : "connecting");

  return (
    <DevtoolsStateBanner
      testId="fleet-telemetry-offline"
      status={resolvedStatus}
      title={devdeckError ? devdeckError : <T>Waiting for fleet host telemetry…</T>}
      onRetry={() => void handleRetry()}
      retrying={retrying}
    />
  );
}

export function FleetOfflineJobsFallback({
  hostJobs,
  nowMs,
  onInspectJob,
}: {
  readonly hostJobs: ReadonlyArray<JobSummary>;
  readonly nowMs: number;
  readonly onInspectJob: (jobId: string) => void;
}) {
  const gt = useGT();
  const sortedJobs = hostJobs
    .toSorted((a, b) => {
      const la = isJobLive(a) ? 0 : 1;
      const lb = isJobLive(b) ? 0 : 1;
      if (la !== lb) return la - lb;
      return Date.parse(b.timing.startedAt) - Date.parse(a.timing.startedAt);
    })
    .slice(0, 12);

  if (sortedJobs.length === 0) return null;

  return (
    <section className="overflow-hidden rounded-xl border border-border bg-card shadow-xs inset-shadow-2xs inset-shadow-foreground/8">
      <div className="flex items-center justify-between gap-2 border-b border-border/75 px-3 py-2 text-xs font-semibold tracking-tight text-foreground">
        <div className="flex items-center gap-2">
          <CpuIcon className="size-3.5 text-muted-foreground" />
          <T>Tracked Background Jobs</T>
          <Badge size="sm" variant="secondary">
            <Var>{sortedJobs.filter(isJobLive).length}</Var>
          </Badge>
        </div>
      </div>
      <div className="divide-y divide-border/75">
        {sortedJobs.map((job) => {
          const elapsed = formatJobElapsed(job.timing, nowMs);
          return (
            <div
              key={job.id}
              className="flex items-center justify-between gap-2 px-3 py-2 text-xs transition-colors duration-150 hover:bg-muted/30"
            >
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge size="sm" variant="outline">
                    {jobKindLabel(job.kind)}
                  </Badge>
                  <Badge size="sm" variant={jobStateBadgeVariant(job.state)}>
                    {job.phaseLabel}
                  </Badge>
                  <Badge size="sm" variant="secondary">
                    {job.binding.host}
                  </Badge>
                  <span className="truncate font-medium text-foreground">{job.title}</span>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {elapsed ? (
                  <span className="font-mono text-3xs text-muted-foreground tabular-nums">
                    {elapsed}
                  </span>
                ) : null}
                <Button
                  size="xs"
                  variant="ghost"
                  aria-label={gt`Inspect job`}
                  onClick={() => onInspectJob(job.id)}
                >
                  <Maximize2Icon className="size-3" />
                </Button>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

export function FleetHostProblemBanner({
  host,
  busyKeys,
  onProvisionHost,
  onCheckHosts,
}: {
  readonly host: MergedFleetHost;
  readonly busyKeys: ReadonlySet<string>;
  readonly onProvisionHost: (host: MergedFleetHost) => void;
  readonly onCheckHosts: () => void;
}) {
  if (!host.problem) return null;
  const isBad = host.problem.tone === "bad";
  return (
    <div
      data-testid="host-problem-banner"
      className={
        isBad
          ? "flex shrink-0 flex-wrap items-start justify-between gap-3 rounded-xl border border-destructive/40 bg-destructive/12 p-3 text-xs inset-shadow-2xs inset-shadow-foreground/8 dark:bg-destructive/20"
          : "flex shrink-0 flex-wrap items-start justify-between gap-3 rounded-xl border border-warning/40 bg-warning/12 p-3 text-xs inset-shadow-2xs inset-shadow-foreground/8 dark:bg-warning/20"
      }
    >
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex items-center gap-2">
          <AlertTriangleIcon
            className={isBad ? "size-4 shrink-0 text-destructive" : "size-4 shrink-0 text-warning"}
          />
          <Badge size="sm" variant={isBad ? "destructive" : "warning"}>
            {host.problem.label}
          </Badge>
          <span className="font-semibold text-foreground">{host.shortName}</span>
        </div>
        <ul className="space-y-0.5 pl-6 font-mono text-2xs text-foreground/85">
          {host.problem.details.map((detail) => (
            <li key={detail}>{detail}</li>
          ))}
        </ul>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {host.probeHostName && host.problem.kind !== "offline" ? (
          <Button
            size="xs"
            variant="outline"
            disabled={busyKeys.has(`provision:${host.probeHostName}`)}
            onClick={() => onProvisionHost(host)}
          >
            <WrenchIcon className="mr-1 size-3" />
            <T>Provision host</T>
          </Button>
        ) : null}
        <Button
          size="xs"
          variant="outline"
          disabled={busyKeys.has("hosts-check")}
          onClick={onCheckHosts}
        >
          <RefreshCwIcon className="mr-1 size-3" />
          <T>Check hosts</T>
        </Button>
      </div>
    </div>
  );
}

export function FleetHostAlertsBanner({ host }: { readonly host: MergedFleetHost }) {
  const gt = useGT();
  const firing = aggregateFleetAlerts([host]).filter((entry) => isAlertFiring(entry.alert.state));
  if (firing.length === 0) return null;
  return (
    <div
      data-testid="host-alerts-banner"
      className="flex shrink-0 flex-col gap-1 rounded-xl border border-warning/40 bg-warning/12 p-3 text-xs inset-shadow-2xs inset-shadow-foreground/8 dark:bg-warning/20"
    >
      <div className="flex items-center gap-2">
        <AlertTriangleIcon className="size-4 shrink-0 text-warning" />
        <Badge size="sm" variant="warning">
          {gt`Alerts`}
        </Badge>
        <span className="font-semibold text-foreground">{host.shortName}</span>
      </div>
      <ul className="space-y-0.5 pl-6 font-mono text-2xs text-foreground/85">
        {firing.map((entry) => (
          <li key={entry.key}>
            <span className="font-semibold">{entry.alert.name}</span>
            {entry.alert.detail ? `: ${entry.alert.detail}` : ""}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function FleetStorageReportBanner({
  report,
  onClose,
}: {
  readonly report: FleetStorageBannerData;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  return (
    <div className="shrink-0 space-y-2 rounded-xl border border-border bg-card px-3 py-2.5 text-xs shadow-xs inset-shadow-2xs inset-shadow-foreground/8">
      <div className="flex items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold tracking-tight text-foreground">
            <T>
              Storage report: <Var>{report.hostName}</Var>
            </T>
          </span>
          <span className="rounded-full bg-muted/50 px-2 py-0.5 text-3xs text-muted-foreground">
            {report.sourceLabel}
          </span>
        </div>
        <Button size="xs" variant="ghost" aria-label={gt`Close storage report`} onClick={onClose}>
          <XIcon className="size-3.5" />
        </Button>
      </div>
      <div className="flex flex-wrap gap-x-5 gap-y-1.5 font-mono text-2xs tabular-nums">
        {report.mounts.map((m) => (
          <span key={m.mount} className="inline-flex items-baseline gap-1.5">
            <span className="font-medium text-foreground">{m.mount}</span>
            <span
              className={
                m.usedPct >= 95
                  ? "font-semibold text-destructive-foreground"
                  : m.usedPct >= 80
                    ? "font-semibold text-warning-foreground"
                    : "font-semibold text-foreground/85"
              }
            >
              {`${m.usedPct.toFixed(1)}%`}
            </span>
            <span className="text-muted-foreground">
              {gt`${{ free: formatBinaryBytes(m.availBytes) }} free`}
            </span>
          </span>
        ))}
      </div>
    </div>
  );
}
