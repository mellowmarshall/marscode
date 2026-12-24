import type { HostGpuSnapshot } from "@t3tools/contracts/resourceTelemetry";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const DRM_ROOT = "/sys/class/drm";
const MAX_DRM_CARDS = 16;
const DRM_CARD_CONCURRENCY = 4;
const DRM_CACHE_MS = 1_000;
const SUBPROCESS_TIMEOUT = "1 second";
const SUBPROCESS_CACHE_MS = 15_000;
const FAILURE_COOLDOWN_MS = 60_000;
const MIB = 1024 * 1024;
const NVIDIA_VENDOR_ID = "0x10de";
const WSL_NVIDIA_SMI = "/usr/lib/wsl/lib/nvidia-smi";
const NVIDIA_SMI_ARGS = [
  "--query-gpu=utilization.gpu,memory.used,memory.total,name",
  "--format=csv,noheader,nounits",
] as const;

function parsePercentFraction(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0 || num > 100) return null;
  return Math.min(1, Math.max(0, num / 100));
}

function parseNonNegativeSafeInt(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0) return null;
  const rounded = Math.round(num);
  return Number.isSafeInteger(rounded) ? rounded : null;
}

function makeGpuCandidate(input: {
  readonly utilization: number | null;
  readonly vramUsedBytes?: number | null;
  readonly vramTotalBytes?: number | null;
  readonly name?: string | null;
}): HostGpuSnapshot | null {
  const hasVram =
    input.vramUsedBytes != null &&
    input.vramTotalBytes != null &&
    input.vramTotalBytes > 0 &&
    input.vramUsedBytes >= 0 &&
    input.vramUsedBytes <= input.vramTotalBytes;
  if (input.utilization === null && !hasVram) return null;
  const trimmedName = input.name?.trim();
  return {
    utilization: input.utilization,
    ...(hasVram
      ? {
          vramUsedBytes: input.vramUsedBytes!,
          vramTotalBytes: input.vramTotalBytes!,
        }
      : {}),
    ...(trimmedName ? { name: trimmedName } : {}),
  };
}

function pickPreferredGpu(candidates: ReadonlyArray<HostGpuSnapshot>): HostGpuSnapshot | null {
  let best: HostGpuSnapshot | null = null;
  for (const candidate of candidates) {
    if (best === null) {
      best = candidate;
      continue;
    }
    const candidateHasUtil = candidate.utilization !== null;
    const bestHasUtil = best.utilization !== null;
    if (candidateHasUtil !== bestHasUtil) {
      if (candidateHasUtil) best = candidate;
      continue;
    }
    const candidateVram = candidate.vramTotalBytes ?? 0;
    const bestVram = best.vramTotalBytes ?? 0;
    if (candidateVram !== bestVram) {
      if (candidateVram > bestVram) best = candidate;
      continue;
    }
    if ((candidate.utilization ?? -1) > (best.utilization ?? -1)) {
      best = candidate;
    }
  }
  return best;
}

export function parseNvidiaSmiOutput(csv: string): HostGpuSnapshot | null {
  const candidates: Array<HostGpuSnapshot> = [];
  for (const line of csv.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(",").map((part) => part.trim());
    if (parts.length < 3) continue;
    const utilization = parsePercentFraction(parts[0]);
    const usedMiB = parseNonNegativeSafeInt(parts[1]);
    const totalMiB = parseNonNegativeSafeInt(parts[2]);
    const vramUsedBytes = usedMiB === null ? null : usedMiB * MIB;
    const vramTotalBytes = totalMiB === null ? null : totalMiB * MIB;
    const name = parts.length > 3 ? parts.slice(3).join(", ") : null;
    const candidate = makeGpuCandidate({
      utilization,
      vramUsedBytes:
        vramUsedBytes !== null && Number.isSafeInteger(vramUsedBytes) ? vramUsedBytes : null,
      vramTotalBytes:
        vramTotalBytes !== null && Number.isSafeInteger(vramTotalBytes) ? vramTotalBytes : null,
      name,
    });
    if (candidate !== null) candidates.push(candidate);
  }
  return pickPreferredGpu(candidates);
}

export function parseDarwinIoAccelerator(output: string): HostGpuSnapshot | null {
  const blocks = output.split(/\r?\n(?=[ |]*\+-o )/);
  const candidates: Array<HostGpuSnapshot> = [];
  for (const block of blocks) {
    const perfBlock = /"PerformanceStatistics"\s*=\s*\{([^}]*)\}/.exec(block)?.[1];
    if (!perfBlock) continue;
    const utilization = parsePercentFraction(
      /"Device Utilization %"\s*=\s*(\d+)/.exec(perfBlock)?.[1],
    );
    const vramUsedBytes = parseNonNegativeSafeInt(
      /"vramUsedBytes"\s*=\s*(\d+)/.exec(perfBlock)?.[1],
    );
    const vramTotalMb = parseNonNegativeSafeInt(/"VRAM,totalMB"\s*=\s*(\d+)/.exec(block)?.[1]);
    const vramTotalBytes =
      vramTotalMb !== null && Number.isSafeInteger(vramTotalMb * MIB) ? vramTotalMb * MIB : null;
    const name = /"model"\s*=\s*"([^"]+)"/.exec(block)?.[1] ?? null;
    const candidate = makeGpuCandidate({
      utilization,
      vramUsedBytes,
      vramTotalBytes,
      name,
    });
    if (candidate !== null) candidates.push(candidate);
  }
  return pickPreferredGpu(candidates);
}

export const makeHostGpuSampler = Effect.fn("makeHostGpuSampler")(function* (input: {
  readonly readFile: (path: string) => Effect.Effect<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const hostEnv = yield* HostProcess.Environment;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const scope = yield* Scope.Scope;
  const subprocessBlockedUntil = yield* Ref.make(0);
  const cachedSubprocess = yield* Ref.make<{
    readonly value: HostGpuSnapshot;
    readonly expiresAt: number;
  } | null>(null);
  const cachedDrm = yield* Ref.make<{
    readonly gpu: HostGpuSnapshot | null;
    readonly sawNvidiaVendor: boolean;
    readonly hasActiveNvidiaVendor: boolean;
    readonly expiresAt: number;
  } | null>(null);
  const inFlightProbe = yield* Ref.make<Deferred.Deferred<HostGpuSnapshot | null> | null>(null);

  const pathExists = (path: string) => fs.exists(path).pipe(Effect.orElseSucceed(() => false));

  const runProbeCommand = Effect.fnUntraced(function* (
    command: string,
    args: ReadonlyArray<string>,
    parse: (output: string) => HostGpuSnapshot | null,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const cached = yield* Ref.get(cachedSubprocess);
    if (cached !== null && now < cached.expiresAt) return cached.value;
    const blockedUntil = yield* Ref.get(subprocessBlockedUntil);
    if (now < blockedUntil) return null;

    const existing = yield* Ref.get(inFlightProbe);
    let deferred = existing;
    if (deferred === null) {
      const created = yield* Deferred.make<HostGpuSnapshot | null>();
      const claimed = yield* Ref.modify(inFlightProbe, (current) =>
        current === null ? [created, created] : [current, current],
      );
      deferred = claimed;
      if (claimed === created) {
        yield* spawner
          .string(ChildProcess.make(command, [...args], { stdin: "ignore", stderr: "ignore" }))
          .pipe(
            Effect.timeout(SUBPROCESS_TIMEOUT),
            Effect.map((output) => parse(output)),
            Effect.orElseSucceed(() => null),
            Effect.flatMap((parsed) =>
              Effect.gen(function* () {
                const finishedAt = yield* Clock.currentTimeMillis;
                if (parsed !== null) {
                  yield* Ref.set(cachedSubprocess, {
                    value: parsed,
                    expiresAt: finishedAt + SUBPROCESS_CACHE_MS,
                  });
                  yield* Ref.set(subprocessBlockedUntil, 0);
                } else {
                  yield* Ref.set(cachedSubprocess, null);
                  yield* Ref.set(subprocessBlockedUntil, finishedAt + FAILURE_COOLDOWN_MS);
                }
                yield* Deferred.succeed(created, parsed);
              }),
            ),
            Effect.ensuring(
              Ref.update(inFlightProbe, (current) => (current === created ? null : current)).pipe(
                Effect.andThen(Deferred.succeed(created, null)),
              ),
            ),
            Effect.forkIn(scope),
          );
      }
    }

    const result = yield* Deferred.await(deferred).pipe(Effect.timeoutOption(SUBPROCESS_TIMEOUT));
    if (result._tag === "None") {
      yield* Ref.set(cachedSubprocess, null);
      yield* Ref.set(
        subprocessBlockedUntil,
        (yield* Clock.currentTimeMillis) + FAILURE_COOLDOWN_MS,
      );
      return null;
    }
    return result.value;
  });

  const sampleLinuxDrm = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const cached = yield* Ref.get(cachedDrm);
    if (cached !== null && now < cached.expiresAt) {
      return {
        gpu: cached.gpu,
        sawNvidiaVendor: cached.sawNvidiaVendor,
        hasActiveNvidiaVendor: cached.hasActiveNvidiaVendor,
      };
    }
    const entries = yield* fs
      .readDirectory(DRM_ROOT)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
    const cards = entries
      .filter((entry) => /^card\d+$/.test(entry))
      .toSorted()
      .slice(0, MAX_DRM_CARDS);
    if (cards.length === 0) {
      const empty = {
        gpu: null as HostGpuSnapshot | null,
        sawNvidiaVendor: false,
        hasActiveNvidiaVendor: false,
      };
      yield* Ref.set(cachedDrm, { ...empty, expiresAt: now + DRM_CACHE_MS });
      return empty;
    }
    const results = yield* Effect.forEach(
      cards,
      (card) =>
        Effect.gen(function* () {
          const deviceDir = `${DRM_ROOT}/${card}/device`;
          const [runtimeStatus, vendor, vramUsedRaw, vramTotalRaw] = yield* Effect.all(
            [
              input.readFile(`${deviceDir}/power/runtime_status`),
              input.readFile(`${deviceDir}/vendor`),
              input.readFile(`${deviceDir}/mem_info_vram_used`),
              input.readFile(`${deviceDir}/mem_info_vram_total`),
            ],
            { concurrency: 4 },
          );
          const suspended = runtimeStatus.trim() === "suspended";
          const isNvidiaVendor = vendor.trim().toLowerCase() === NVIDIA_VENDOR_ID;
          const busyRaw = suspended ? "" : yield* input.readFile(`${deviceDir}/gpu_busy_percent`);
          const candidate = makeGpuCandidate({
            utilization: parsePercentFraction(busyRaw),
            vramUsedBytes: parseNonNegativeSafeInt(vramUsedRaw),
            vramTotalBytes: parseNonNegativeSafeInt(vramTotalRaw),
          });
          return {
            candidate,
            isNvidiaVendor,
            isActiveNvidiaVendor: isNvidiaVendor && !suspended,
          };
        }),
      { concurrency: DRM_CARD_CONCURRENCY },
    );
    const candidates = results.flatMap((result) =>
      result.candidate === null ? [] : [result.candidate],
    );
    const sampled = {
      gpu: pickPreferredGpu(candidates),
      sawNvidiaVendor: results.some((result) => result.isNvidiaVendor),
      hasActiveNvidiaVendor: results.some((result) => result.isActiveNvidiaVendor),
    };
    yield* Ref.set(cachedDrm, { ...sampled, expiresAt: now + DRM_CACHE_MS });
    return sampled;
  });

  const resolveWindowsNvidiaSmi = Effect.gen(function* () {
    const systemRoot = hostEnv.SystemRoot?.trim() || "C:\\Windows";
    const programFiles = hostEnv.ProgramFiles?.trim() || "C:\\Program Files";
    const candidates = [
      `${systemRoot}\\System32\\nvidia-smi.exe`,
      `${programFiles}\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe`,
    ];
    for (const candidate of candidates) {
      if (yield* pathExists(candidate)) return candidate;
    }
    return null;
  });

  const sampleGpu: Effect.Effect<HostGpuSnapshot | null> = Effect.gen(function* () {
    if (platform === "linux") {
      const drm = yield* sampleLinuxDrm;
      if (drm.sawNvidiaVendor && !drm.hasActiveNvidiaVendor) return drm.gpu;
      if (!drm.sawNvidiaVendor && drm.gpu !== null && drm.gpu.utilization !== null) return drm.gpu;
      const hasWslNvidia = (yield* pathExists("/dev/dxg")) && (yield* pathExists(WSL_NVIDIA_SMI));
      const hasNvidia =
        drm.hasActiveNvidiaVendor ||
        hasWslNvidia ||
        (!drm.sawNvidiaVendor && (yield* pathExists("/proc/driver/nvidia/version")));
      if (!hasNvidia) return drm.gpu;
      const nvidiaBinary = hasWslNvidia ? WSL_NVIDIA_SMI : "nvidia-smi";
      const nvidia = yield* runProbeCommand(nvidiaBinary, NVIDIA_SMI_ARGS, parseNvidiaSmiOutput);
      const candidates = [drm.gpu, nvidia].filter(
        (candidate): candidate is HostGpuSnapshot => candidate !== null,
      );
      return pickPreferredGpu(candidates);
    }
    if (platform === "win32") {
      const nvidiaBinary = yield* resolveWindowsNvidiaSmi;
      if (nvidiaBinary === null) return null;
      return yield* runProbeCommand(nvidiaBinary, NVIDIA_SMI_ARGS, parseNvidiaSmiOutput);
    }
    if (platform === "darwin") {
      return yield* runProbeCommand(
        "/usr/sbin/ioreg",
        ["-r", "-d", "1", "-c", "IOAccelerator"],
        parseDarwinIoAccelerator,
      );
    }
    return null;
  });

  return { sampleGpu } as const;
});
