/** One Fleet Console host chip: status dot, name, uptime and load, inline stats, and the CI switch. */
import { useGT } from "gt-react";

import { cn } from "~/lib/utils";
import type { MergedFleetHost } from "./devdeckTypes";

type StatTone = "warn" | "bad" | undefined;

function formatUptimeShort(seconds: number | undefined): string {
  if (!seconds || !Number.isFinite(seconds) || seconds < 60) return "";
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  if (days > 0) return `${days}d ${hours}h`;
  const mins = Math.floor((seconds % 3_600) / 60);
  return hours > 0 ? `${hours}h ${mins}m` : `${mins}m`;
}

function statTone(pct: number | null, warnAt: number): StatTone {
  if (pct === null) return undefined;
  if (pct >= 95) return "bad";
  return pct >= warnAt ? "warn" : undefined;
}

export function FleetHostCard({
  host,
  active,
  toggling,
  onSelect,
  onToggleCi,
}: {
  readonly host: MergedFleetHost;
  readonly active: boolean;
  readonly toggling: boolean;
  readonly onSelect: () => void;
  readonly onToggleCi: (enabled: boolean) => void;
}) {
  const gt = useGT();
  const tel = host.telemetry;
  const up = formatUptimeShort(tel?.uptime_s);
  const load = typeof tel?.load1 === "number" && Number.isFinite(tel.load1) ? tel.load1 : null;
  const loadHot = load !== null && tel?.cpus ? load > tel.cpus : false;
  const dotState =
    host.status === "offline" ? "offline" : host.problem !== null ? "degraded" : "up";
  const ciEnabled = !host.ciOff;
  const canToggleCi = Boolean(host.probeHostName);
  const hasRight = canToggleCi || Boolean(host.problem);

  const cpuPct =
    typeof tel?.cpu_pct === "number" && Number.isFinite(tel.cpu_pct)
      ? Math.round(tel.cpu_pct)
      : null;
  const memTotal = tel?.mem?.total ?? 0;
  const memPct =
    memTotal > 0 ? Math.min(100, Math.round(((tel?.mem?.used ?? 0) / memTotal) * 100)) : null;
  const hasInlineStats = host.status !== "offline" && (cpuPct !== null || memPct !== null);

  return (
    <div
      role="tab"
      tabIndex={0}
      aria-selected={active}
      data-fd="host-badge"
      data-selected={active}
      data-remote={!host.isLocal}
      data-has-right={hasRight}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect();
        }
      }}
    >
      <div data-fd="host-line">
        <span data-fd="dot" data-s={dotState} />
        <span data-fd="host-name">{host.shortName}</span>
      </div>
      <div data-fd="host-bottom">
        <div data-fd="host-meta">
          {host.status === "offline" ? (
            <span>{gt("offline")}</span>
          ) : (
            <>
              {up ? <span>{`up ${up}`}</span> : null}
              {up && load !== null ? <span aria-hidden>{"·"}</span> : null}
              {load !== null ? (
                <span>
                  {`${gt("load")} `}
                  <b data-warn={loadHot}>{load.toFixed(2)}</b>
                </span>
              ) : !up ? (
                <span>{host.platform}</span>
              ) : null}
            </>
          )}
        </div>
        {hasInlineStats ? (
          <div data-fd="host-stats">
            {cpuPct !== null ? (
              <span>
                {`${gt("CPU")} `}
                <b data-tone={statTone(cpuPct, 85)}>{`${cpuPct}%`}</b>
              </span>
            ) : null}
            {memPct !== null ? (
              <span>
                {`${gt("Mem")} `}
                <b data-tone={statTone(memPct, 80)}>{`${memPct}%`}</b>
              </span>
            ) : null}
          </div>
        ) : null}
      </div>

      {hasRight ? (
        <div data-fd="host-right">
          {host.problem ? (
            <span data-fd="host-tag" data-tone={host.problem.tone}>
              {host.problem.label}
            </span>
          ) : null}
          {canToggleCi ? (
            <button
              type="button"
              role="switch"
              aria-checked={ciEnabled}
              aria-label={
                ciEnabled
                  ? gt("Disable CI on {host}", { host: host.shortName })
                  : gt("Enable CI on {host}", { host: host.shortName })
              }
              disabled={toggling}
              className={cn(
                "inline-flex h-5.5 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border px-2 font-mono text-2xs font-semibold leading-none outline-none transition-[background-color,border-color,color,box-shadow] duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:cursor-default disabled:opacity-60",
                ciEnabled
                  ? "border-success/40 bg-success/16 text-success-foreground hover:border-success/60 hover:bg-success/24 dark:bg-success/22"
                  : "border-border bg-muted/60 text-muted-foreground hover:border-border hover:bg-muted/80 hover:text-foreground dark:bg-code",
              )}
              onClick={(e) => {
                e.stopPropagation();
                onToggleCi(!ciEnabled);
              }}
            >
              <span
                aria-hidden
                className={
                  ciEnabled
                    ? "size-1.5 rounded-full bg-success ring-2 ring-success/22"
                    : "size-1.5 rounded-full border border-muted-foreground/60"
                }
              />
              <span>{ciEnabled ? gt("CI on") : gt("CI off")}</span>
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
