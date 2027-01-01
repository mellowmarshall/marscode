// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Picks the CI host for a job's install and CI steps through `routeCiJob`.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

import {
  expandDataRoot,
  isLocalCiHost,
  loadCiHostsManifest,
  normalizeArch,
  readCiHostEntries,
  validateCiHostsManifest,
  type CiHostEntry,
  type CiHostsManifest,
} from "./ciHosts.ts";
import { applyToolCatalog, resolveLiveToolCatalog } from "./ciHostsCatalog.ts";
import { readCiHostPreferences } from "./ciHostPreferences.ts";
import {
  buildPeerLinkHostOverlay,
  discoverPeerLinkCiHosts,
  type PeerLinkCiDiscoverer,
} from "./ciPeerDiscovery.ts";
import { findFasterHostToWaitFor } from "./ciRouteRank.ts";
import {
  routeCiJob,
  type ActiveRouteLease,
  type FleetNodeTelemetrySample,
  type FleetTelemetryProvider,
} from "./ciRouter.ts";
import { serviceToolSpecs } from "./ciServicesPlan.ts";
import { unmatchedExactPins } from "./ciToolPins.ts";
import { effectiveRequiredArches } from "./ciToolVersion.ts";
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
  /** Time already spent waiting for a CI host on the current tip (bounds contention wait). */
  readonly waitElapsedMs?: number | undefined;
}) => Promise<CiPlacement>;

/** Counts unfinished active leases targeting this local host ("local" or manifest `ssh: null` name). */
export function countLocalActiveLeases(
  leases: ReadonlyArray<ActiveRouteLease>,
  localHostName?: string | undefined,
): number {
  const localName = localHostName ?? readCiHostEntries().find(isLocalCiHost)?.name ?? undefined;
  return leases.filter((l) => !l.ciDone && (l.host === "local" || l.host === localName)).length;
}

/** Default local placement when remote routing is disabled or unconfigured. */
export function localFallbackPlacement(
  readLocalIpc: boolean,
  activeLeases: ReadonlyArray<ActiveRouteLease> = [],
): Extract<CiPlacement, { readonly kind: "local" }> {
  const localEntry = readLocalIpc ? readCiHostEntries().find(isLocalCiHost) : undefined;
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

/** One load sample per host: "BUSY_CORES CORES BATTERY(0|1)", preferring real-time Linux /proc/stat over 1m loadavg. */
export const HOST_LOAD_SH = [
  'l=$(cut -d" " -f1 /proc/loadavg 2>/dev/null); c=$(nproc 2>/dev/null); b=0',
  'if [ -n "$l" ]; then',
  '  if [ -r /proc/stat ] && [ -n "$c" ]; then',
  "    set -- $(head -n1 /proc/stat 2>/dev/null); t1=$((${2:-0}+${3:-0}+${4:-0}+${5:-0}+${6:-0}+${7:-0}+${8:-0})); i1=$((${5:-0}+${6:-0}))",
  "    sleep 0.2 2>/dev/null || true",
  "    set -- $(head -n1 /proc/stat 2>/dev/null); t2=$((${2:-0}+${3:-0}+${4:-0}+${5:-0}+${6:-0}+${7:-0}+${8:-0})); i2=$((${5:-0}+${6:-0}))",
  "    dt=$((t2-t1)); di=$((i2-i1))",
  '    if [ "$dt" -gt 0 ]; then l=$(awk -v dt="$dt" -v di="$di" -v c="$c" \'BEGIN{u=dt-di;if(u<0)u=0;printf "%.2f",(u*c)/dt}\'); fi',
  "  fi",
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
  /** Optional architecture override (tests); defaults to current host architecture. */
  readonly localArch?: string | undefined;
  /** Optional override for discovering PeerLink CI workers (tests); defaults to local forward socket. */
  readonly discoverPeerLinkHosts?: PeerLinkCiDiscoverer | undefined;
}): CiPlacer {
  return async ({ decl, services, activeLeases, excludeHosts, waitElapsedMs }) => {
    const loaded = loadCiHostsManifest({
      overridePath: options.manifestPath,
      homeDir: options.deps?.homeDir,
    });
    if (!loaded.ok && loaded.path !== null && NodeFS.existsSync(loaded.path)) {
      return {
        kind: "fail",
        reason: `invalid ci-hosts.json (${loaded.errors.join("; ") || "validation failed"})`,
      };
    }
    const fallbackRoot = process.env.SHIP_QUEUE_DATA_ROOT?.trim() ?? "";
    const discovered = decl.ciLocalOnly
      ? { peers: [] }
      : await (options.discoverPeerLinkHosts ?? (() => discoverPeerLinkCiHosts()))().catch(() => ({
          peers: [],
        }));

    const requiredTools = serviceToolSpecs(decl.ciTools, services ?? decl.ciServices);
    let baseManifest: CiHostsManifest | null =
      loaded.ok && loaded.manifest ? loaded.manifest : null;
    let catalogFingerprint = loaded.catalogFingerprint;
    let catalogMtimeMs = loaded.catalogMtimeMs;
    if (!baseManifest) {
      if (discovered.peers.length === 0) {
        const catalogRes = resolveLiveToolCatalog({ homeDir: options.deps?.homeDir });
        const catalogToolchain =
          catalogRes.catalog &&
          typeof catalogRes.catalog === "object" &&
          "toolchain" in catalogRes.catalog
            ? ((catalogRes.catalog as { toolchain?: CiHostsManifest["toolchain"] }).toolchain ?? {})
            : {};
        const fallbackArches = effectiveRequiredArches(
          decl.ciArch,
          requiredTools,
          catalogToolchain,
        );
        if (fallbackArches !== null) {
          if (fallbackArches.size === 0) {
            return { kind: "fail", reason: "ci_host_wrong_arch conflicting arch constraints" };
          }
          // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone CLI has no Effect runtime.
          const localArch = normalizeArch(options.localArch ?? NodeOS.arch());
          if (!localArch || !fallbackArches.has(localArch)) {
            if (excludeHosts && excludeHosts.length > 0) {
              return {
                kind: "wait",
                reason: `ci_host_unreachable hosts=${excludeHosts.join(",")}`,
              };
            }
            return {
              kind: "fail",
              reason: `ci_host_wrong_arch host=local arch=${localArch || "unknown"}`,
            };
          }
        }
        return {
          kind: "local",
          host: "local",
          dataRoot: fallbackRoot,
          workerBudget: computeLocalCiWorkerBudget(countLocalActiveLeases(activeLeases)),
          note: `no usable ci-hosts.json (${loaded.errors[0] ?? "not found"}); CI runs on this host`,
        };
      }
      const catalogRes = resolveLiveToolCatalog({
        homeDir: options.deps?.homeDir,
      });
      catalogFingerprint = catalogRes.fingerprint;
      catalogMtimeMs = catalogRes.mtimeMs;
      const localHostName =
        NodeOS.hostname()
          .replace(/[^A-Za-z0-9._-]+/g, "-")
          .replace(/^-+|-+$/g, "") || "local";
      const rawSynthetic = {
        schema: 1,
        hosts: [
          {
            name: localHostName,
            ssh: null,
            role: "ci",
            data_root: fallbackRoot || "~/.local/share/ship-queue/ci-data",
          },
        ],
      };
      const merged = applyToolCatalog(rawSynthetic, catalogRes.catalog);
      const validated = validateCiHostsManifest(merged.raw, "peer-ci-synthetic");
      baseManifest =
        validated.ok && validated.manifest
          ? validated.manifest
          : {
              schema: 1,
              hosts: [
                {
                  name: localHostName,
                  ssh: null,
                  role: "ci",
                  data_root: fallbackRoot || "~/.local/share/ship-queue/ci-data",
                },
              ],
              toolchain: {},
            };
    }

    const excluded = excludeHosts?.length ? new Set(excludeHosts) : null;
    const baseHosts = (
      decl.ciLocalOnly ? baseManifest.hosts.filter(isLocalCiHost) : baseManifest.hosts
    ).filter((h) => !excluded?.has(h.name));
    const probesByHost: Record<string, Readonly<Record<string, string>> | null> = {};
    const maintHosts: string[] = [];
    const allowedArches = effectiveRequiredArches(
      decl.ciArch,
      requiredTools,
      baseManifest.toolchain,
    );
    const probedExistingHostNames = new Set<string>();
    const disabledExistingHostNames = new Set<string>(excludeHosts ?? []);
    await Promise.all(
      baseHosts.map(async (host) => {
        const off = isHostOff(options.queueRoot, host.name);
        const maint = !off && isHostUnderMaintenance(options.queueRoot, host.name);
        if (off || maint) {
          disabledExistingHostNames.add(host.name);
          const cached = readProbeFile(hostProbeFilePath(options.queueRoot, host.name));
          probesByHost[host.name] = cached;
          if (maint) {
            const arch = normalizeArch(cached?.__arch ?? "");
            if (
              allowedArches === null ||
              (allowedArches.size > 0 && (!arch || allowedArches.has(arch)))
            ) {
              maintHosts.push(host.name);
            }
          }
          return;
        }
        const probe = await probeCiHost({
          queueRoot: options.queueRoot,
          manifest: baseManifest,
          manifestPath: loaded.path ?? undefined,
          catalogFingerprint,
          catalogMtimeMs,
          host,
          deps: options.deps,
        }).catch(() => null);
        probesByHost[host.name] = probe;
        if (probe) probedExistingHostNames.add(host.name);
      }),
    );

    const peerOverlay = decl.ciLocalOnly
      ? {
          entries: [],
          probesByHost: {},
          telemetryNodes: {},
          maintenanceHosts: new Set<string>(),
        }
      : buildPeerLinkHostOverlay({
          peers: discovered.peers,
          existingHosts: baseManifest.hosts,
          probedExistingHostNames,
          disabledExistingHostNames,
        });

    const peerEntries = peerOverlay.entries.filter((h) => !excluded?.has(h.name));
    const manifest: CiHostsManifest =
      peerOverlay.entries.length > 0
        ? { ...baseManifest, hosts: [...baseManifest.hosts, ...peerOverlay.entries] }
        : baseManifest;
    for (const peerHost of peerEntries) {
      const probe = peerOverlay.probesByHost[peerHost.name] ?? null;
      probesByHost[peerHost.name] = probe;
      if (peerOverlay.maintenanceHosts.has(peerHost.name)) {
        const arch = normalizeArch(probe?.__arch ?? "");
        if (
          allowedArches === null ||
          (allowedArches.size > 0 && (!arch || allowedArches.has(arch)))
        ) {
          maintHosts.push(peerHost.name);
        }
      }
    }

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
    const baseTelemetry = options.telemetry ?? (await sampleHostTelemetry(baseHosts, options.deps));
    const telemetry: FleetTelemetryProvider =
      peerEntries.length > 0
        ? {
            getNodesMap: () => ({
              ...baseTelemetry.getNodesMap(),
              ...peerOverlay.telemetryNodes,
            }),
            ...(baseTelemetry.getLocalPower
              ? { getLocalPower: () => baseTelemetry.getLocalPower!() }
              : {}),
          }
        : baseTelemetry;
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
      maintenanceHosts: peerOverlay.maintenanceHosts,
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
    if (!decl.ciLocalOnly && !(excludeHosts && excludeHosts.length > 0)) {
      const faster = findFasterHostToWaitFor({
        selectedVerdict: routed.target.verdict,
        selectedBudgetCores: workerBudget.cores,
        selectedIpcFactor: host.ipc_factor,
        candidates: routed.qualifiedCandidates,
        waitElapsedMs: waitElapsedMs ?? 0,
      });
      if (faster) {
        return {
          kind: "wait",
          reason: `ci_hosts_contended best=${host.name}(${workerBudget.cores}c) waiting_for=${faster.name}(${faster.cores}c)`,
        };
      }
    }
    const transportTag = host.peerEnvironmentId ? " [peer-link]" : "";
    const note = `ci host ${host.name}${transportTag}: ${routed.target.verdict} (${routed.target.busy}/${routed.target.cores} cores busy, budget ${workerBudget.cores} cores / ${workerBudget.workers} workers)`;
    if (isLocalCiHost(host)) {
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
