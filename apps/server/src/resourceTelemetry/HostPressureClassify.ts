import type { HostPressureAgent, HostPressureLevel } from "@t3tools/contracts/resourceTelemetry";

/** A PSI file's `some` or `full` average over 10 or 60 s, in percent. */
export function psiAverage(
  text: string,
  kind: "some" | "full",
  window: "avg10" | "avg60",
): number | null {
  const value = new RegExp(`^${kind} .*\\b${window}=(\\d+(?:\\.\\d+)?)`, "m").exec(text)?.[1];
  return value === undefined ? null : Number(value);
}

export interface PressureSample {
  /** Linux PSI avg10 percentages for memory: the host's, or the server cgroup's without the slice. */
  readonly memorySome: number | null;
  readonly memoryFull: number | null;
  readonly agentsMemoryFull: number | null;
  /** Linux available memory share: host MemAvailable/MemTotal, tightened by any server cgroup limit. */
  readonly memoryAvailableShare: number | null;
  /** macOS `kern.memorystatus_vm_pressure_level`: 1 normal, 2 warning, 4 critical. */
  readonly darwinMemoryLevel: number | null;
  /** Linux PSI avg60 percentages; a minute, so a build's burst is not an overload. */
  readonly cpuSome: number | null;
  readonly ioFull: number | null;
  /** One-minute load average per CPU, where PSI is missing. */
  readonly loadPerCpu: number | null;
  /** Share of CPU time idle since the previous sample. */
  readonly cpuIdle: number | null;
  readonly diskFreeBytes: number | null;
  readonly diskTotalBytes: number | null;
}

export interface PressureLevels {
  readonly memory: HostPressureLevel;
  readonly cpu: HostPressureLevel;
  readonly io: HostPressureLevel;
  readonly disk: HostPressureLevel;
}

export const CALM: PressureLevels = { memory: "none", cpu: "none", io: "none", disk: "none" };

export const PRESSURE_RANK = { none: 0, elevated: 1, severe: 2 } as const;

// A level is left only well below where it was entered, so it does not flicker.
const EXIT_RATIO = 0.4;
const SATURATED_CPU_IDLE = 0.1;
export const SHORT_MEMORY_SHARE = 0.1;
const HEAVIEST_AGENT_COUNT = 3;
const GiB = 1024 ** 3;

const worst = (levels: ReadonlyArray<HostPressureLevel>): HostPressureLevel =>
  levels.reduce(
    (left, right) => (PRESSURE_RANK[right] > PRESSURE_RANK[left] ? right : left),
    "none",
  );

function grade(
  previous: HostPressureLevel,
  value: number | null,
  elevated: number,
  severe: number,
): HostPressureLevel {
  if (value === null) return "none";
  const holds = (level: HostPressureLevel, threshold: number) =>
    value >= (PRESSURE_RANK[previous] >= PRESSURE_RANK[level] ? threshold * EXIT_RATIO : threshold);
  if (holds("severe", severe)) return "severe";
  return holds("elevated", elevated) ? "elevated" : "none";
}

/** Load counts as CPU overload only while the CPUs are nearly all busy, with the same hysteresis. */
export const cpuPsiLevel = (previous: HostPressureLevel, cpuSome: number) =>
  grade(previous, cpuSome, 25, 60);

export const cpuLoadLevel = (previous: HostPressureLevel, loadPerCpu: number) =>
  grade(previous, loadPerCpu, 1.5, 3);

/**
 * Waiting work counts as CPU overload only while the CPUs are nearly all busy, with the same
 * hysteresis. Load also counts disk waits, and host PSI also counts a cgroup outside T3 held at
 * its own cpu.max.
 */
function whileCpusBusy(
  previous: HostPressureLevel,
  level: HostPressureLevel,
  idle: number,
): HostPressureLevel {
  const busy = (at: HostPressureLevel) =>
    idle <
    (PRESSURE_RANK[previous] >= PRESSURE_RANK[at]
      ? SATURATED_CPU_IDLE / EXIT_RATIO
      : SATURATED_CPU_IDLE);
  if (level === "severe" && busy("severe")) return "severe";
  return level !== "none" && busy("elevated") ? "elevated" : "none";
}

export function diskLevel(
  previous: HostPressureLevel,
  free: number,
  total: number,
): HostPressureLevel {
  const below = (level: HostPressureLevel, limit: number) =>
    free < (PRESSURE_RANK[previous] >= PRESSURE_RANK[level] ? limit * 1.25 : limit);
  if (below("severe", Math.min(5 * GiB, total * 0.05))) return "severe";
  return below("elevated", Math.min(20 * GiB, total * 0.15)) ? "elevated" : "none";
}

/**
 * `full` means every task waited. The agents slice is throttled first, so it gets looser
 * thresholds. Host PSI also rises for a cgroup outside T3 stalled at its own limit, so it counts
 * only while memory is short. An unreadable kind keeps its level.
 */
export function nextPressureLevels(
  previous: PressureLevels,
  sample: PressureSample,
): PressureLevels {
  const memoryRead =
    sample.memorySome !== null ||
    sample.memoryFull !== null ||
    sample.agentsMemoryFull !== null ||
    sample.darwinMemoryLevel !== null;
  // No hysteresis: a raised memory level must not hold this gate open.
  const hostMemoryCounts =
    sample.memoryAvailableShare === null || sample.memoryAvailableShare < SHORT_MEMORY_SHARE;
  const memory = memoryRead
    ? worst([
        hostMemoryCounts
          ? grade(previous.memory, sample.memorySome, 10, Number.POSITIVE_INFINITY)
          : "none",
        hostMemoryCounts ? grade(previous.memory, sample.memoryFull, 2, 10) : "none",
        grade(previous.memory, sample.agentsMemoryFull, 5, 20),
        sample.darwinMemoryLevel === null
          ? "none"
          : sample.darwinMemoryLevel >= 4
            ? "severe"
            : sample.darwinMemoryLevel >= 2
              ? "elevated"
              : "none",
      ])
    : previous.memory;
  const cpu =
    sample.cpuSome !== null
      ? sample.cpuIdle === null
        ? cpuPsiLevel(previous.cpu, sample.cpuSome)
        : whileCpusBusy(previous.cpu, cpuPsiLevel(previous.cpu, sample.cpuSome), sample.cpuIdle)
      : sample.loadPerCpu !== null && sample.cpuIdle !== null
        ? whileCpusBusy(previous.cpu, cpuLoadLevel(previous.cpu, sample.loadPerCpu), sample.cpuIdle)
        : previous.cpu;
  const io = sample.ioFull === null ? previous.io : grade(previous.io, sample.ioFull, 10, 30);
  const disk =
    sample.diskFreeBytes === null || sample.diskTotalBytes === null
      ? previous.disk
      : diskLevel(previous.disk, sample.diskFreeBytes, sample.diskTotalBytes);
  return { memory, cpu, io, disk };
}

/** Up to about an eighth coarser, so ordinary growth does not push an update every sample. */
export function roundCoarsely(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0;
  const step = 2 ** Math.max(20, Math.floor(Math.log2(bytes)) - 3);
  return Math.ceil(bytes / step) * step;
}

// Below a quarter core is idle noise (keepalives, epoll wakeups), not CPU overload.
const MIN_REPORTED_CPU_CORES = 0.25;

/** Half a core below two cores, whole cores above; below a quarter core reads as 0. */
function roundCores(cores: number): number {
  if (!Number.isFinite(cores) || cores < MIN_REPORTED_CPU_CORES) return 0;
  return cores < 2 ? Math.round(cores * 2) / 2 : Math.round(cores);
}

/** Ranked by exact size: rounding first would tie close agents and could drop the largest. */
export function heaviestAgents(
  agents: ReadonlyArray<HostPressureAgent>,
  by: "memory" | "cpu",
): ReadonlyArray<HostPressureAgent> {
  const size = (agent: HostPressureAgent) =>
    by === "memory" ? agent.memoryBytes : (agent.cpuCores ?? 0);
  const included = (agent: HostPressureAgent) =>
    by === "memory" ? agent.memoryBytes > 0 : (agent.cpuCores ?? 0) >= MIN_REPORTED_CPU_CORES;
  return agents
    .filter(included)
    .toSorted((left, right) => size(right) - size(left))
    .slice(0, HEAVIEST_AGENT_COUNT)
    .map((agent) => ({
      ...agent,
      memoryBytes: roundCoarsely(agent.memoryBytes),
      cpuCores: agent.cpuCores === null ? null : roundCores(agent.cpuCores),
    }));
}

export const CPU_SAMPLE_MAX_AGE_MS = 30_000;

export interface CpuLimit {
  /** CPUs the cgroup's cpu.max allows, and the cgroup's usage_usec. */
  readonly quota: number | null;
  readonly usage: number | null;
}

/** CPU time so far on the CPUs the server may use, and what its own cgroup has used of its quota. */
export type CpuReading = {
  readonly count: number;
  readonly idle: number;
  readonly total: number;
  readonly ids: string;
} & CpuLimit & {
    /** Cgroups above the server's that have a cpu.max, by path: their limit holds the server too. */
    readonly ancestors: ReadonlyMap<string, CpuLimit>;
    readonly at: number;
  };

/**
 * Share of CPU time idle between two readings. A cgroup at its quota has none left however idle
 * the host is, so the smallest share among the host, the server's cgroup and those above it counts.
 */
export function cpuIdleBetween(before: CpuReading | null, after: CpuReading | null): number | null {
  if (
    before === null ||
    after === null ||
    after.at - before.at > CPU_SAMPLE_MAX_AGE_MS ||
    before.count !== after.count ||
    before.ids !== after.ids ||
    after.total <= before.total ||
    after.idle < before.idle
  ) {
    return null;
  }
  const elapsedMicros = (after.at - before.at) * 1000;
  const idleUnder = (earlier: CpuLimit | undefined, limit: CpuLimit) =>
    limit.quota === null ||
    limit.usage === null ||
    earlier === undefined ||
    earlier.usage === null ||
    elapsedMicros <= 0
      ? 1
      : 1 - (limit.usage - earlier.usage) / elapsedMicros / Math.min(limit.quota, after.count);
  return Math.max(
    0,
    Math.min(
      (after.idle - before.idle) / (after.total - before.total),
      idleUnder(before, after),
      ...Array.from(after.ancestors, ([path, limit]) =>
        idleUnder(before.ancestors.get(path), limit),
      ),
    ),
  );
}

// Linux CPU list syntax, as in Cpus_allowed_list: "0-3,8,10-11".
export function parseCpuList(list: string): ReadonlySet<number> | null {
  const cpus = new Set<number>();
  for (const range of list.split(",")) {
    const match = /^(\d+)(?:-(\d+))?$/.exec(range.trim());
    if (!match) return null;
    for (let cpu = Number(match[1]); cpu <= Number(match[2] ?? match[1]); cpu++) cpus.add(cpu);
  }
  return cpus;
}

// os.cpus() compacts online CPUs, so its indices are not CPU ids; /proc/stat lines are keyed.
export function pinnedCpu(stat: string, allowed: ReadonlySet<number>) {
  const cpu = { idle: 0, total: 0, count: 0, ids: "" };
  for (const [, id, fields] of stat.matchAll(/^cpu(\d+) (.+)$/gm)) {
    if (!allowed.has(Number(id))) continue;
    const counters = (fields ?? "").trim().split(/\s+/).map(Number);
    const at = (index: number) => counters[index] ?? 0;
    // user nice system idle iowait irq softirq steal
    const idle = at(3) + at(4);
    cpu.idle += idle;
    cpu.total += idle + at(0) + at(1) + at(2) + at(5) + at(6) + at(7);
    cpu.count++;
    cpu.ids += `${id},`;
  }
  return cpu.count > 0 ? cpu : null;
}

export function darwinAvailableMemory(output: string): number | null {
  const pageSize = /page size of (\d+) bytes/.exec(output)?.[1];
  const free = /^Pages free:\s+(\d+)\./m.exec(output)?.[1];
  const purgeable = /^Pages purgeable:\s+(\d+)\./m.exec(output)?.[1];
  const fileBacked = /^File-backed pages:\s+(\d+)\./m.exec(output)?.[1];
  if (!pageSize || !free || !purgeable || !fileBacked) return null;
  // Inactive pages include anonymous ones macOS must compress or swap before reuse; file-backed
  // already includes speculative pages, which vm_stat leaves out of free.
  const available = (Number(free) + Number(purgeable) + Number(fileBacked)) * Number(pageSize);
  return Number.isSafeInteger(available) && Number(pageSize) > 0 ? available : null;
}
