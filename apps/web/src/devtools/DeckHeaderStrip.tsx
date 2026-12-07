/**
 * Fleet Console instrument strip: host chips (status, uptime and load on their own full-width line
 * that wraps rather than truncates, CI switch), the selected host's action toolbar, and its
 * telemetry gauges.
 */
import { T, useGT } from "gt-react";
import { BotIcon, FileSearchIcon, RefreshCwIcon } from "lucide-react";

import { Button } from "../components/ui/button";
import type { MergedFleetHost } from "./devdeckTypes";
import { FleetHostCard } from "./FleetHostCard";
import { FleetTelemetryGauges } from "./FleetTelemetryGauges";

export function hostHasGpuTelemetry(host: MergedFleetHost | null): boolean {
  const gpu = host?.telemetry?.gpu;
  if (!gpu) return false;
  return Boolean(
    (typeof gpu.vram_total === "number" && gpu.vram_total > 0) ||
    typeof gpu.busy_pct === "number" ||
    (gpu.busy_hist && gpu.busy_hist.length > 0),
  );
}

export function DeckHeaderStrip({
  hosts,
  selectedHost,
  busyKeys,
  onSelectHost,
  onToggleCi,
  onCheckHosts,
  onRunStorageReport,
  onStartCleanupReview,
}: {
  readonly hosts: ReadonlyArray<MergedFleetHost>;
  readonly selectedHost: MergedFleetHost | null;
  readonly busyKeys: ReadonlySet<string>;
  readonly onSelectHost: (id: string) => void;
  readonly onToggleCi: (host: MergedFleetHost, enabled: boolean) => void;
  readonly onCheckHosts: () => void;
  readonly onRunStorageReport: (host: MergedFleetHost) => void;
  readonly onStartCleanupReview: (host: MergedFleetHost) => void;
}) {
  const gt = useGT();
  const hotDisk = (selectedHost?.telemetry?.disks ?? []).some(
    (d) => d.total && d.total > 0 && (d.used ?? 0) / d.total >= 0.8,
  );

  return (
    <div className="border-b border-border bg-background">
      <div className="px-4 pt-3 pb-2.5">
        <div data-fd="host-grid" role="tablist" aria-label={gt("Fleet machines")}>
          {hosts.map((host) => (
            <FleetHostCard
              key={host.id}
              host={host}
              active={selectedHost?.id === host.id}
              toggling={busyKeys.has(`ci:${host.probeHostName ?? host.id}`)}
              onSelect={() => onSelectHost(host.id)}
              onToggleCi={(enabled) => onToggleCi(host, enabled)}
            />
          ))}
        </div>
      </div>

      {selectedHost ? (
        <div data-fd="gauge-row" className="space-y-2 border-t border-border/75 px-4 pt-2 pb-3">
          <div data-fd="host-bar">
            <div data-fd="host-bar-label">
              <span data-fd="dot" data-s={selectedHost.status === "offline" ? "idle" : "live"} />
              <T>Telemetry</T>
              <span data-fd="host-bar-meta">
                {selectedHost.isLocal
                  ? gt("this machine · {platform}", { platform: selectedHost.platform })
                  : gt("remote · {platform}", { platform: selectedHost.platform })}
              </span>
            </div>
            <div data-fd="host-actions" role="toolbar" aria-label={gt("Host actions")}>
              <Button
                size="xs"
                variant="ghost"
                disabled={busyKeys.has("hosts-check")}
                onClick={onCheckHosts}
              >
                <RefreshCwIcon />
                <T>Check hosts</T>
              </Button>
              <span data-fd="host-actions-sep" aria-hidden />
              <Button
                size="xs"
                variant={hotDisk ? "warning-outline" : "ghost"}
                disabled={busyKeys.has(`storage-report:${selectedHost.id}`)}
                onClick={() => onRunStorageReport(selectedHost)}
              >
                <FileSearchIcon />
                <T>Storage report</T>
              </Button>
              <span data-fd="host-actions-sep" aria-hidden />
              <Button
                size="xs"
                variant="ghost"
                disabled={busyKeys.has(`storage-review:${selectedHost.id}`)}
                onClick={() => onStartCleanupReview(selectedHost)}
              >
                <BotIcon />
                <T>Agent cleanup review</T>
              </Button>
            </div>
          </div>
          <FleetTelemetryGauges host={selectedHost} hasGpu={hostHasGpuTelemetry(selectedHost)} />
        </div>
      ) : null}
    </div>
  );
}
