// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Native local Docker + listening dev server scanner and controller (no DevDeck daemon needed).
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { parseDockerPsLines, parseSizeBytes, parseSsListeners } from "./DockerPsParser.ts";
import type { FleetPortListener, FleetServerItem } from "./FleetTypes.ts";

const DOCKER_PS_TIMEOUT_MS = 4_000;
const DOCKER_STATS_TIMEOUT_MS = 4_000;
const DOCKER_STATS_CACHE_MS = 10_000;
const DOCKER_CTL_TIMEOUT_MS = 20_000;
const SOCKET_SCAN_TIMEOUT_MS = 2_000;
const SAFE_CONTAINER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

const IGNORED_DEV_PROCS = new Set([
  "sshd",
  "systemd",
  "systemd-resolved",
  "docker-proxy",
  "dockerd",
  "containerd",
  "rootlesskit",
  "slirp4netns",
  "dbus-daemon",
  "pipewire",
  "pulseaudio",
  "cupsd",
  "avahi-daemon",
  "tailscaled",
  "t3code",
  "t3-resource-monitor",
  "electron",
  "antigravity",
  "postgres",
  "mysqld",
  "redis-server",
  "chrome",
  "chromium",
  "firefox",
]);

/** Processes that forward Docker-published ports; their listeners are the container's own. */
const DOCKER_FORWARDER_PROCS = new Set([
  "docker-proxy",
  "dockerd",
  "containerd",
  "rootlesskit",
  "rootlessport",
  "slirp4netns",
]);

function execFileSafe(
  bin: string,
  args: ReadonlyArray<string>,
  timeoutMs: number,
): Promise<{ readonly ok: boolean; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve) => {
    NodeChildProcess.execFile(
      bin,
      args,
      { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          stdout: stdout ?? "",
          stderr: stderr ?? (err ? err.message : ""),
        });
      },
    );
  });
}

export async function readLinuxProcStartTicks(
  pid: number,
  platform: NodeJS.Platform,
): Promise<string | null> {
  if (platform !== "linux") return null;
  try {
    const stat = await NodeFSP.readFile(`/proc/${pid}/stat`, "utf8");
    const closeParen = stat.lastIndexOf(")");
    if (closeParen === -1) return null;
    const fields = stat
      .slice(closeParen + 2)
      .trim()
      .split(/\s+/);
    // field index 19 after comm is field 22 (starttime in clock ticks since boot)
    return fields[19] ?? null;
  } catch {
    return null;
  }
}

export async function collectProtectedSelfPids(
  platform: NodeJS.Platform = "linux",
): Promise<ReadonlySet<number>> {
  const protectedPids = new Set<number>([process.pid]);
  if (process.ppid > 1) protectedPids.add(process.ppid);

  // Walk full ancestor chain so neither T3 server nor Electron/AppImage can ever be targeted.
  let cur = process.ppid;
  for (let depth = 0; depth < 32 && cur > 1; depth += 1) {
    protectedPids.add(cur);
    let ppid = 0;
    if (platform === "linux") {
      try {
        const stat = await NodeFSP.readFile(`/proc/${cur}/stat`, "utf8");
        const closeParen = stat.lastIndexOf(")");
        if (closeParen === -1) break;
        const fields = stat
          .slice(closeParen + 2)
          .trim()
          .split(/\s+/);
        ppid = Number(fields[1]);
      } catch {
        break;
      }
    } else if (platform === "darwin") {
      const res = await execFileSafe("ps", ["-o", "ppid=", "-p", String(cur)], 1_000);
      if (!res.ok) break;
      ppid = Number(res.stdout.trim());
    } else {
      break;
    }
    if (!Number.isInteger(ppid) || ppid <= 1 || protectedPids.has(ppid)) break;
    cur = ppid;
  }
  return protectedPids;
}

async function readLinuxProcessMeta(pid: number): Promise<{
  readonly uid: number | null;
  readonly cmdline: string;
  readonly cwd: string | undefined;
  readonly memBytes: number;
} | null> {
  try {
    const [statusRaw, cmdRaw, statmRaw, cwd] = await Promise.all([
      NodeFSP.readFile(`/proc/${pid}/status`, "utf8").catch(() => ""),
      NodeFSP.readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => ""),
      NodeFSP.readFile(`/proc/${pid}/statm`, "utf8").catch(() => ""),
      NodeFSP.readlink(`/proc/${pid}/cwd`).catch(() => undefined),
    ]);
    const uidMatch = /^Uid:\s+(\d+)/m.exec(statusRaw);
    const uid = uidMatch ? Number(uidMatch[1]) : null;
    const cmdline = cmdRaw.replace(/\0+/g, " ").trim();
    const rssPages = Number(statmRaw.trim().split(/\s+/)[1] ?? "0");
    const memBytes = Number.isFinite(rssPages) && rssPages > 0 ? rssPages * 4096 : 0;
    return { uid, cmdline, cwd, memBytes };
  } catch {
    return null;
  }
}

/** A dev listener started in `/` or the home directory says nothing about its project. */
export function devListenerServiceLabel(
  procName: string,
  cwd: string | undefined,
  homeDir: string,
): string {
  if (!cwd) return procName;
  const resolved = NodePath.resolve(cwd);
  if (resolved === "/" || resolved === NodePath.resolve(homeDir)) return procName;
  return `${NodePath.basename(resolved)} (${procName})`;
}

export class NativeServersScanner {
  private readonly platform: NodeJS.Platform;
  private readonly homeDir: string;
  private readonly onStatsUpdated: ((servers: ReadonlyArray<FleetServerItem>) => void) | undefined;
  private statsCache: {
    readonly at: number;
    readonly map: ReadonlyMap<string, { readonly cpuPct: number; readonly memBytes: number }>;
  } | null = null;
  private statsRefreshInFlight: Promise<void> | null = null;
  private statsGeneration = 0;
  private lastDockerPsStdout = "";
  private lastDevItems: ReadonlyArray<FleetServerItem> = [];
  private latestServers: ReadonlyArray<FleetServerItem> = [];
  private latestPortShadows: ReadonlyArray<FleetPortListener> = [];
  private devStartTicksByPid = new Map<number, string>();
  private lastScanAt = 0;

  constructor(
    platform: NodeJS.Platform = "linux",
    homeDir: string = NodeOS.homedir(),
    options?: {
      readonly onStatsUpdated?: ((servers: ReadonlyArray<FleetServerItem>) => void) | undefined;
    },
  ) {
    this.platform = platform;
    this.homeDir = homeDir;
    this.onStatsUpdated = options?.onStatsUpdated;
  }

  getLatest(): ReadonlyArray<FleetServerItem> {
    return this.latestServers;
  }

  /** Host listeners on a port that a running container also publishes. */
  getPortShadows(): ReadonlyArray<FleetPortListener> {
    return this.latestPortShadows;
  }

  getLastScanAt(): number {
    return this.lastScanAt;
  }

  private async fetchDockerStats(): Promise<
    ReadonlyMap<string, { readonly cpuPct: number; readonly memBytes: number }>
  > {
    const gen = this.statsGeneration;
    const now = Date.now();
    if (this.statsCache && now - this.statsCache.at < DOCKER_STATS_CACHE_MS) {
      return this.statsCache.map;
    }
    const res = await execFileSafe(
      "docker",
      ["stats", "--no-stream", "--format", "{{.ID}}\t{{.CPUPerc}}\t{{.MemUsage}}"],
      DOCKER_STATS_TIMEOUT_MS,
    );
    const map = new Map<string, { readonly cpuPct: number; readonly memBytes: number }>();
    if (res.ok) {
      for (const line of res.stdout.split("\n")) {
        const [id, cpuRaw, memRaw] = line.split("\t");
        if (!id?.trim()) continue;
        const cpuPct = Number((cpuRaw ?? "").replace("%", "").trim());
        const memUsedRaw = (memRaw ?? "").split("/")[0]?.trim() ?? "";
        map.set(id.trim(), {
          cpuPct: Number.isFinite(cpuPct) ? Math.round(cpuPct * 10) / 10 : 0,
          memBytes: parseSizeBytes(memUsedRaw),
        });
      }
    }
    if (this.statsGeneration === gen) {
      this.statsCache = { at: Date.now(), map };
    }
    return map;
  }

  private scheduleDockerStatsRefresh(): void {
    const now = Date.now();
    if (this.statsCache && now - this.statsCache.at < DOCKER_STATS_CACHE_MS) return;
    if (this.statsRefreshInFlight) return;
    const gen = this.statsGeneration;
    const run = this.fetchDockerStats()
      .then((stats) => {
        if (this.statsGeneration !== gen || !this.lastDockerPsStdout) return;
        const dockerItems = parseDockerPsLines(this.lastDockerPsStdout, stats);
        const merged = [...dockerItems, ...this.lastDevItems];
        this.latestServers = merged;
        this.onStatsUpdated?.(merged);
      })
      .catch(() => undefined)
      .finally(() => {
        if (this.statsRefreshInFlight === run) this.statsRefreshInFlight = null;
      });
    this.statsRefreshInFlight = run;
  }

  private async readDockerPs(): Promise<string> {
    const ps = await execFileSafe(
      "docker",
      [
        "ps",
        "-a",
        "--format",
        '{{.ID}}\t{{.Names}}\t{{.State}}\t{{.Status}}\t{{.Image}}\t{{.Label "com.docker.compose.project"}}\t{{.Label "com.docker.compose.service"}}\t{{.Label "com.docker.compose.oneoff"}}\t{{.Label "com.docker.compose.project.working_dir"}}\t{{.Ports}}',
      ],
      DOCKER_PS_TIMEOUT_MS,
    );
    return ps.ok && ps.stdout.trim() ? ps.stdout : "";
  }

  private async resolveLocalDevListeners(
    ssStdout: string,
    protectedPids: ReadonlySet<number>,
    dockerPorts: ReadonlySet<number>,
  ): Promise<ReadonlyArray<FleetServerItem>> {
    this.latestPortShadows = [];
    if (this.platform !== "linux" || !ssStdout.trim()) return [];

    const myUid = typeof process.getuid === "function" ? process.getuid() : null;
    const listeners = parseSsListeners(ssStdout);
    const shadows: FleetPortListener[] = [];
    const candidates: Array<FleetPortListener> = [];

    for (const item of listeners) {
      if (protectedPids.has(item.pid)) continue;
      const procLower = item.procName.toLowerCase();
      if (dockerPorts.has(item.port)) {
        if (!DOCKER_FORWARDER_PROCS.has(procLower)) shadows.push(item);
        continue;
      }
      if (IGNORED_DEV_PROCS.has(procLower)) continue;
      candidates.push(item);
    }

    const inspected = await Promise.all(
      candidates.map(async (item) => {
        const [meta, startTicks] = await Promise.all([
          readLinuxProcessMeta(item.pid),
          readLinuxProcStartTicks(item.pid, this.platform),
        ]);
        return { item, meta, startTicks };
      }),
    );

    const out: FleetServerItem[] = [];
    const nextTicks = new Map<number, string>();
    for (const { item, meta, startTicks } of inspected) {
      if (!meta || !startTicks) continue;
      if (myUid !== null && meta.uid !== null && meta.uid !== myUid) continue;
      if (
        /\bT3 Code\b|\bt3code\b|\bt3-resource-monitor\b|\bantigravity\b|\bacp-mcp-bridge\b/i.test(
          meta.cmdline,
        )
      ) {
        continue;
      }

      nextTicks.set(item.pid, startTicks);
      const serviceLabel = devListenerServiceLabel(item.procName, meta.cwd, this.homeDir);

      out.push({
        id: `dev:${item.pid}:${item.port}`,
        service: serviceLabel,
        kind: "dev",
        url: `http://127.0.0.1:${item.port}`,
        port: item.port,
        ports: [{ port: item.port, proto: "http", url: `http://127.0.0.1:${item.port}` }],
        state: "up",
        managed: false,
        pid: item.pid,
        ...(meta.cwd ? { cwd: meta.cwd } : {}),
        ...(meta.memBytes > 0 ? { mem_bytes: meta.memBytes } : {}),
        can_start: false,
        can_stop: true,
      });
    }
    this.devStartTicksByPid = nextTicks;
    this.latestPortShadows = shadows;
    return out;
  }

  async scan(options?: {
    readonly includeStats?: boolean;
  }): Promise<ReadonlyArray<FleetServerItem>> {
    const [dockerPsStdout, ssRes, protectedPids] = await Promise.all([
      this.readDockerPs(),
      this.platform === "linux"
        ? execFileSafe("ss", ["-Hltnp"], SOCKET_SCAN_TIMEOUT_MS)
        : Promise.resolve({ ok: false, stdout: "", stderr: "" }),
      this.platform === "linux"
        ? collectProtectedSelfPids(this.platform)
        : Promise.resolve(new Set<number>() as ReadonlySet<number>),
    ]);

    this.lastDockerPsStdout = dockerPsStdout;
    const hasRunning =
      dockerPsStdout.length > 0 &&
      dockerPsStdout.split("\n").some((line) => line.split("\t")[2] === "running");
    if (!hasRunning) {
      this.statsGeneration += 1;
      this.statsCache = null;
    }
    const nowMs = Date.now();
    const maxStatsAgeMs =
      (options?.includeStats ?? false) ? DOCKER_STATS_CACHE_MS * 2 : DOCKER_STATS_CACHE_MS;
    const statsMap =
      hasRunning && this.statsCache && nowMs - this.statsCache.at < maxStatsAgeMs
        ? this.statsCache.map
        : new Map();
    const dockerItems = dockerPsStdout ? parseDockerPsLines(dockerPsStdout, statsMap) : [];

    const dockerPorts = new Set<number>();
    for (const item of dockerItems) {
      if (item.port) dockerPorts.add(item.port);
      for (const p of item.ports ?? []) dockerPorts.add(p.port);
    }
    const devItems = await this.resolveLocalDevListeners(
      ssRes.ok ? ssRes.stdout : "",
      protectedPids,
      dockerPorts,
    );
    this.lastDevItems = devItems;
    const merged = [...dockerItems, ...devItems];
    this.latestServers = merged;
    this.lastScanAt = Date.now();
    // Never block the hot scan path on `docker stats --no-stream` (~2.2s); refresh in background.
    if ((options?.includeStats ?? false) && hasRunning) {
      this.scheduleDockerStatsRefresh();
    }
    return merged;
  }

  async controlServer(
    verb: "start" | "stop",
    targetId: string,
    body?: Record<string, unknown>,
  ): Promise<{ readonly ok: boolean; readonly message: string }> {
    if (this.latestServers.length === 0) {
      await this.scan({ includeStats: false });
    }
    const explicitContainer = typeof body?.container === "string" ? body.container.trim() : "";
    const matched = this.latestServers.find(
      (s) =>
        s.id === targetId ||
        (s.project && s.service && `${s.project}/${s.service}` === targetId) ||
        (explicitContainer && s.container === explicitContainer),
    );

    if (matched?.container) {
      const containerName = matched.container;
      if (!SAFE_CONTAINER_RE.test(containerName)) {
        return { ok: false, message: `Invalid container name: ${containerName}` };
      }
      const res = await execFileSafe("docker", [verb, containerName], DOCKER_CTL_TIMEOUT_MS);
      if (!res.ok) {
        return {
          ok: false,
          message: res.stderr.trim() || `docker ${verb} ${containerName} failed`,
        };
      }
      this.statsGeneration += 1;
      this.statsCache = null;
      return { ok: true, message: `${verb === "start" ? "Started" : "Stopped"} ${containerName}` };
    }

    if (verb === "stop") {
      if (this.platform !== "linux") {
        return { ok: false, message: "Stopping unmanaged dev servers is supported on Linux only" };
      }
      const pidRaw = typeof body?.pid === "number" ? body.pid : matched?.pid;
      if (typeof pidRaw !== "number" || !Number.isInteger(pidRaw) || pidRaw <= 1) {
        return { ok: false, message: `Unknown server target: ${targetId}` };
      }
      const protectedPids = await collectProtectedSelfPids(this.platform);
      if (protectedPids.has(pidRaw)) {
        return { ok: false, message: "Refusing to stop protected T3 process" };
      }
      const expectedTicks = this.devStartTicksByPid.get(pidRaw);
      const isScannedDev = this.latestServers.some((s) => s.kind === "dev" && s.pid === pidRaw);
      if (!isScannedDev || !expectedTicks) {
        return { ok: false, message: `PID ${pidRaw} is not an active scanned dev server` };
      }
      const [liveTicks, meta] = await Promise.all([
        readLinuxProcStartTicks(pidRaw, this.platform),
        readLinuxProcessMeta(pidRaw),
      ]);
      const myUid = typeof process.getuid === "function" ? process.getuid() : null;
      if (
        liveTicks !== expectedTicks ||
        !meta ||
        (myUid !== null && meta.uid !== null && meta.uid !== myUid) ||
        /\bT3 Code\b|\bt3code\b|\bt3-resource-monitor\b|\bantigravity\b|\bacp-mcp-bridge\b/i.test(
          meta.cmdline,
        )
      ) {
        return { ok: false, message: `PID ${pidRaw} exited or changed identity before stop` };
      }
      try {
        process.kill(pidRaw, "SIGTERM");
        return { ok: true, message: `Sent SIGTERM to dev server PID ${pidRaw}` };
      } catch (err) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : `Failed to stop PID ${pidRaw}`,
        };
      }
    }

    return { ok: false, message: `Starting unmanaged dev server ${targetId} is not supported` };
  }
}
