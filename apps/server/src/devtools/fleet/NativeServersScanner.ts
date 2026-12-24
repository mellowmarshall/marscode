// oxlint-disable effecttsgo/global-date, effecttsgo/global-timers -- Native local Docker + listening dev server scanner and controller (no DevDeck daemon needed).
import * as NodeOS from "node:os";

import {
  IGNORED_DEV_PROCS,
  PROTECTED_APP_CMD_RE,
  devListenerServiceLabel,
  isDockerForwarderProc,
  isProtectedMacListenerProc,
} from "./DevListenerPolicy.ts";
import {
  hasRunningDockerContainer,
  parseDockerPsLines,
  parseDockerStatsLines,
  parseLsofListeners,
  parseSsListeners,
  type DockerContainerStat,
} from "./DockerPsParser.ts";
import type { FleetPortListener, FleetServerItem } from "./FleetTypes.ts";
import {
  collectProtectedSelfPids,
  createDockerCommandRunner,
  execFileSafe,
  readLinuxProcessMeta,
  readLinuxProcStartTicks,
} from "./LocalProcessInspect.ts";

const DOCKER_PS_TIMEOUT_MS = 4_000;
const DOCKER_STATS_TIMEOUT_MS = 4_000;
const PEER_STATS_WAIT_MS = 1_500;
const DOCKER_STATS_CACHE_MS = 10_000;
/** Exceeds the 30s remote/background polling interval so peer container stats never blank out. */
const DOCKER_STATS_MAX_STALE_MS = 45_000;
const DOCKER_CTL_TIMEOUT_MS = 20_000;
const SOCKET_SCAN_TIMEOUT_MS = 2_000;
const SAFE_CONTAINER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

export class NativeServersScanner {
  private readonly platform: NodeJS.Platform;
  private readonly homeDir: string;
  private readonly onStatsUpdated: ((servers: ReadonlyArray<FleetServerItem>) => void) | undefined;
  private readonly execFile: typeof execFileSafe;
  private readonly now: () => number;
  private readonly peerStatsWaitMs: number;
  private readonly runDocker: ReturnType<typeof createDockerCommandRunner>;
  private statsCache: {
    readonly at: number;
    readonly map: ReadonlyMap<string, DockerContainerStat>;
  } | null = null;
  private statsRefreshInFlight: Promise<ReadonlyMap<string, DockerContainerStat>> | null = null;
  private statsGeneration = 0;
  private statsRetryAfter = 0;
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
      readonly execFile?: typeof execFileSafe | undefined;
      readonly now?: (() => number) | undefined;
      readonly peerStatsWaitMs?: number | undefined;
    },
  ) {
    this.platform = platform;
    this.homeDir = homeDir;
    this.onStatsUpdated = options?.onStatsUpdated;
    this.execFile = options?.execFile ?? execFileSafe;
    this.now = options?.now ?? (() => Date.now());
    this.peerStatsWaitMs = options?.peerStatsWaitMs ?? PEER_STATS_WAIT_MS;
    this.runDocker = createDockerCommandRunner({ homeDir, execFile: this.execFile });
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

  private mergeDockerStats(stats: ReadonlyMap<string, DockerContainerStat>): void {
    if (!this.lastDockerPsStdout) return;
    const dockerItems = parseDockerPsLines(this.lastDockerPsStdout, stats);
    const merged = [...dockerItems, ...this.lastDevItems];
    this.latestServers = merged;
    this.onStatsUpdated?.(merged);
  }

  private handleStatsFailure(now: number): ReadonlyMap<string, DockerContainerStat> {
    this.statsRetryAfter = now + DOCKER_STATS_CACHE_MS;
    if (this.statsCache && now - this.statsCache.at < DOCKER_STATS_MAX_STALE_MS) {
      return this.statsCache.map;
    }
    this.statsCache = null;
    return new Map<string, DockerContainerStat>();
  }

  private fetchDockerStats(): Promise<ReadonlyMap<string, DockerContainerStat>> {
    const now = this.now();
    if (this.statsCache && now - this.statsCache.at < DOCKER_STATS_CACHE_MS) {
      return Promise.resolve(this.statsCache.map);
    }
    if (this.statsRefreshInFlight) {
      return this.statsRefreshInFlight;
    }
    if (now < this.statsRetryAfter) {
      return Promise.resolve(
        this.statsCache && now - this.statsCache.at < DOCKER_STATS_MAX_STALE_MS
          ? this.statsCache.map
          : new Map(),
      );
    }
    const gen = this.statsGeneration;
    const run = this.runDocker(
      ["stats", "--no-stream", "--format", "{{.ID}}\t{{.CPUPerc}}\t{{.MemUsage}}"],
      DOCKER_STATS_TIMEOUT_MS,
    )
      .then((res) => {
        if (this.statsGeneration !== gen) return new Map<string, DockerContainerStat>();
        const doneAt = this.now();
        if (!res.ok) return this.handleStatsFailure(doneAt);
        const map = parseDockerStatsLines(res.stdout);
        this.statsRetryAfter = 0;
        this.statsCache = { at: doneAt, map };
        this.mergeDockerStats(map);
        return map;
      })
      .catch(() => (this.statsGeneration === gen ? this.handleStatsFailure(this.now()) : new Map()))
      .finally(() => {
        if (this.statsRefreshInFlight === run) this.statsRefreshInFlight = null;
      });
    this.statsRefreshInFlight = run;
    return run;
  }

  private scheduleDockerStatsRefresh(): void {
    const now = this.now();
    if (now < this.statsRetryAfter) return;
    if (this.statsCache && now - this.statsCache.at < DOCKER_STATS_CACHE_MS) return;
    if (this.statsRefreshInFlight) return;
    void this.fetchDockerStats();
  }

  /** Caps peer `/fleet/self` stats wait well below `PEER_FETCH_TIMEOUT_MS` (4s); refresh finishes in background. */
  private awaitStatsBounded(): Promise<ReadonlyMap<string, DockerContainerStat>> {
    const now = this.now();
    const fallback =
      this.statsCache && now - this.statsCache.at < DOCKER_STATS_MAX_STALE_MS
        ? this.statsCache.map
        : new Map<string, DockerContainerStat>();
    if (now < this.statsRetryAfter) return Promise.resolve(fallback);
    const inflight = this.fetchDockerStats();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<ReadonlyMap<string, DockerContainerStat>>((resolve) => {
      timer = setTimeout(() => resolve(fallback), this.peerStatsWaitMs);
      timer.unref?.();
    });
    return Promise.race([
      inflight.finally(() => {
        if (timer) clearTimeout(timer);
      }),
      timeout,
    ]);
  }

  /** Refreshes container CPU/mem stats for peer `/fleet/self` polls even between full scans. */
  async ensureStatsIfNeeded(awaitIfCold: boolean): Promise<void> {
    if (!hasRunningDockerContainer(this.lastDockerPsStdout)) return;
    const now = this.now();
    if (now < this.statsRetryAfter) return;
    const age = this.statsCache ? now - this.statsCache.at : Number.POSITIVE_INFINITY;
    if (age < DOCKER_STATS_CACHE_MS) return;
    if (awaitIfCold && age >= DOCKER_STATS_MAX_STALE_MS) {
      await this.awaitStatsBounded();
      return;
    }
    this.scheduleDockerStatsRefresh();
  }

  private async readDockerPs(): Promise<string> {
    const ps = await this.runDocker(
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
    socketStdout: string,
    protectedPids: ReadonlySet<number>,
    dockerPorts: ReadonlySet<number>,
  ): Promise<ReadonlyArray<FleetServerItem>> {
    this.latestPortShadows = [];
    this.devStartTicksByPid = new Map();
    if (!socketStdout.trim()) return [];
    if (this.platform === "darwin") {
      return this.resolveDarwinDevListeners(socketStdout, protectedPids, dockerPorts);
    }
    if (this.platform !== "linux") return [];

    const myUid = typeof process.getuid === "function" ? process.getuid() : null;
    const listeners = parseSsListeners(socketStdout);
    const shadows: FleetPortListener[] = [];
    const candidates: Array<FleetPortListener> = [];

    for (const item of listeners) {
      if (protectedPids.has(item.pid)) continue;
      const procLower = item.procName.toLowerCase();
      if (dockerPorts.has(item.port)) {
        if (!isDockerForwarderProc(procLower)) shadows.push(item);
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
      if (PROTECTED_APP_CMD_RE.test(meta.cmdline)) continue;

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

  private resolveDarwinDevListeners(
    lsofStdout: string,
    protectedPids: ReadonlySet<number>,
    dockerPorts: ReadonlySet<number>,
  ): ReadonlyArray<FleetServerItem> {
    const shadows: FleetPortListener[] = [];
    const out: FleetServerItem[] = [];
    for (const item of parseLsofListeners(lsofStdout)) {
      if (protectedPids.has(item.pid)) continue;
      const procLower = item.procName.toLowerCase();
      if (dockerPorts.has(item.port)) {
        if (!isDockerForwarderProc(procLower)) shadows.push(item);
        continue;
      }
      if (isDockerForwarderProc(procLower)) continue;
      if (IGNORED_DEV_PROCS.has(procLower) || isProtectedMacListenerProc(procLower)) continue;
      out.push({
        id: `dev:${item.pid}:${item.port}`,
        service: item.procName,
        kind: "dev",
        url: `http://127.0.0.1:${item.port}`,
        port: item.port,
        ports: [{ port: item.port, proto: "http", url: `http://127.0.0.1:${item.port}` }],
        state: "up",
        managed: false,
        pid: item.pid,
        can_start: false,
        can_stop: false,
      });
    }
    this.latestPortShadows = shadows;
    return out;
  }

  private scanLocalSockets(): Promise<{ readonly ok: boolean; readonly stdout: string }> {
    if (this.platform === "linux") {
      return this.execFile("ss", ["-Hltnp"], SOCKET_SCAN_TIMEOUT_MS);
    }
    if (this.platform === "darwin") {
      const uid = typeof process.getuid === "function" ? process.getuid() : null;
      if (uid === null) return Promise.resolve({ ok: false, stdout: "" });
      // Cap RLIMIT_NOFILE before exec so macOS lsof does not close up to ~2M inherited fds.
      return this.execFile(
        "/bin/sh",
        [
          "-c",
          'ulimit -n 256 2>/dev/null; exec lsof "$@"',
          "lsof",
          "-nP",
          "-a",
          "-u",
          String(uid),
          "-iTCP",
          "-sTCP:LISTEN",
          "-F",
          "pcn",
        ],
        SOCKET_SCAN_TIMEOUT_MS,
      );
    }
    return Promise.resolve({ ok: false, stdout: "" });
  }

  async scan(options?: {
    readonly includeStats?: boolean;
    readonly awaitStats?: boolean;
  }): Promise<ReadonlyArray<FleetServerItem>> {
    const canScanSockets = this.platform === "linux" || this.platform === "darwin";
    const [dockerPsStdout, socketRes, protectedPids] = await Promise.all([
      this.readDockerPs(),
      this.scanLocalSockets(),
      canScanSockets
        ? collectProtectedSelfPids(this.platform)
        : Promise.resolve(new Set<number>() as ReadonlySet<number>),
    ]);

    this.lastDockerPsStdout = dockerPsStdout;
    const hasRunning = hasRunningDockerContainer(dockerPsStdout);
    if (!hasRunning) {
      this.statsGeneration += 1;
      this.statsRetryAfter = 0;
      this.statsCache = null;
      this.statsRefreshInFlight = null;
    }

    const includeStats = options?.includeStats ?? false;
    const nowMs = this.now();
    let statsMap: ReadonlyMap<string, DockerContainerStat> =
      hasRunning && this.statsCache && nowMs - this.statsCache.at < DOCKER_STATS_MAX_STALE_MS
        ? this.statsCache.map
        : new Map();
    if (
      hasRunning &&
      (options?.awaitStats ?? false) &&
      (!this.statsCache || nowMs - this.statsCache.at >= DOCKER_STATS_MAX_STALE_MS)
    ) {
      statsMap = await this.awaitStatsBounded();
    }

    const dockerItemsInitial = dockerPsStdout ? parseDockerPsLines(dockerPsStdout, statsMap) : [];

    const dockerPorts = new Set<number>();
    for (const item of dockerItemsInitial) {
      if (item.port) dockerPorts.add(item.port);
      for (const p of item.ports ?? []) dockerPorts.add(p.port);
    }
    const devItems = await this.resolveLocalDevListeners(
      socketRes.ok ? socketRes.stdout : "",
      protectedPids,
      dockerPorts,
    );
    const latestStats =
      hasRunning && this.statsCache && this.now() - this.statsCache.at < DOCKER_STATS_MAX_STALE_MS
        ? this.statsCache.map
        : statsMap;
    const dockerItems =
      dockerPsStdout && latestStats !== statsMap
        ? parseDockerPsLines(dockerPsStdout, latestStats)
        : dockerItemsInitial;
    this.lastDevItems = devItems;
    const merged = [...dockerItems, ...devItems];
    this.latestServers = merged;
    this.lastScanAt = this.now();
    // Never block active 5s UI scans on `docker stats --no-stream` (~2s); refresh in background.
    if (includeStats && hasRunning) {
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
      const res = await this.runDocker([verb, containerName], DOCKER_CTL_TIMEOUT_MS);
      if (!res.ok) {
        return {
          ok: false,
          message: res.stderr.trim() || `docker ${verb} ${containerName} failed`,
        };
      }
      this.statsGeneration += 1;
      this.statsRetryAfter = 0;
      this.statsCache = null;
      this.statsRefreshInFlight = null;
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
        PROTECTED_APP_CMD_RE.test(meta.cmdline)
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
