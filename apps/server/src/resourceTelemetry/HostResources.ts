import { HostSystemProbes, type HostCpuSample } from "./HostSystemProbes.ts";

export { HostSystemProbes };
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type HostGpuSnapshot,
  type HostPressure,
  type HostPressureAgent,
  type HostPressureKind,
  type HostPressureSevereSince,
  type HostResourcesSnapshot,
  CALM_HOST_PRESSURE,
  HOST_PRESSURE_KINDS,
  hostPressureRanking,
} from "@t3tools/contracts/resourceTelemetry";
import * as AgentScope from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  CALM,
  cpuLoadLevel,
  cpuPsiLevel,
  cpuIdleBetween,
  CPU_SAMPLE_MAX_AGE_MS,
  type CpuLimit,
  type CpuReading,
  darwinAvailableMemory,
  heaviestAgents,
  nextPressureLevels,
  parseCpuList,
  pinnedCpu,
  psiAverage,
  roundCoarsely,
  SHORT_MEMORY_SHARE,
  type PressureLevels,
  type PressureSample,
} from "./HostPressureClassify.ts";
import { unescapeMountField } from "./HostDiskDiscovery.ts";
import { makeHostDiskSampler } from "./HostDiskSampler.ts";
import { makeHostGpuSampler } from "./HostGpuSampler.ts";
import { macAgentUsage } from "./Model.ts";
import * as NativeTelemetryClient from "./NativeTelemetryClient.ts";

export class HostResources extends Context.Service<
  HostResources,
  {
    readonly read: Effect.Effect<HostResourcesSnapshot>;
    readonly readGpu?: Effect.Effect<HostGpuSnapshot | null>;
    /** Changes only; samples while someone listens. */
    readonly pressure: Stream.Stream<HostPressure>;
    /**
     * The latest pressure, sampling once when nobody listens. An `unmeasured` kind reads `none`
     * only because nothing here measures it.
     */
    readonly readPressure: Effect.Effect<
      HostPressure & { readonly unmeasured: ReadonlyArray<HostPressureKind> }
    >;
  }
>()("t3/resourceTelemetry/HostResources") {}

function readCpu(getCpus: () => ReadonlyArray<HostCpuSample>) {
  const cpus = getCpus();
  const cpu = cpus.reduce(
    (sum, { times }) => ({
      idle: sum.idle + times.idle,
      total: sum.total + times.user + times.nice + times.sys + times.idle + times.irq,
    }),
    { idle: 0, total: 0 },
  );
  return { ...cpu, count: cpus.length, ids: "" };
}

const PRESSURE_INTERVAL = "5 seconds";
const MAC_MEMORY_WARNING_BYTES = 8 * 1024 ** 3;
// Sampling stops while nobody listens; after a longer gap a problem may have cleared and returned.
const EPISODE_GAP_MS = 30_000;
const MAX_UNREAD_PRESSURE_SAMPLES = 6;

const CGROUP_ROOT = "/sys/fs/cgroup";

function cgroupNumber(text: string, pattern: RegExp): number | null {
  const value = pattern.exec(text)?.[1];
  return value === undefined ? null : Number(value);
}

/** What stopping a cgroup frees: its memory without the cache the kernel reclaims by itself. */
function cgroupHeldMemory(current: string, stat: string): number {
  const reclaimable =
    (cgroupNumber(stat, /^inactive_file (\d+)$/m) ?? 0) +
    (cgroupNumber(stat, /^active_file (\d+)$/m) ?? 0) +
    (cgroupNumber(stat, /^slab_reclaimable (\d+)$/m) ?? 0);
  // The files are read apart, and cache can shrink by gigabytes in between.
  return Math.max(
    cgroupNumber(stat, /^anon (\d+)$/m) ?? 0,
    (cgroupNumber(current, /^(\d+)$/m) ?? 0) - reclaimable,
  );
}

function parseCgroupMemoryLimit(text: string): number {
  const trimmed = text.trim();
  if (trimmed === "" || trimmed === "max") return Infinity;
  const value = Number(trimmed);
  return Number.isFinite(value) && value >= 0 ? value : Infinity;
}

/**
 * Where `/proc/self/mountinfo` mounts cgroup v2. systemd's hybrid layout keeps the v1 controllers
 * under `/sys/fs/cgroup` and mounts v2, the only one with per-cgroup PSI, at
 * `/sys/fs/cgroup/unified`.
 */
function cgroup2MountPoint(mountInfo: string): string {
  const mounts = [...mountInfo.matchAll(/^(?:\S+ ){4}(\S+) .* - cgroup2 /gm)].map((match) =>
    unescapeMountField(match[1]!),
  );
  return mounts.includes(CGROUP_ROOT) ? CGROUP_ROOT : (mounts[0] ?? CGROUP_ROOT);
}

const make = Effect.fn("makeHostResources")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const agentScope = yield* AgentScope.AgentScope;
  const nativeTelemetry = yield* NativeTelemetryClient.NativeTelemetryClient;
  const probes = yield* HostSystemProbes;
  const levels = yield* Ref.make(CALM);
  const severeSince = yield* Ref.make<HostPressureSevereSince>({});
  const macWarning = yield* Ref.make<{ since: number; lastSeen: number; critical: boolean } | null>(
    null,
  );
  const lastSampledAt = yield* Ref.make<number | null>(null);
  const unreadSamples = yield* Ref.make({ memory: 0, cpu: 0, io: 0, disk: 0 });
  const unmeasured = yield* Ref.make<ReadonlyArray<HostPressureKind>>([]);
  const lastHostCpu = yield* Ref.make<CpuReading | null>(null);
  const lastSnapshotCpu = yield* Ref.make<CpuReading | null>(null);
  const lastAgentCpu = yield* Ref.make<{
    readonly at: number;
    readonly usage: ReadonlyMap<string, number>;
  } | null>(null);

  const readFile = (path: string) => fs.readFileString(path).pipe(Effect.orElseSucceed(() => ""));

  const cgroupRoot = yield* Effect.cached(
    readFile("/proc/self/mountinfo").pipe(Effect.map(cgroup2MountPoint)),
  );

  // cgroup v2 only; the server's own cgroup, which is `/` inside a container.
  const serverCgroup = Effect.gen(function* () {
    const path =
      platform === "linux"
        ? /^0::(\/.*)$/m.exec(yield* readFile("/proc/self/cgroup"))?.[1]
        : undefined;
    return path === undefined ? null : `${yield* cgroupRoot}${path.replace(/\/$/, "")}`;
  });

  const readCpuLimit = Effect.fnUntraced(function* (cgroup: string | null) {
    const cpuMax = cgroup
      ? /^(\d+) (\d+)$/.exec((yield* readFile(`${cgroup}/cpu.max`)).trim())
      : null;
    return {
      quota: cpuMax ? Number(cpuMax[1]) / Number(cpuMax[2]) : null,
      usage: cpuMax
        ? cgroupNumber(yield* readFile(`${cgroup}/cpu.stat`), /^usage_usec (\d+)$/m)
        : null,
    } satisfies CpuLimit;
  });

  const readServerCpu = Effect.fnUntraced(function* (
    cgroup: string | null,
    options?: { readonly ancestors: boolean },
  ) {
    // Affinity (cpuset) pins the server to some CPUs; idle CPUs outside it are of no use.
    const allowedCpus =
      platform === "linux"
        ? parseCpuList(
            /^Cpus_allowed_list:\s*(\S+)$/m.exec(yield* readFile("/proc/self/status"))?.[1] ?? "",
          )
        : null;
    const cpu =
      (allowedCpus ? pinnedCpu(yield* readFile("/proc/stat"), allowedCpus) : null) ??
      readCpu(probes.cpus);
    const ancestors = new Map<string, CpuLimit>();
    if (cgroup !== null && options?.ancestors) {
      const root = yield* cgroupRoot;
      for (
        let parent = cgroup.slice(0, cgroup.lastIndexOf("/"));
        parent.length >= root.length;
        parent = parent.slice(0, parent.lastIndexOf("/"))
      ) {
        const limit = yield* readCpuLimit(parent);
        if (limit.quota !== null) ancestors.set(parent, limit);
      }
    }
    return {
      ...cpu,
      ...(yield* readCpuLimit(cgroup)),
      ancestors,
      at: yield* Clock.currentTimeMillis,
    } satisfies CpuReading;
  });

  const { diskSpace, sampleDisks } = yield* makeHostDiskSampler({ levels, readFile });
  const { sampleGpu } = yield* makeHostGpuSampler({ readFile });

  // Walk the cgroup and its ancestors so unconstrained systemd services still gate on host
  // MemAvailable, while memory-capped containers or slices gate on their tightest limit.
  const cgroupMemoryAvailableShare = Effect.fnUntraced(function* (
    cgroupPath: string,
    root: string,
  ) {
    let lowestShare: number | null = null;
    let hasLimit = false;
    for (
      let currentPath = cgroupPath;
      currentPath.length >= root.length;
      currentPath = currentPath.slice(0, currentPath.lastIndexOf("/"))
    ) {
      const limit = Math.min(
        parseCgroupMemoryLimit(yield* readFile(`${currentPath}/memory.high`)),
        parseCgroupMemoryLimit(yield* readFile(`${currentPath}/memory.max`)),
      );
      if (Number.isFinite(limit)) {
        hasLimit = true;
        if (limit === 0) return { hasLimit: true, availableShare: 0 };
        const current = cgroupNumber(yield* readFile(`${currentPath}/memory.current`), /^(\d+)$/m);
        if (current === null) return { hasLimit: true, availableShare: null };
        const inactive =
          cgroupNumber(yield* readFile(`${currentPath}/memory.stat`), /^inactive_file (\d+)$/m) ??
          0;
        const share = Math.max(0, limit - Math.max(0, current - inactive)) / limit;
        lowestShare = lowestShare === null ? share : Math.min(lowestShare, share);
      }
      if (currentPath === root || !currentPath.includes("/")) break;
    }
    return { hasLimit, availableShare: lowestShare };
  });

  // Untraced: it runs every few seconds while a client listens.
  const samplePressure = Effect.fnUntraced(function* () {
    const linux = platform === "linux";
    const root = linux ? yield* cgroupRoot : CGROUP_ROOT;
    const agents = linux ? yield* agentScope.controlGroups : undefined;
    // Without the agents slice, agents run in the server's cgroup (the container, in one), and
    // host PSI also counts other cgroups stalled at their own limits, so that cgroup's PSI counts.
    const serverCgroupPath = linux && agents === undefined ? yield* serverCgroup : null;
    const serverMemoryPsi =
      serverCgroupPath === null ? "" : yield* readFile(`${serverCgroupPath}/memory.pressure`);
    const memoryPsi = linux ? serverMemoryPsi || (yield* readFile("/proc/pressure/memory")) : "";
    const cpuPsi = linux ? yield* readFile("/proc/pressure/cpu") : "";
    // Host I/O PSI counts threads idling on io_uring (e.g. Ghostty) as stalled with the disk idle.
    const ioCgroup = agents === undefined ? serverCgroupPath : `${root}${agents.slice}`;
    const ioPsi = linux
      ? (ioCgroup === null ? "" : yield* readFile(`${ioCgroup}/io.pressure`)) ||
        (yield* readFile(`${root}/io.pressure`)) ||
        (yield* readFile("/proc/pressure/io"))
      : "";
    const agentsPsi =
      agents === undefined ? "" : yield* readFile(`${root}${agents.slice}/memory.pressure`);
    const cgroupMemory =
      serverCgroupPath !== null
        ? yield* cgroupMemoryAvailableShare(serverCgroupPath, root)
        : { hasLimit: false, availableShare: null };
    const meminfo = linux ? yield* readFile("/proc/meminfo") : "";
    const memoryAvailable = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(meminfo)?.[1];
    const memoryTotal = /^MemTotal:\s+(\d+)\s+kB$/m.exec(meminfo)?.[1];
    const hostAvailableShare =
      memoryAvailable === undefined || memoryTotal === undefined || Number(memoryTotal) === 0
        ? null
        : Number(memoryAvailable) / Number(memoryTotal);
    const memoryAvailableShare =
      cgroupMemory.hasLimit && cgroupMemory.availableShare === null
        ? null
        : cgroupMemory.availableShare !== null && hostAvailableShare !== null
          ? Math.min(cgroupMemory.availableShare, hostAvailableShare)
          : (cgroupMemory.availableShare ?? hostAvailableShare);
    // The running sidecar reads it: under pressure a newly spawned `sysctl` may never start.
    const darwinMemoryLevel =
      platform === "darwin"
        ? yield* nativeTelemetry.memoryPressureLevel.pipe(Effect.orElseSucceed(() => null))
        : null;
    const cpuSome = psiAverage(cpuPsi, "some", "avg60");
    // Windows reports a zero load average, which would read as calm.
    const loadPerCpu =
      cpuSome === null && platform !== "win32"
        ? probes.loadavg()[0]! / Math.max(1, probes.availableParallelism())
        : null;
    const previous = yield* Ref.get(levels);
    // Host PSI also counts tasks a cgroup outside T3 holds back at its own cpu.max, so a level it
    // would raise is checked against the CPUs and the quotas the server itself has.
    const cgroup =
      cpuSome !== null && cpuPsiLevel(previous.cpu, cpuSome) !== "none"
        ? yield* serverCgroup
        : undefined;
    // Load can far exceed busy CPUs (Linux counts disk waits; a swapping Mac read 9.6 on 8 cores
    // at 85% idle), so it means work waits for a CPU only while the CPUs are nearly all busy.
    let hostCpu =
      loadPerCpu !== null
        ? {
            ...readCpu(probes.cpus),
            quota: null,
            usage: null,
            ancestors: new Map<string, CpuLimit>(),
            at: yield* Clock.currentTimeMillis,
          }
        : cgroup !== undefined
          ? yield* readServerCpu(cgroup, { ancestors: true })
          : null;
    let cpuIdle = cpuIdleBetween(yield* Ref.get(lastHostCpu), hostCpu);
    if (cgroup !== undefined && cpuIdle === null) {
      // No recent reading to compare with, as on the first sample: take a second one now.
      const earlier = hostCpu;
      yield* Effect.sleep("200 millis");
      hostCpu = yield* readServerCpu(cgroup, { ancestors: true });
      cpuIdle = cpuIdleBetween(earlier, hostCpu);
    }
    yield* Ref.set(lastHostCpu, hostCpu);
    const disk = yield* diskSpace;
    const sample: PressureSample = {
      memorySome: psiAverage(memoryPsi, "some", "avg10"),
      memoryFull: psiAverage(memoryPsi, "full", "avg10"),
      agentsMemoryFull: psiAverage(agentsPsi, "full", "avg10"),
      memoryAvailableShare,
      darwinMemoryLevel,
      cpuSome,
      ioFull: psiAverage(ioPsi, "full", "avg60"),
      loadPerCpu,
      cpuIdle,
      diskFreeBytes: disk?.free ?? null,
      diskTotalBytes: disk?.total ?? null,
    };
    const unread = yield* Ref.updateAndGet(unreadSamples, (counts) => ({
      memory:
        sample.memorySome === null &&
        sample.memoryFull === null &&
        sample.agentsMemoryFull === null &&
        darwinMemoryLevel === null
          ? counts.memory + 1
          : 0,
      cpu: cpuSome === null && (loadPerCpu === null || cpuIdle === null) ? counts.cpu + 1 : 0,
      io: sample.ioFull === null ? counts.io + 1 : 0,
      disk: disk === null ? counts.disk + 1 : 0,
    }));
    const graded = nextPressureLevels(previous, sample);
    // Agents also stall on cache reclaim and huge-page compaction with plenty of memory left. Only
    // room under every limit rules out a shortage: an ancestor's cap can be tighter than the slice's.
    const stalledWithRoom =
      graded.memory !== "none" &&
      agents !== undefined &&
      sample.agentsMemoryFull !== null &&
      sample.memoryAvailableShare !== null &&
      sample.memoryAvailableShare >= SHORT_MEMORY_SHARE &&
      ((yield* cgroupMemoryAvailableShare(`${root}${agents.slice}`, root)).availableShare ?? 0) >=
        SHORT_MEMORY_SHARE;
    // A dead sidecar or a vanished mount must not leave a warning up long after it ended.
    const next = {
      memory:
        stalledWithRoom || unread.memory >= MAX_UNREAD_PRESSURE_SAMPLES ? "none" : graded.memory,
      cpu: unread.cpu >= MAX_UNREAD_PRESSURE_SAMPLES ? "none" : graded.cpu,
      io: unread.io >= MAX_UNREAD_PRESSURE_SAMPLES ? "none" : graded.io,
      disk: unread.disk >= MAX_UNREAD_PRESSURE_SAMPLES ? "none" : graded.disk,
    } satisfies PressureLevels;
    yield* Ref.set(levels, next);
    // A low load is calm however busy the CPUs are, so it needs no second CPU reading.
    const calmLoad = loadPerCpu !== null && cpuLoadLevel(previous.cpu, loadPerCpu) === "none";
    yield* Ref.set(
      unmeasured,
      HOST_PRESSURE_KINDS.filter(
        (kind) => next[kind] === "none" && unread[kind] > 0 && !(kind === "cpu" && calmLoad),
      ),
    );
    const now = yield* Clock.currentTimeMillis;
    const sampledBefore = yield* Ref.getAndSet(lastSampledAt, now);
    const unwatched = sampledBefore === null || now - sampledBefore > EPISODE_GAP_MS;
    const since = yield* Ref.updateAndGet(severeSince, (previous) =>
      Object.fromEntries(
        HOST_PRESSURE_KINDS.flatMap((kind) =>
          next[kind] === "severe"
            ? [[kind, (unwatched ? undefined : previous[kind]) ?? now] as const]
            : [],
        ),
      ),
    );

    // CPU use is a difference of two readings, so it is read every sample while the scopes exist.
    const cpuUsage = new Map(
      agents === undefined
        ? []
        : yield* Effect.forEach(agents.scopes, (scope) =>
            readFile(`${root}${scope.path}/cpu.stat`).pipe(
              Effect.map(
                (stat) => [scope.path, cgroupNumber(stat, /^usage_usec (\d+)$/m)] as const,
              ),
            ),
          ),
    );
    const previousCpu = yield* Ref.getAndSet(lastAgentCpu, {
      at: now,
      usage: new Map(
        [...cpuUsage].flatMap(([path, usage]) => (usage === null ? [] : [[path, usage] as const])),
      ),
    });
    const elapsedMicros =
      previousCpu === null || now - previousCpu.at > CPU_SAMPLE_MAX_AGE_MS
        ? null
        : (now - previousCpu.at) * 1000;
    const macMemory = platform === "darwin" && next.memory !== "none";
    const footprints =
      macMemory && nativeTelemetry.processFootprints
        ? yield* nativeTelemetry.processFootprints.pipe(Effect.orElseSucceed(() => []))
        : [];
    const appBytes = footprints.reduce((total, row) => total + (row.footprintBytes ?? 0), 0);
    const overLimit = appBytes > MAC_MEMORY_WARNING_BYTES;
    const roots = agentScope.processes?.roots;
    const macAgents = overLimit && roots?.size ? macAgentUsage(roots, footprints) : [];
    // One normal poll can be a blip. Two clear the dismissal even inside the episode gap.
    if (platform === "darwin" && previous.memory === "none" && next.memory === "none") {
      yield* Ref.set(macWarning, null);
    }
    const critical = next.memory === "severe";
    const warning = overLimit
      ? yield* Ref.updateAndGet(macWarning, (last) => ({
          since:
            !last || now - last.lastSeen > EPISODE_GAP_MS || (critical && !last.critical)
              ? now
              : last.since,
          lastSeen: now,
          critical,
        }))
      : null;
    const agentUsage =
      agents === undefined || (next.memory === "none" && next.cpu === "none")
        ? macAgents
        : yield* Effect.forEach(agents.scopes, (scope) =>
            Effect.all([
              readFile(`${root}${scope.path}/memory.current`),
              readFile(`${root}${scope.path}/memory.stat`),
            ]).pipe(
              Effect.map(([current, stat]): HostPressureAgent => {
                const usage = cpuUsage.get(scope.path);
                const before = previousCpu?.usage.get(scope.path);
                return {
                  threadId: scope.threadId === undefined ? null : ThreadId.make(scope.threadId),
                  agent: scope.agent,
                  memoryBytes: cgroupHeldMemory(current, stat),
                  cpuCores:
                    elapsedMicros === null ||
                    elapsedMicros <= 0 ||
                    usage === null ||
                    usage === undefined ||
                    before === undefined
                      ? null
                      : Math.max(0, usage - before) / elapsedMicros,
                };
              }),
            ),
          );
    const pressure = {
      ...next,
      ...(macMemory
        ? {
            macOSMemory: warning
              ? {
                  since: warning.since,
                  agentBytes:
                    macAgents.length === 0
                      ? null
                      : roundCoarsely(macAgents.reduce((sum, agent) => sum + agent.memoryBytes, 0)),
                }
              : null,
          }
        : {}),
      diskFreeBytes: next.disk === "none" || disk === null ? null : roundCoarsely(disk.free),
      severeSince: since,
    };
    return {
      ...pressure,
      heaviestAgents: heaviestAgents(agentUsage, hostPressureRanking(pressure)),
    } satisfies HostPressure;
  });

  const sample = Effect.fn("HostResources.sample")(function* () {
    const cgroup = yield* serverCgroup;
    const lastCpu = yield* Ref.get(lastSnapshotCpu);
    let cpu = yield* readServerCpu(cgroup);
    let previousCpu = lastCpu ?? cpu;
    // Averaging since the last snapshot counts the bursts a 200 ms look would miss.
    if (lastCpu?.quota !== cpu.quota || cpuIdleBetween(lastCpu, cpu) === null) {
      previousCpu = cpu;
      yield* Effect.sleep("200 millis");
      cpu = yield* readServerCpu(cgroup);
    }
    const elapsedMicros = (cpu.at - previousCpu.at) * 1000;
    const totalDelta = cpu.total - previousCpu.total;
    const idleDelta = cpu.idle - previousCpu.idle;
    let cpuCount = cpu.count;
    const hostUtilization =
      previousCpu.count === cpu.count && totalDelta > 0 && idleDelta >= 0
        ? Math.min(1, Math.max(0, 1 - idleDelta / totalDelta))
        : null;
    let cpuUtilization = hostUtilization;
    if (cpu.quota !== null) {
      const capacity = Math.min(cpu.quota, cpu.count);
      cpuCount = Math.max(1, Math.floor(capacity));
      const cgroupIdle =
        previousCpu.usage !== null && cpu.usage !== null && elapsedMicros > 0
          ? capacity - (cpu.usage - previousCpu.usage) / elapsedMicros
          : null;
      // Agents can run in sibling cgroups (agentScope.ts), so a busy host still counts.
      const hostIdle = hostUtilization === null ? null : cpu.count * (1 - hostUtilization);
      const idle =
        cgroupIdle === null || hostIdle === null
          ? (cgroupIdle ?? hostIdle)
          : Math.min(cgroupIdle, hostIdle);
      cpuUtilization = idle === null ? null : Math.min(1, Math.max(0, 1 - idle / capacity));
    }

    let totalMemoryBytes = probes.totalmem();
    // On Windows libuv returns GlobalMemoryStatusEx.ullAvailPhys, including standby memory.
    let availableMemoryBytes = probes.freemem();
    if (platform === "linux") {
      const meminfo = yield* readFile("/proc/meminfo");
      const available = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(meminfo)?.[1];
      if (available) availableMemoryBytes = Number(available) * 1024;
    } else if (platform === "darwin") {
      const output = yield* spawner
        .string(ChildProcess.make("/usr/bin/vm_stat", [], { stdin: "ignore", stderr: "ignore" }))
        .pipe(
          Effect.timeout("1 second"),
          Effect.orElseSucceed(() => ""),
        );
      availableMemoryBytes = darwinAvailableMemory(output) ?? availableMemoryBytes;
    }
    // Agents in a slice outside the server's cgroup use host memory, not the server's memory.max.
    const agents = cgroup ? yield* agentScope.controlGroups : undefined;
    const agentsOutsideServer =
      agents !== undefined && !`${yield* cgroupRoot}${agents.slice}/`.startsWith(`${cgroup}/`);
    const memoryMax =
      cgroup && !agentsOutsideServer
        ? cgroupNumber(yield* readFile(`${cgroup}/memory.max`), /^(\d+)$/m)
        : null;
    const memoryCurrent =
      memoryMax === null
        ? null
        : cgroupNumber(yield* readFile(`${cgroup}/memory.current`), /^(\d+)$/m);
    // Without usage, a capped total would read as a near-empty cgroup; keep host values instead.
    if (memoryMax !== null && memoryCurrent !== null) {
      totalMemoryBytes = Math.min(totalMemoryBytes, memoryMax);
      // inactive_file is page cache the kernel reclaims before hitting memory.max.
      const stat = yield* readFile(`${cgroup}/memory.stat`);
      const reclaimable = cgroupNumber(stat, /^inactive_file (\d+)$/m) ?? 0;
      availableMemoryBytes = Math.min(
        availableMemoryBytes,
        memoryMax - (memoryCurrent - reclaimable),
      );
    }
    const [{ disk, disks }, gpu] = yield* Effect.all([sampleDisks, sampleGpu], {
      concurrency: 2,
    });
    yield* Ref.set(lastSnapshotCpu, cpu);
    return {
      sampledAt: DateTime.toEpochMillis(yield* DateTime.now),
      cpuUtilization,
      cpuCount,
      availableMemoryBytes: Math.min(totalMemoryBytes, Math.max(0, availableMemoryBytes)),
      totalMemoryBytes,
      diskFreeBytes: disk?.free ?? null,
      diskTotalBytes: disk?.total ?? null,
      ...(disks.length > 0 ? { disks } : {}),
      ...(gpu !== null ? { gpu } : {}),
    };
  });

  const cache = yield* Cache.make({
    capacity: 1,
    lookup: (_key: "host") => sample(),
    timeToLive: "5 seconds",
  });
  const pressure = yield* Stream.fromEffectSchedule(
    samplePressure(),
    Schedule.spaced(PRESSURE_INTERVAL),
  ).pipe(
    Stream.changesWith((previous, next) => JSON.stringify(previous) === JSON.stringify(next)),
    Stream.share({ capacity: 1, strategy: "sliding", replay: 1 }),
  );
  const readPressure = Stream.runHead(pressure).pipe(
    Effect.map((latest) => (latest._tag === "Some" ? latest.value : CALM_HOST_PRESSURE)),
    Effect.flatMap((latest) =>
      Effect.map(Ref.get(unmeasured), (kinds) => ({ ...latest, unmeasured: kinds })),
    ),
  );
  return HostResources.of({
    read: Cache.get(cache, "host"),
    readGpu: sampleGpu,
    pressure,
    readPressure,
  });
});

export const layer = Layer.effect(HostResources, make());
