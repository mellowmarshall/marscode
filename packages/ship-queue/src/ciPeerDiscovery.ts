// Discovers online full-access T3 PeerLink CI workers via the owner-only local forward socket (no SSH, no tokens on disk).
import * as NodeOS from "node:os";

import type { ShipQueueCiPeerInfo } from "@t3tools/guard-protocol/ship-queue-ci-types";
import {
  forwardShipQueueCommand,
  SHIP_QUEUE_FORWARD_PROTOCOL_VERSION,
} from "@t3tools/guard-protocol/ship-queue-forward";

import { isLocalCiHost, normalizeArch, type CiHostEntry } from "./ciHosts.ts";
import type { FleetNodeTelemetrySample } from "./ciRouter.ts";

const PEER_DISCOVERY_TIMEOUT_MS = 10_000;

export interface DiscoveredPeerLinkCiHosts {
  readonly peers: ReadonlyArray<ShipQueueCiPeerInfo>;
}

export type PeerLinkCiDiscoverer = () => Promise<DiscoveredPeerLinkCiHosts>;

function normalizeHostKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\.local$/, "");
}

function hostIdentityKeys(raw: string | null | undefined): ReadonlyArray<string> {
  if (!raw) return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const out = new Set<string>();
  const add = (value: string) => {
    const key = normalizeHostKey(value);
    if (key) out.add(key);
  };
  add(trimmed);
  const afterAt = trimmed.includes("@") ? trimmed.slice(trimmed.lastIndexOf("@") + 1) : trimmed;
  if (afterAt) {
    add(afterAt);
    const shortName = afterAt.split(".")[0];
    if (shortName) add(shortName);
  }
  return [...out];
}

function safePeerHostName(peer: ShipQueueCiPeerInfo, usedNames: Set<string>): string {
  const baseRaw = (peer.hostname || peer.label || peer.environmentId)
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const base =
    baseRaw && /^[A-Za-z0-9]/.test(baseRaw) ? baseRaw : `peer-${peer.environmentId.slice(0, 12)}`;
  if (!usedNames.has(base)) return base;
  const suffixed = `${base.slice(0, 40)}-peer`;
  if (!usedNames.has(suffixed)) return suffixed;
  const idPart = peer.environmentId.replace(/[^A-Za-z0-9]+/g, "").slice(-8) || "1";
  return `${base.slice(0, 36)}-${idPart}`;
}

/**
 * Queries the local T3 server's `PeerShipQueueProxy` for online `full-access` linked peers
 * advertising `linkShipQueueCi`. Degrades cleanly to an empty list when no local T3 server is running.
 */
export async function discoverPeerLinkCiHosts(options?: {
  readonly socketPath?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly allowTestOverride?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
}): Promise<DiscoveredPeerLinkCiHosts> {
  let stdout = "";
  const res = await forwardShipQueueCommand(
    { v: SHIP_QUEUE_FORWARD_PROTOCOL_VERSION, op: "ci_peers" },
    {
      stdout: (text) => {
        stdout += text;
      },
      stderr: () => {},
    },
    {
      socketPath: options?.socketPath,
      env: options?.env,
      allowTestOverride: options?.allowTestOverride,
      timeoutMs: options?.timeoutMs ?? PEER_DISCOVERY_TIMEOUT_MS,
    },
  ).catch(() => ({ kind: "unavailable" as const }));

  if (res.kind !== "forwarded" || res.exitCode !== 0 || !stdout.trim()) {
    return { peers: [] };
  }
  try {
    const parsed = JSON.parse(stdout) as { readonly peers?: unknown };
    if (!Array.isArray(parsed.peers)) return { peers: [] };
    const peers: ShipQueueCiPeerInfo[] = [];
    for (const item of parsed.peers) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      if (
        typeof rec.environmentId !== "string" ||
        !rec.environmentId.trim() ||
        typeof rec.label !== "string" ||
        typeof rec.hostname !== "string" ||
        typeof rec.os !== "string" ||
        typeof rec.arch !== "string" ||
        typeof rec.cpus !== "number" ||
        !Number.isInteger(rec.cpus) ||
        rec.cpus < 1 ||
        typeof rec.cpuPct !== "number" ||
        !Number.isFinite(rec.cpuPct) ||
        (rec.power !== "ac" && rec.power !== "battery") ||
        typeof rec.dataRoot !== "string" ||
        !rec.tools ||
        typeof rec.tools !== "object" ||
        Array.isArray(rec.tools) ||
        typeof rec.sampledAtIso !== "string"
      ) {
        continue;
      }
      const tools: Record<string, string> = {};
      for (const [k, v] of Object.entries(rec.tools as Record<string, unknown>)) {
        if (typeof v === "string") tools[k] = v;
      }
      tools.__os = rec.os.trim().toLowerCase();
      tools.__arch = normalizeArch(rec.arch);
      peers.push({
        environmentId: rec.environmentId.trim(),
        label: rec.label,
        hostname: rec.hostname,
        os: tools.__os,
        arch: tools.__arch,
        cpus: rec.cpus,
        cpuPct: Math.min(100, Math.max(0, rec.cpuPct)),
        power: rec.power,
        dataRoot: rec.dataRoot,
        tools,
        maintenance: rec.maintenance === true,
        sampledAtIso: rec.sampledAtIso,
      });
    }
    return { peers };
  } catch {
    return { peers: [] };
  }
}

export interface MergedPeerLinkHosts {
  readonly entries: ReadonlyArray<CiHostEntry>;
  readonly probesByHost: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly telemetryNodes: Readonly<Record<string, FleetNodeTelemetrySample>>;
  readonly maintenanceHosts: ReadonlySet<string>;
}

/**
 * Converts discovered PeerLink CI peers into `CiHostEntry` + probe + telemetry records,
 * skipping any peer that duplicates the local host, an already-probed reachable SSH host,
 * or a manifest host explicitly disabled (`hosts off`), in maintenance, or excluded by failover.
 */
export function buildPeerLinkHostOverlay(input: {
  readonly peers: ReadonlyArray<ShipQueueCiPeerInfo>;
  readonly existingHosts: ReadonlyArray<CiHostEntry>;
  readonly probedExistingHostNames: ReadonlySet<string>;
  readonly disabledExistingHostNames?: ReadonlySet<string> | undefined;
  readonly localHostname?: string | undefined;
}): MergedPeerLinkHosts {
  const usedNames = new Set(input.existingHosts.map((h) => h.name));
  const coveredKeys = new Set<string>(hostIdentityKeys(input.localHostname ?? NodeOS.hostname()));
  for (const h of input.existingHosts) {
    if (
      isLocalCiHost(h) ||
      input.probedExistingHostNames.has(h.name) ||
      input.disabledExistingHostNames?.has(h.name)
    ) {
      for (const key of hostIdentityKeys(h.name)) coveredKeys.add(key);
      for (const key of hostIdentityKeys(h.ssh)) coveredKeys.add(key);
    }
  }

  const entries: CiHostEntry[] = [];
  const probesByHost: Record<string, Readonly<Record<string, string>>> = {};
  const telemetryNodes: Record<string, FleetNodeTelemetrySample> = {};
  const maintenanceHosts = new Set<string>();

  for (const peer of input.peers) {
    const peerKeys = [...hostIdentityKeys(peer.hostname), ...hostIdentityKeys(peer.label)];
    if (peerKeys.some((k) => coveredKeys.has(k))) {
      continue;
    }
    const name = safePeerHostName(peer, usedNames);
    usedNames.add(name);
    for (const k of hostIdentityKeys(peer.hostname)) coveredKeys.add(k);
    for (const k of hostIdentityKeys(name)) coveredKeys.add(k);
    entries.push({
      name,
      ssh: null,
      peerEnvironmentId: peer.environmentId,
      role: "ci",
      data_root: peer.dataRoot || "~/.local/share/ship-queue/ci-data",
    });
    probesByHost[name] = peer.tools;
    telemetryNodes[name] = {
      host: {
        name,
        cpus: peer.cpus,
        cpu_pct: peer.cpuPct,
        cpu_hist: [peer.cpuPct],
        ts: peer.sampledAtIso,
      },
      power: peer.power,
    };
    if (peer.maintenance) {
      maintenanceHosts.add(name);
    }
  }

  return { entries, probesByHost, telemetryNodes, maintenanceHosts };
}
