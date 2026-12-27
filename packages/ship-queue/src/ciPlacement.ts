// oxlint-disable effecttsgo/global-date -- Picks the CI host for a job's install and CI steps through `routeCiJob`.
import * as NodeOS from "node:os";

import {
  expandDataRoot,
  loadCiHostsManifest,
  normalizeArch,
  readCiHostEntries,
  type CiHostEntry,
} from "./ciHosts.ts";
import { readCiHostPreferences } from "./ciHostPreferences.ts";
import {
  routeCiJob,
  type ActiveRouteLease,
  type FleetNodeTelemetrySample,
  type FleetTelemetryProvider,
} from "./ciRouter.ts";
import { serviceToolSpecs } from "./ciServicesPlan.ts";
import { unmatchedExactPins } from "./ciToolPins.ts";
import {
  computeCiWorkerBudget,
  computeLocalCiWorkerBudget,
  type CiWorkerBudget,
} from "./ciWorkerBudget.ts";
import type { ShipDeclaration } from "./declaration.ts";
import { isHostUnderMaintenance } from "./hostMaintenanceLock.ts";
import {
  execOnHost,
  hostProbeFilePath,
  isHostOff,
  probeCiHost,
  readProbeFile,
  type HostExecDeps,
} from "./hostProbe.ts";

export type CiPlacement =
  | {
      readonly kind: "local";
      readonly host: string;
      readonly dataRoot: string;
      readonly ipcFactor?: number | undefined;
      readonly workerBudget?: CiWorkerBudget | undefined;
      readonly note: string;
    }
  | {
      readonly kind: "remote";
      readonly host: CiHostEntry;
      readonly workerBudget?: CiWorkerBudget | undefined;
      readonly note: string;
    }
  /** Hosts that fit exist but are off, on battery, or unsampled: the job waits and retries. */
  | { readonly kind: "wait"; readonly reason: string }
  | { readonly kind: "fail"; readonly reason: string };

export type CiPlacer = (input: {
  readonly jobId: string;
  readonly decl: ShipDeclaration;
  /** The services the job starts (the base's and the branch's): the host needs docker for them. */
  readonly services?: ReadonlyArray<string> | undefined;
  readonly activeLeases: ReadonlyArray<ActiveRouteLease>;
  readonly excludeHosts?: ReadonlyArray<string> | undefined;
}) => Promise<CiPlacement>;

/** Counts unfinished active leases targeting this local host ("local" or manifest `ssh: null` name). */
export function countLocalActiveLeases(
  leases: ReadonlyArray<ActiveRouteLease>,
  localHostName?: string | undefined,
): number {
  const localName =
    localHostName ?? readCiHostEntries().find((h) => h.ssh === null)?.name ?? undefined;
  return leases.filter((l) => !l.ciDone && (l.host === "local" || l.host === localName)).length;
}

/** Default local placement when remote routing is disabled or unconfigured. */
export function localFallbackPlacement(
  readLocalIpc: boolean,
  activeLeases: ReadonlyArray<ActiveRouteLease> = [],
): Extract<CiPlacement, { readonly kind: "local" }> {
  const localEntry = readLocalIpc ? readCiHostEntries().find((h) => h.ssh === null) : undefined;
  return {
    kind: "local",
    host: "local",
    dataRoot: process.env.SHIP_QUEUE_DATA_ROOT?.trim() ?? "",
    ipcFactor: localEntry?.ipc_factor,
    workerBudget: computeLocalCiWorkerBudget(
      countLocalActiveLeases(activeLeases, localEntry?.name),
    ),
    note: "",
  };
}

/** One load sample per host: "LOAD1 CORES BATTERY(0|1)", detecting both Linux sysfs and macOS pmset power. */
export const HOST_LOAD_SH = [
  'l=$(cut -d" " -f1 /proc/loadavg 2>/dev/null); c=$(nproc 2>/dev/null); b=0',
  'if [ -n "$l" ]; then',
  '  ps_root="${SHIP_QUEUE_POWER_SUPPLY_ROOT:-/sys/class/power_supply}"',
  '  ac=0; for s in "$ps_root"/*; do [ -f "$s/type" ] || continue; case "$(cat "$s/type" 2>/dev/null)" in Mains|USB) [ "$(cat "$s/online" 2>/dev/null)" = 1 ] && ac=1 ;; esac; done',
  '  if [ "$ac" = 0 ]; then for s in "$ps_root"/*; do [ -f "$s/type" ] && [ "$(cat "$s/type" 2>/dev/null)" = Battery ] && { [ ! -f "$s/scope" ] || [ "$(cat "$s/scope" 2>/dev/null)" = System ]; } && [ "$(cat "$s/status" 2>/dev/null)" = Discharging ] && { b=1; break; }; done; fi',
  'elif command -v sysctl >/dev/null 2>&1; then l=$(sysctl -n vm.loadavg 2>/dev/null | awk "{print \\$2}"); c=$(sysctl -n hw.ncpu 2>/dev/null); ! command -v pmset >/dev/null 2>&1 || ! pmset -g batt 2>/dev/null | grep -q "Battery Power" || b=1; fi',
  'echo "$l $c $b"',
].join("\n");

/**
 * Telemetry for a worker outside the MarsCode server: one SSH load sample per host, shaped like
 * `NativeFleetService` samples so `routeCiJob` reads both the same way.
 */
export async function sampleHostTelemetry(
  hosts: ReadonlyArray<CiHostEntry>,
  deps?: HostExecDeps,
): Promise<FleetTelemetryProvider> {
  const ts = new Date().toISOString();
  const nodes: Record<string, FleetNodeTelemetrySample> = {};
  await Promise.all(
    hosts.map(async (host) => {
      const res = await execOnHost(host, HOST_LOAD_SH, deps, { timeoutMs: 20_000 }).catch(
        () => null,
      );
      const [load, cores, battery] = (res?.exitCode === 0 ? res.stdout.trim() : "").split(/\s+/);
      const cpus = Number.parseInt(cores ?? "", 10);
      const load1 = Number.parseFloat(load ?? "");
      if (!Number.isInteger(cpus) || cpus < 1 || !Number.isFinite(load1)) return;
      const pct = Math.min(100, Math.max(0, (load1 / cpus) * 100));
      nodes[host.name] = {
        host: { name: host.name, cpus, cpu_pct: pct, cpu_hist: [pct], ts },
        power: battery === "1" ? "battery" : "ac",
      };
    }),
  );
  return { getNodesMap: () => nodes };
}

/**
 * The CLI worker's placer: `ci-hosts.json`, cached host probes, and fresh load samples, routed by
 * `routeCiJob`. With no manifest, CI runs on this host.
 */
export function manifestCiPlacer(options: {
  readonly queueRoot: string;
  readonly manifestPath?: string | undefined;
  readonly telemetry?: FleetTelemetryProvider | undefined;
  readonly deps?: HostExecDeps | undefined;
  readonly t3StateDir?: string | undefined;
  readonly hostWeights?: ReadonlyMap<string, number> | undefined;
}): CiPlacer {
  return async ({ decl, services, activeLeases, excludeHosts }) => {
    const loaded = loadCiHostsManifest({
      overridePath: options.manifestPath,
      homeDir: options.deps?.homeDir,
    });
    const fallbackRoot = process.env.SHIP_QUEUE_DATA_ROOT?.trim() ?? "";
    if (!loaded.ok || !loaded.manifest) {
      return {
        kind: "local",
        host: "local",
        dataRoot: fallbackRoot,
        workerBudget: computeLocalCiWorkerBudget(countLocalActiveLeases(activeLeases)),
        note: `no usable ci-hosts.json (${loaded.errors[0] ?? "not found"}); CI runs on this host`,
      };
    }
    const manifest = loaded.manifest;
    const excluded = excludeHosts?.length ? new Set(excludeHosts) : null;
    const hosts = (
      decl.ciLocalOnly ? manifest.hosts.filter((h) => h.ssh === null) : manifest.hosts
    ).filter((h) => !excluded?.has(h.name));
    const probesByHost: Record<string, Readonly<Record<string, string>> | null> = {};
    const maintHosts: string[] = [];
    const allowedArches = new Set((decl.ciArch ?? []).map(normalizeArch));
    await Promise.all(
      hosts.map(async (host) => {
        const off = isHostOff(options.queueRoot, host.name);
        const maint = !off && isHostUnderMaintenance(options.queueRoot, host.name);
        if (off || maint) {
          const cached = readProbeFile(hostProbeFilePath(options.queueRoot, host.name));
          probesByHost[host.name] = cached;
          if (maint) {
            const arch = normalizeArch(cached?.__arch ?? "");
            if (allowedArches.size === 0 || !arch || allowedArches.has(arch)) {
              maintHosts.push(host.name);
            }
          }
          return;
        }
        probesByHost[host.name] = await probeCiHost({
          queueRoot: options.queueRoot,
          manifest,
          manifestPath: loaded.path ?? undefined,
          catalogFingerprint: loaded.catalogFingerprint,
          catalogMtimeMs: loaded.catalogMtimeMs,
          host,
          deps: options.deps,
        }).catch(() => null);
      }),
    );
    const requiredTools = serviceToolSpecs(decl.ciTools, services ?? decl.ciServices);
    // Exact pins are validated against the full manifest on initial placement; skip during failover
    // so excluding an unreachable host does not falsely fail the job. Wait instead of failing while
    // any compatible host is actively upgrading under maintenance.
    const pins = excluded ? [] : unmatchedExactPins(requiredTools, manifest, probesByHost);
    if (pins.length > 0) {
      if (maintHosts.length > 0) {
        return {
          kind: "wait",
          reason: `ci_hosts_maintenance hosts=${maintHosts.toSorted().join(",")}`,
        };
      }
      return { kind: "fail", reason: pins.join("; ") };
    }
    const telemetry = options.telemetry ?? (await sampleHostTelemetry(hosts, options.deps));
    const hostWeights =
      options.hostWeights ??
      readCiHostPreferences(manifest.hosts, { t3StateDir: options.t3StateDir });
    const routed = routeCiJob({
      queueRoot: options.queueRoot,
      manifest,
      telemetry,
      probesByHost,
      requiredTools,
      requiredArch: decl.ciArch,
      activeLeases,
      nowEpochSec: Math.floor((options.deps?.nowMs?.() ?? Date.now()) / 1000),
      localOnly: decl.ciLocalOnly,
      excludeHosts,
      hostWeights,
    });
    if (routed.kind === "unqualified") return { kind: "fail", reason: routed.reason };
    if (routed.kind !== "routed") return { kind: "wait", reason: routed.reason };
    const host = manifest.hosts.find((h) => h.name === routed.target.host);
    if (!host) return { kind: "fail", reason: `ci_host_unknown host=${routed.target.host}` };
    const workerBudget = computeCiWorkerBudget({
      cores: routed.target.cores,
      busy: routed.target.busy,
      activeJobs: routed.target.activeJobs,
    });
    const note = `ci host ${host.name}: ${routed.target.verdict} (${routed.target.busy}/${routed.target.cores} cores busy, budget ${workerBudget.cores} cores / ${workerBudget.workers} workers)`;
    if (host.ssh === null) {
      return {
        kind: "local",
        host: host.name,
        dataRoot: expandDataRoot(host.data_root, options.deps?.homeDir ?? NodeOS.homedir()),
        ...(host.ipc_factor !== undefined ? { ipcFactor: host.ipc_factor } : {}),
        workerBudget,
        note,
      };
    }
    return { kind: "remote", host, workerBudget, note };
  };
}
