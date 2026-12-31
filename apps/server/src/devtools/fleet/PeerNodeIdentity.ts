// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers, effecttsgo/global-fetch -- Peer node payload sanitization, token matching, transport helpers, and loopback self-probe identity.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

import { runServerProcess } from "../../process/serverChildProcess.ts";

import { sanitizeRemoteSessions } from "./FleetPeerWire.ts";
import type {
  FleetDiskInfo,
  FleetGpuInfo,
  FleetHostTelemetry,
  FleetNodeState,
  FleetServerItem,
  FleetServerPort,
} from "./FleetTypes.ts";

const MAX_PEER_SERVER_PORTS = 32;

const SAFE_PLATFORM_RE = /^[a-z0-9._-]{1,32}$/;
const SAFE_SSH_ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,127}$/;
const MACHINE_ID_TIMEOUT_MS = 2_000;
const SSH_PROBE_TIMEOUT_MS = 12_000;

export interface PeerLinkCandidate {
  readonly environmentId: string;
  readonly label: string;
  readonly resolve: () => Promise<{ readonly url: string; readonly token: string } | null>;
}

export function findMatchingPeer(
  entry: { readonly name: string; readonly ssh?: string | undefined },
  peers: ReadonlyArray<PeerLinkCandidate>,
  hostUserPrefix: string,
  strict = false,
): PeerLinkCandidate | undefined {
  const normalize = strict
    ? (raw: string) => normalizeStrictPeerToken(raw, hostUserPrefix)
    : (raw: string) => normalizePeerToken(raw, hostUserPrefix);
  const wantedTokens = new Set([entry.name, entry.ssh ?? ""].map(normalize).filter(Boolean));
  return peers.find((p) => {
    const lbl = normalize(p.label);
    return Boolean(lbl && wantedTokens.has(lbl));
  });
}

export async function defaultFetchPeerJson(
  url: string,
  token: string,
  timeoutMs: number,
): Promise<unknown | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${token}`,
      },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function defaultRunSshProbe(sshAlias: string, script: string): Promise<string | null> {
  if (!SAFE_SSH_ALIAS_RE.test(sshAlias)) return null;
  const res = await runServerProcess(
    "ssh",
    [
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=5",
      "-o",
      "ServerAliveInterval=5",
      "-o",
      "ServerAliveCountMax=1",
      "-T",
      "--",
      sshAlias,
      script,
    ],
    {
      timeoutMs: SSH_PROBE_TIMEOUT_MS,
      maxStdoutBytes: 2 * 1024 * 1024,
      maxStderrBytes: 2 * 1024 * 1024,
      failOnStdoutOverflow: true,
    },
  );
  if (res.stdout && res.stdout.includes("---OS---")) {
    return res.stdout;
  }
  const ok = !res.timedOut && !res.outputExceeded && res.error === undefined && res.exitCode === 0;
  return ok ? res.stdout || null : null;
}

function normalizeHostname(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\.local$/, "");
}

export function sameHostname(a: string, b: string): boolean {
  const na = normalizeHostname(a);
  const nb = normalizeHostname(b);
  return Boolean(na && nb && na === nb);
}

// Installers commonly name a machine `<user>-<model>`, while peer labels often omit the user.
function normalizePeerToken(raw: string, userPrefix: string): string {
  const lower = raw.trim().toLowerCase();
  return (userPrefix && lower.startsWith(userPrefix) ? lower.slice(userPrefix.length) : lower)
    .replace(/\.local$/, "")
    .replace(/(?:[\s_-]+wsl)+$/, "")
    .replace(/[^a-z0-9]+/g, "");
}

/** Strict peer token matching without stripping `-wsl` so a WSL guest never hijacks a local host entry. */
function normalizeStrictPeerToken(raw: string, userPrefix: string): string {
  const lower = raw.trim().toLowerCase();
  return (userPrefix && lower.startsWith(userPrefix) ? lower.slice(userPrefix.length) : lower)
    .replace(/\.local$/, "")
    .replace(/[^a-z0-9]+/g, "");
}

export function normalizePlatformName(raw: string | null | undefined): string | null {
  const lowered = (raw ?? "").trim().toLowerCase();
  return lowered && SAFE_PLATFORM_RE.test(lowered) ? lowered : null;
}

export function readLocalMachineId(platform: NodeJS.Platform): string | null {
  try {
    if (platform === "darwin") {
      const res = NodeChildProcess.spawnSync("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], {
        encoding: "utf8",
        timeout: MACHINE_ID_TIMEOUT_MS,
        maxBuffer: 256 * 1024,
      });
      if (res.status === 0 && res.stdout) {
        const match = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(res.stdout);
        const id = match?.[1]?.trim();
        if (id) return id.toLowerCase();
      }
      return null;
    }
    if (platform === "linux") {
      let machineId = "";
      for (const p of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
        if (NodeFS.existsSync(p)) {
          const id = NodeFS.readFileSync(p, "utf8").trim();
          if (id) {
            machineId = id.toLowerCase();
            break;
          }
        }
      }
      if (machineId) {
        const bootIdPath = "/proc/sys/kernel/random/boot_id";
        const bootId = NodeFS.existsSync(bootIdPath)
          ? NodeFS.readFileSync(bootIdPath, "utf8").trim().toLowerCase()
          : "";
        return bootId ? `${machineId}:${bootId}` : machineId;
      }
    }
  } catch {
    // best-effort machine identity
  }
  return null;
}

/**
 * Returns true when an SSH probe landed back on this machine (same OS; exact `IOPlatformUUID`
 * on macOS, or same hostname + machine/boot ID on Linux).
 */
export function isLoopbackSelfProbe(input: {
  readonly localHostName: string;
  readonly localPlatform: string | null;
  readonly localMachineId: string | null;
  readonly probedHostname: string | null;
  readonly probedPlatform: string | null;
  readonly probedMachineId: string | null;
}): boolean {
  if (!input.probedPlatform || !input.localPlatform) return false;
  if (input.probedPlatform !== input.localPlatform) return false;
  const localId = input.localMachineId?.trim().toLowerCase() ?? "";
  const probedId = input.probedMachineId?.trim().toLowerCase() ?? "";
  if (input.localPlatform === "darwin" && localId && probedId) {
    return localId === probedId;
  }
  if (!input.probedHostname || !sameHostname(input.probedHostname, input.localHostName)) {
    return false;
  }
  if (localId && probedId) {
    return localId === probedId;
  }
  return true;
}

function finiteNum(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function numArray(value: unknown): ReadonlyArray<number> {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
}

/**
 * Strictly validates and reconstructs a peer's `/api/devtools/fleet/self` response from
 * known primitives only so a malformed peer payload can never throw or inject unknown fields.
 */
export function sanitizePeerNodeState(
  raw: unknown,
  entry: {
    readonly name: string;
    readonly ssh?: string | undefined;
    readonly note?: string | undefined;
  },
): FleetNodeState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (!rec.host || typeof rec.host !== "object" || Array.isArray(rec.host)) return null;
  const h = rec.host as Record<string, unknown>;
  const cpus = finiteNum(h.cpus);
  if (typeof h.name !== "string" || !h.name.trim() || cpus === undefined || cpus <= 0) {
    return null;
  }

  const memRec = h.mem && typeof h.mem === "object" ? (h.mem as Record<string, unknown>) : null;
  const mem = {
    used: Math.max(0, finiteNum(memRec?.used) ?? 0),
    total: Math.max(0, finiteNum(memRec?.total) ?? 0),
  };

  const disks: FleetDiskInfo[] = [];
  if (Array.isArray(h.disks)) {
    for (const d of h.disks) {
      if (!d || typeof d !== "object") continue;
      const dr = d as Record<string, unknown>;
      const total = finiteNum(dr.total);
      const used = finiteNum(dr.used);
      if (typeof dr.mount !== "string" || total === undefined || total <= 0 || used === undefined) {
        continue;
      }
      disks.push({
        mount: dr.mount,
        label: typeof dr.label === "string" && dr.label ? dr.label : dr.mount,
        used: Math.max(0, used),
        total,
      });
    }
  }

  let gpu: FleetGpuInfo | undefined;
  if (h.gpu && typeof h.gpu === "object" && !Array.isArray(h.gpu)) {
    const gr = h.gpu as Record<string, unknown>;
    const busyPct = finiteNum(gr.busy_pct);
    const vramUsed = Math.max(0, finiteNum(gr.vram_used) ?? 0);
    const vramTotal = Math.max(0, finiteNum(gr.vram_total) ?? 0);
    const busyHist = numArray(gr.busy_hist);
    if (busyPct !== undefined || vramTotal > 0) {
      gpu = {
        ...(busyPct !== undefined ? { busy_pct: busyPct } : {}),
        ...(busyHist.length > 0 ? { busy_hist: busyHist } : {}),
        vram_used: vramUsed,
        vram_total: vramTotal,
      };
    }
  }

  const servers: FleetServerItem[] = [];
  if (Array.isArray(rec.servers)) {
    for (const s of rec.servers) {
      if (!s || typeof s !== "object") continue;
      const sr = s as Record<string, unknown>;
      if (typeof sr.id !== "string" || !sr.id) continue;
      const port = finiteNum(sr.port);
      const cpuPct = finiteNum(sr.cpu_pct);
      const memBytes = finiteNum(sr.mem_bytes);
      const uptimeS = finiteNum(sr.uptime_s);
      const ports: FleetServerPort[] = [];
      if (Array.isArray(sr.ports)) {
        for (const p of sr.ports) {
          if (ports.length >= MAX_PEER_SERVER_PORTS) break;
          if (!p || typeof p !== "object") continue;
          const pr = p as Record<string, unknown>;
          const hostPort = finiteNum(pr.port);
          if (
            hostPort === undefined ||
            !Number.isInteger(hostPort) ||
            hostPort < 1 ||
            hostPort > 65535
          ) {
            continue;
          }
          const targetPort = finiteNum(pr.to);
          const validTo =
            targetPort !== undefined &&
            Number.isInteger(targetPort) &&
            targetPort >= 1 &&
            targetPort <= 65535
              ? targetPort
              : undefined;
          const proto = pr.proto === "http" || pr.proto === "https" ? pr.proto : undefined;
          ports.push({
            port: hostPort,
            ...(validTo !== undefined ? { to: validTo } : {}),
            ...(proto ? { proto } : {}),
          });
        }
      }
      servers.push({
        id: sr.id,
        ...(typeof sr.project === "string" ? { project: sr.project } : {}),
        ...(typeof sr.service === "string" ? { service: sr.service } : {}),
        kind: typeof sr.kind === "string" ? sr.kind : "container",
        state: typeof sr.state === "string" ? sr.state : "up",
        ...(port !== undefined ? { port } : {}),
        ...(ports.length > 0 ? { ports } : {}),
        ...(cpuPct !== undefined ? { cpu_pct: cpuPct } : {}),
        ...(memBytes !== undefined ? { mem_bytes: memBytes } : {}),
        ...(uptimeS !== undefined ? { uptime_s: uptimeS } : {}),
      });
    }
  }

  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const ts = typeof h.ts === "string" && h.ts.length >= 19 ? h.ts : nowIso;
  const load1 = finiteNum(h.load1);
  const cpuPct = finiteNum(h.cpu_pct);
  const platform = normalizePlatformName(typeof h.platform === "string" ? h.platform : undefined);
  const host: FleetHostTelemetry = {
    name: entry.name,
    ...(platform ? { platform } : {}),
    uptime_s: Math.max(0, Math.floor(finiteNum(h.uptime_s) ?? 0)),
    ...(load1 !== undefined ? { load1 } : {}),
    cpus: Math.max(1, Math.floor(cpus)),
    ...(cpuPct !== undefined ? { cpu_pct: cpuPct } : {}),
    cpu_hist: numArray(h.cpu_hist),
    mem,
    disks,
    ...(gpu ? { gpu } : {}),
    ts,
  };

  const power = rec.power === "ac" || rec.power === "battery" ? rec.power : undefined;
  return {
    host,
    servers,
    sessions: sanitizeRemoteSessions(rec.sessions),
    status: "up",
    is_local: false,
    ...(entry.ssh ? { ssh: entry.ssh } : {}),
    ...(entry.note ? { note: entry.note } : {}),
    ...(power ? { power } : {}),
    ...(rec.power_saver === true ? { power_saver: true } : {}),
    updated_at: ts,
  };
}
