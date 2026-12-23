// oxlint-disable effecttsgo/global-date -- Multi-host fleet prober: T3 PeerLinks first (zero SSH), standard-Unix SSH fallback for unlinked CI hosts.
import * as NodeOS from "node:os";

import * as HostProcess from "@t3tools/shared/HostProcess";

import { NODE_HIST_LEN, type CiHostManifestEntry, type FleetNodeState } from "./FleetTypes.ts";
import {
  defaultFetchPeerJson,
  defaultRunSshProbe,
  findMatchingPeer,
  isLoopbackSelfProbe,
  normalizePlatformName,
  readLocalMachineId,
  sameHostname,
  sanitizePeerNodeState,
  type PeerLinkCandidate,
} from "./PeerNodeIdentity.ts";
import {
  extractRemoteProbeIdentity,
  parseRemoteProbeOutput,
  REMOTE_PROBE_SCRIPT,
} from "./RemoteProbeParser.ts";

export { sanitizePeerNodeState, type PeerLinkCandidate } from "./PeerNodeIdentity.ts";

const PEER_FETCH_TIMEOUT_MS = 4_000;
const ROUTE_HIST_INTERVAL_MS = 25_000;

export interface RemoteNodeProberDeps {
  readonly listPeerLinks?: (() => Promise<ReadonlyArray<PeerLinkCandidate>>) | undefined;
  readonly fetchJson?:
    | ((url: string, token: string, timeoutMs: number) => Promise<unknown | null>)
    | undefined;
  readonly runSshProbe?: ((sshAlias: string, script: string) => Promise<string | null>) | undefined;
  readonly localUsername?: string | undefined;
  readonly localPlatform?: NodeJS.Platform | undefined;
  readonly localMachineId?: string | null | undefined;
}

function defaultLocalUsername(): string {
  try {
    return NodeOS.userInfo().username;
  } catch {
    return "";
  }
}

const KICK_LEASE_MS = 12_000;
const KICK_MIN_INTERVAL_MS = 4_500;

export class RemoteNodeProber {
  private readonly listPeerLinks: (() => Promise<ReadonlyArray<PeerLinkCandidate>>) | undefined;
  private readonly fetchJson: (
    url: string,
    token: string,
    timeoutMs: number,
  ) => Promise<unknown | null>;
  private readonly runSshProbe: (sshAlias: string, script: string) => Promise<string | null>;
  private readonly hostUserPrefix: string;
  private readonly localPlatform: NodeJS.Platform;
  private readonly localMachineId: string | null;

  private readonly cpuHistByHost = new Map<string, number[]>();
  private readonly routeCpuHistByHost = new Map<
    string,
    { readonly hist: number[]; lastAt: number }
  >();
  private readonly gpuHistByHost = new Map<string, number[]>();
  private readonly lastNodeByHost = new Map<string, FleetNodeState>();
  private readonly inflightByHost = new Map<string, Promise<FleetNodeState | null>>();
  private readonly kickedNodes = new Map<
    string,
    { readonly expiresAt: number; lastProbedAt: number }
  >();
  private readonly localAliases = new Set<string>();
  private readonly loopbackSelfAliases = new Set<string>();
  private readonly knownPeerOnlyHosts = new Set<string>();
  private lastLocalHostName = "";
  private knownManifestTargets: ReadonlySet<string> | null = null;

  constructor(deps: RemoteNodeProberDeps = {}) {
    this.listPeerLinks = deps.listPeerLinks;
    this.fetchJson = deps.fetchJson ?? defaultFetchPeerJson;
    this.runSshProbe = deps.runSshProbe ?? defaultRunSshProbe;
    const username = (deps.localUsername ?? defaultLocalUsername()).trim().toLowerCase();
    this.hostUserPrefix = username ? `${username}-` : "";
    this.localPlatform = deps.localPlatform ?? HostProcess.Platform.defaultValue();
    this.localMachineId =
      deps.localMachineId !== undefined
        ? deps.localMachineId
        : readLocalMachineId(this.localPlatform);
  }

  /** Manifest host names identified as aliases of this local machine (e.g. `laptop-a` on `laptop-a.local`). */
  getLocalAliases(): ReadonlyArray<string> {
    return [...this.localAliases];
  }

  getCachedNodes(forRouting = false): Readonly<Record<string, FleetNodeState>> {
    const out: Record<string, FleetNodeState> = {};
    for (const [name, state] of this.lastNodeByHost) {
      if (forRouting) {
        const routeEntry = this.routeCpuHistByHost.get(name);
        const routeHist =
          routeEntry && routeEntry.hist.length > 0
            ? [...routeEntry.hist]
            : state.host.cpu_pct !== undefined
              ? [state.host.cpu_pct]
              : [];
        out[name] = { ...state, host: { ...state.host, cpu_hist: routeHist } };
      } else {
        out[name] = state;
      }
    }
    return out;
  }

  private mergeHistory(hostName: string, state: FleetNodeState): FleetNodeState {
    let cpuHist = this.cpuHistByHost.get(hostName) ?? [];
    if (state.host.cpu_hist.length > 1) {
      cpuHist = [...state.host.cpu_hist].slice(-NODE_HIST_LEN);
    } else if (typeof state.host.cpu_pct === "number") {
      cpuHist = [...cpuHist, state.host.cpu_pct].slice(-NODE_HIST_LEN);
    }
    this.cpuHistByHost.set(hostName, cpuHist);

    // Maintain a strict ~30s-cadence history for ship-queue routing so 5s UI kicks never compress the 5m window.
    if (typeof state.host.cpu_pct === "number") {
      const nowMs = Date.now();
      const prev = this.routeCpuHistByHost.get(hostName);
      if (!prev || prev.hist.length === 0 || nowMs - prev.lastAt >= ROUTE_HIST_INTERVAL_MS) {
        const nextHist = [...(prev?.hist ?? []), state.host.cpu_pct].slice(-NODE_HIST_LEN);
        this.routeCpuHistByHost.set(hostName, { hist: nextHist, lastAt: nowMs });
      }
    }

    let gpu = state.host.gpu;
    if (gpu) {
      let gpuHist = this.gpuHistByHost.get(hostName) ?? [];
      if (gpu.busy_hist && gpu.busy_hist.length > 1) {
        gpuHist = [...gpu.busy_hist].slice(-NODE_HIST_LEN);
      } else if (typeof gpu.busy_pct === "number") {
        gpuHist = [...gpuHist, gpu.busy_pct].slice(-NODE_HIST_LEN);
      }
      this.gpuHistByHost.set(hostName, gpuHist);
      gpu = {
        ...gpu,
        ...(gpuHist.length > 0 ? { busy_hist: gpuHist } : {}),
      };
    }

    return {
      ...state,
      host: {
        ...state.host,
        name: hostName,
        cpu_hist: cpuHist,
        ...(gpu ? { gpu } : {}),
      },
    };
  }

  private async tryPeerProbe(
    entry: {
      readonly name: string;
      readonly ssh?: string | undefined;
      readonly note?: string | undefined;
    },
    peers: ReadonlyArray<PeerLinkCandidate>,
    strict = false,
  ): Promise<FleetNodeState | null> {
    const matched = findMatchingPeer(entry, peers, this.hostUserPrefix, strict);
    if (!matched) return null;
    try {
      const resolved = await matched.resolve();
      if (!resolved) return null;
      const url = `${resolved.url.replace(/\/$/, "")}/api/devtools/fleet/self`;
      const payload = await this.fetchJson(url, resolved.token, PEER_FETCH_TIMEOUT_MS);
      return sanitizePeerNodeState(payload, entry);
    } catch {
      return null;
    }
  }

  private evictCachedHost(hostName: string): void {
    this.lastNodeByHost.delete(hostName);
    this.cpuHistByHost.delete(hostName);
    this.routeCpuHistByHost.delete(hostName);
    this.gpuHistByHost.delete(hostName);
  }

  private buildOfflineState(entry: {
    readonly name: string;
    readonly ssh: string;
    readonly note?: string | undefined;
  }): FleetNodeState {
    const prev = this.lastNodeByHost.get(entry.name);
    const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    return {
      host: prev?.host ?? {
        name: entry.name,
        uptime_s: 0,
        cpus: 1,
        cpu_hist: this.cpuHistByHost.get(entry.name) ?? [],
        mem: { used: 0, total: 0 },
        disks: [],
        ts: nowIso,
      },
      servers: prev?.servers ?? [],
      sessions: [],
      status: "offline",
      is_local: false,
      ...(entry.ssh ? { ssh: entry.ssh } : {}),
      ...(entry.note ? { note: entry.note } : {}),
      error: entry.ssh
        ? `Unreachable via T3 peer link and SSH (${entry.ssh})`
        : "Unreachable via T3 peer link",
      updated_at: nowIso,
    };
  }

  private probeTargetInternal(
    entry: { readonly name: string; readonly ssh: string; readonly note?: string | undefined },
    peers: ReadonlyArray<PeerLinkCandidate> | null | undefined,
    localHostName: string | undefined,
  ): Promise<FleetNodeState | null> {
    const existing = this.inflightByHost.get(entry.name);
    if (existing) return existing;

    const promise = (async (): Promise<FleetNodeState | null> => {
      const isPruned = () =>
        this.knownManifestTargets !== null && !this.knownManifestTargets.has(entry.name);
      const isPeerOnly = !entry.ssh;
      try {
        let peerList: ReadonlyArray<PeerLinkCandidate> | null;
        if (peers !== undefined) {
          peerList = peers;
        } else if (this.listPeerLinks) {
          try {
            peerList = await this.listPeerLinks();
          } catch {
            peerList = null;
          }
        } else {
          peerList = [];
        }

        if (peerList !== null) {
          const fromPeer = await this.tryPeerProbe(entry, peerList, isPeerOnly);
          if (fromPeer) {
            if (isPruned()) return fromPeer;
            this.loopbackSelfAliases.delete(entry.name);
            this.localAliases.delete(entry.name);
            const merged = this.mergeHistory(entry.name, fromPeer);
            this.lastNodeByHost.set(entry.name, merged);
            return merged;
          }
        } else if (isPeerOnly && this.lastNodeByHost.has(entry.name)) {
          // Transient peer-list read error: keep prior cached remote node instead of marking offline.
          return this.lastNodeByHost.get(entry.name) ?? null;
        }

        if (entry.ssh) {
          const sshOut = await this.runSshProbe(entry.ssh, REMOTE_PROBE_SCRIPT);
          if (sshOut) {
            const identity = extractRemoteProbeIdentity(sshOut);
            if (
              localHostName &&
              isLoopbackSelfProbe({
                localHostName,
                localPlatform: normalizePlatformName(this.localPlatform),
                localMachineId: this.localMachineId,
                probedHostname: identity.hostname,
                probedPlatform: identity.platform,
                probedMachineId: identity.machineId,
              })
            ) {
              // SSH alias loops back to this machine (e.g. `HostName 127.0.0.1` in ~/.ssh/config).
              this.evictCachedHost(entry.name);
              this.loopbackSelfAliases.add(entry.name);
              if (entry.name !== localHostName) {
                this.localAliases.add(entry.name);
              }
              return null;
            }
            const parsed = parseRemoteProbeOutput(entry.name, sshOut, entry.ssh, entry.note);
            if (isPruned()) return parsed;
            this.loopbackSelfAliases.delete(entry.name);
            this.localAliases.delete(entry.name);
            const merged = this.mergeHistory(entry.name, parsed);
            this.lastNodeByHost.set(entry.name, merged);
            return merged;
          }
        }
      } catch {
        // fall through to offline/loopback handling
      }

      if (localHostName && this.loopbackSelfAliases.has(entry.name)) {
        // Known loopback alias suffered a transient SSH error: keep deduplicated as local alias.
        this.evictCachedHost(entry.name);
        return null;
      }

      const offline = this.buildOfflineState(entry);
      if (!isPruned()) this.lastNodeByHost.set(entry.name, offline);
      return offline;
    })().finally(() => {
      this.inflightByHost.delete(entry.name);
    });

    this.inflightByHost.set(entry.name, promise);
    return promise;
  }

  async probeTarget(
    entry: { readonly name: string; readonly ssh: string; readonly note?: string | undefined },
    peers?: ReadonlyArray<PeerLinkCandidate>,
  ): Promise<FleetNodeState> {
    const res = await this.probeTargetInternal(entry, peers, undefined);
    return res ?? this.buildOfflineState(entry);
  }

  async probeManifest(
    manifest: ReadonlyArray<CiHostManifestEntry>,
    localHostName: string,
  ): Promise<Readonly<Record<string, FleetNodeState>>> {
    this.lastLocalHostName = localHostName;
    let peers: ReadonlyArray<PeerLinkCandidate> | null = [];
    if (this.listPeerLinks) {
      try {
        peers = await this.listPeerLinks();
      } catch {
        peers = null;
      }
    }

    const targets: Array<{
      readonly name: string;
      readonly ssh: string;
      readonly note?: string | undefined;
    }> = [];
    const seen = new Set<string>([localHostName]);
    const nextLocalAliases = new Set<string>();
    const manifestNames = new Set(manifest.map((h) => h.name));
    const knownNames = new Set(manifestNames);
    for (const h of manifest) {
      if (h.on) knownNames.add(h.on);
    }

    for (const alias of this.loopbackSelfAliases) {
      if (knownNames.has(alias) && alias !== localHostName) {
        nextLocalAliases.add(alias);
      } else {
        this.loopbackSelfAliases.delete(alias);
      }
    }
    for (const hostName of this.knownPeerOnlyHosts) {
      if (!manifestNames.has(hostName)) {
        this.knownPeerOnlyHosts.delete(hostName);
      }
    }

    // Pass 1: classify all manifest entries before adding `on` parent targets so an
    // `on` parent that is a local alias (or explicit `ssh: null` entry) is never probed via SSH.
    for (const h of manifest) {
      if (sameHostname(h.name, localHostName)) {
        seen.add(h.name);
        if (h.name !== localHostName) nextLocalAliases.add(h.name);
        continue;
      }
      if (h.ssh) {
        if (!seen.has(h.name)) {
          seen.add(h.name);
          targets.push({ name: h.name, ssh: h.ssh, note: h.note });
        }
      } else if (
        peers !== null &&
        findMatchingPeer({ name: h.name }, peers, this.hostUserPrefix, true)
      ) {
        // Strict match (no WSL stripping) on a T3 peer link proves this `ssh: null` manifest entry
        // belongs to another machine rather than the local host.
        this.knownPeerOnlyHosts.add(h.name);
        if (!seen.has(h.name)) {
          seen.add(h.name);
          targets.push({ name: h.name, ssh: "", note: h.note });
        }
      } else if (peers === null && this.knownPeerOnlyHosts.has(h.name)) {
        // Peer-list lookup failed transiently: preserve prior remote peer classification.
        if (!seen.has(h.name)) {
          seen.add(h.name);
          targets.push({ name: h.name, ssh: "", note: h.note });
        }
      } else {
        seen.add(h.name);
        if (peers !== null) {
          this.knownPeerOnlyHosts.delete(h.name);
        }
        // Only classify as local alias when peer discovery succeeded (or it was already local)
        // and no cached remote telemetry contradicts the local OS platform.
        const cachedPlatform = normalizePlatformName(
          this.lastNodeByHost.get(h.name)?.host.platform,
        );
        const localPlat = normalizePlatformName(this.localPlatform);
        const platformContradicts = Boolean(
          cachedPlatform && localPlat && cachedPlatform !== localPlat,
        );
        if (
          !platformContradicts &&
          h.name !== localHostName &&
          (peers !== null || this.localAliases.has(h.name))
        ) {
          nextLocalAliases.add(h.name);
        }
      }
    }

    // Pass 2: add `on` parent targets that were not classified by Pass 1.
    // Record short-hostname matches (e.g. `laptop` for `laptop.local`) as local aliases without
    // probing them, while still allowing `on`-only loopback aliases to be re-probed if SSH changes.
    for (const h of manifest) {
      if (!h.on) continue;
      if (sameHostname(h.on, localHostName)) {
        if (h.on !== localHostName) nextLocalAliases.add(h.on);
        seen.add(h.on);
        continue;
      }
      if (!seen.has(h.on)) {
        seen.add(h.on);
        targets.push({ name: h.on, ssh: h.on });
      }
    }

    this.localAliases.clear();
    for (const alias of nextLocalAliases) this.localAliases.add(alias);

    const targetNames = new Set(targets.map((t) => t.name));
    this.knownManifestTargets = targetNames;
    for (const hostName of this.lastNodeByHost.keys()) {
      if (!targetNames.has(hostName)) {
        this.evictCachedHost(hostName);
      }
    }

    await Promise.all(
      targets.map((t) => this.probeTargetInternal(t, peers, localHostName).catch(() => undefined)),
    );
    return this.getCachedNodes();
  }

  kick(
    hostName: string,
    manifest: ReadonlyArray<CiHostManifestEntry>,
    onNodeUpdated: () => void,
  ): void {
    const now = Date.now();
    const existing = this.kickedNodes.get(hostName);
    this.kickedNodes.set(hostName, {
      expiresAt: now + KICK_LEASE_MS,
      lastProbedAt: existing?.lastProbedAt ?? 0,
    });
    this.tickKicked(manifest, onNodeUpdated);
  }

  tickKicked(manifest: ReadonlyArray<CiHostManifestEntry>, onNodeUpdated: () => void): void {
    const now = Date.now();
    for (const [name, lease] of this.kickedNodes) {
      if (lease.expiresAt <= now) {
        this.kickedNodes.delete(name);
        continue;
      }
      if (now - lease.lastProbedAt < KICK_MIN_INTERVAL_MS) continue;
      lease.lastProbedAt = now;
      if (this.localAliases.has(name) && !this.loopbackSelfAliases.has(name)) continue;
      const hostEntry = manifest.find((h) => h.name === name);
      const sshAlias =
        hostEntry !== undefined ? hostEntry.ssh : manifest.some((h) => h.on === name) ? name : null;
      const isKnownPeerOnly =
        sshAlias === null && hostEntry !== undefined && this.knownPeerOnlyHosts.has(name);
      if (!sshAlias && !isKnownPeerOnly) continue;
      void this.probeTargetInternal(
        { name, ssh: sshAlias ?? "", note: hostEntry?.note },
        undefined,
        this.lastLocalHostName || undefined,
      )
        .then(() => {
          onNodeUpdated();
        })
        .catch(() => undefined);
    }
  }
}
