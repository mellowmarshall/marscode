import type { HostDiskSnapshot, HostPressureLevel } from "@t3tools/contracts/resourceTelemetry";
import { windowsPowerShellPath } from "@t3tools/shared/windowsSystem";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cache from "effect/Cache";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Ref from "effect/Ref";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as Config from "../config.ts";
import { fileSystemBlockSize } from "../fileSystemBlockSize.ts";
import {
  buildWindowsMounts,
  type DiscoveredMount,
  parseDarwinMounts,
  parseLinuxMounts,
  parseWindowsDrives,
} from "./HostDiskDiscovery.ts";
import { diskLevel, PRESSURE_RANK, type PressureLevels } from "./HostPressureClassify.ts";
import { HostSystemProbes, type HostStatfsSample } from "./HostSystemProbes.ts";
import { readWindowsFixedDrivesNative } from "./windowsFixedDrives.ts";

const MAX_REPORTED_DISKS = 16;
// Node's default libuv threadpool has 4 workers; cap uncancelable native FS probes at 2 primary
// (for baseDir + worktreesDir) + 1 optional so stalled mounts never starve pressure checks or `/proc` I/O.
const MAX_IN_FLIGHT_PRIMARY_PROBES = 2;
const MAX_IN_FLIGHT_OPTIONAL_PROBES = 1;

export const makeHostDiskSampler = Effect.fn("makeHostDiskSampler")(function* (input: {
  readonly levels: Ref.Ref<PressureLevels>;
  readonly readFile: (path: string) => Effect.Effect<string>;
}) {
  const platform = yield* HostProcess.Platform;
  const hostEnv = yield* HostProcess.Environment;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const probes = yield* HostSystemProbes;
  const config = yield* Config.ServerConfig;
  const scope = yield* Scope.Scope;

  // libuv cannot cancel started `statfs`/`realpath` calls; keep separate bounded budgets for primary
  // T3 storage (2) and optional discovery (1) so total probes stay below libuv's 4-worker default.
  type StatfsResult = HostStatfsSample | null;
  const pendingStatfs = new Map<
    string,
    { readonly promise: Promise<StatfsResult>; timedOut: boolean }
  >();
  const pendingRealPath = new Set<string>();
  let inFlightPrimaryProbes = 0;
  let inFlightOptionalProbes = 0;

  const readDiskSpace = (directory: string, options?: { readonly optional?: boolean }) => {
    const optional = options?.optional === true;
    return Effect.suspend(() => {
      const existing = pendingStatfs.get(directory);
      if (existing !== undefined) {
        if (existing.timedOut) return Effect.succeed(null);
        return Effect.promise(() => existing.promise).pipe(
          Effect.timeoutOption("1 second"),
          Effect.map((stats) => (stats._tag === "Some" ? stats.value : null)),
        );
      }
      if (
        (optional && pendingRealPath.has(directory)) ||
        (optional
          ? inFlightOptionalProbes >= MAX_IN_FLIGHT_OPTIONAL_PROBES
          : inFlightPrimaryProbes >= MAX_IN_FLIGHT_PRIMARY_PROBES)
      ) {
        return Effect.succeed(null);
      }
      if (optional) inFlightOptionalProbes++;
      else inFlightPrimaryProbes++;
      // An unreadable volume is reported as unknown, not as an error.
      const entry = {
        promise: probes
          .statfs(directory)
          .catch(() => null)
          .finally(() => {
            pendingStatfs.delete(directory);
            if (optional) inFlightOptionalProbes--;
            else inFlightPrimaryProbes--;
          }),
        timedOut: false,
      };
      pendingStatfs.set(directory, entry);
      return Effect.promise(() => entry.promise).pipe(
        // A hung network mount must not hold the sample.
        Effect.timeoutOption("1 second"),
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            entry.timedOut = true;
          }),
        ),
        Effect.map((stats) => {
          if (stats._tag === "None") {
            entry.timedOut = true;
            return null;
          }
          return stats.value;
        }),
      );
    }).pipe(
      Effect.map((stats) => {
        if (stats === null) return null;
        const blockSize = fileSystemBlockSize(stats);
        const total = Math.round(stats.blocks * blockSize);
        const free = Math.min(total, Math.max(0, Math.round(stats.bavail * blockSize)));
        if (!Number.isSafeInteger(total) || !Number.isSafeInteger(free) || total < 0 || free < 0) {
          return null;
        }
        return { free, total };
      }),
    );
  };

  const pickWorstDiskSpace = (
    previous: HostPressureLevel,
    volumes: ReadonlyArray<{ readonly free: number; readonly total: number } | null>,
  ) => {
    const rank = (volume: { readonly free: number; readonly total: number }) =>
      PRESSURE_RANK[diskLevel(previous, volume.free, volume.total)];
    return volumes.reduce<{ readonly free: number; readonly total: number } | null>(
      (chosen, volume) =>
        volume !== null &&
        (chosen === null ||
          rank(volume) > rank(chosen) ||
          (rank(volume) === rank(chosen) && volume.free < chosen.free))
          ? volume
          : chosen,
      null,
    );
  };

  const t3DiskDirs = [...new Set([config.baseDir, config.worktreesDir])];

  // The volume under the most pressure decides, so a severe small volume is not hidden by a larger one.
  const diskSpace = Effect.gen(function* () {
    const previous = (yield* Ref.get(input.levels)).disk;
    const volumes = yield* Effect.forEach(t3DiskDirs, (dir) => readDiskSpace(dir), {
      concurrency: MAX_IN_FLIGHT_PRIMARY_PROBES,
    });
    return pickWorstDiskSpace(previous, volumes);
  });

  const resolvedStorageDirs = new Map<string, string>();

  // Resolve symlinked storage dirs (e.g. `~/.t3 -> /work/.t3`) once per discovery TTL before matching mounts.
  const resolveStorageDir = (directory: string) =>
    Effect.promise<string | null>(() => {
      if (
        pendingRealPath.has(directory) ||
        pendingStatfs.has(directory) ||
        inFlightOptionalProbes >= MAX_IN_FLIGHT_OPTIONAL_PROBES
      ) {
        return Promise.resolve(null);
      }
      pendingRealPath.add(directory);
      inFlightOptionalProbes++;
      return probes
        .realpath(directory)
        .catch(() => null)
        .finally(() => {
          pendingRealPath.delete(directory);
          inFlightOptionalProbes--;
        });
    }).pipe(
      Effect.timeoutOption("500 millis"),
      Effect.map((result) => {
        if (result._tag === "Some" && result.value !== null) {
          resolvedStorageDirs.set(directory, result.value);
          return result.value;
        }
        return resolvedStorageDirs.get(directory) ?? directory;
      }),
    );

  const discoverSubprocessMounts = Effect.fn("HostResources.discoverMounts")(function* () {
    const resolvedDirs = yield* Effect.forEach(t3DiskDirs, resolveStorageDir, { concurrency: 1 });
    if (platform === "darwin") {
      const output = yield* spawner
        .string(ChildProcess.make("/sbin/mount", [], { stdin: "ignore", stderr: "ignore" }))
        .pipe(
          Effect.timeout("1 second"),
          Effect.orElseSucceed(() => ""),
        );
      return parseDarwinMounts(output, resolvedDirs);
    }
    if (platform === "win32") {
      const nativeDrives = yield* readWindowsFixedDrivesNative();
      if (nativeDrives !== null) {
        return buildWindowsMounts(nativeDrives, resolvedDirs);
      }
      const output = yield* spawner
        .string(
          ChildProcess.make(
            windowsPowerShellPath(hostEnv),
            [
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); [System.IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -eq 'Fixed' -and $_.IsReady } | ForEach-Object { \"$($_.Name)`t$($_.VolumeLabel)\" }",
            ],
            { stdin: "ignore", stderr: "ignore" },
          ),
        )
        .pipe(
          Effect.timeout("15 seconds"),
          Effect.orElseSucceed(() => ""),
        );
      return parseWindowsDrives(output, resolvedDirs);
    }
    return [] as ReadonlyArray<DiscoveredMount>;
  });

  // Cache subprocess discovery on macOS/Windows (short TTL when empty so a slow cold start recovers).
  const subprocessMountCache = yield* Cache.makeWith(
    (_key: "mounts") => discoverSubprocessMounts(),
    {
      capacity: 1,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) && exit.value.length > 0 && platform === "win32"
          ? Duration.minutes(5)
          : Duration.seconds(30),
    },
  );

  const discoverMounts = Effect.gen(function* () {
    if (platform === "linux") {
      // Read Linux mountinfo fresh so unmounted drives disappear immediately instead of probing their parent.
      const resolvedDirs = yield* Effect.forEach(t3DiskDirs, resolveStorageDir, { concurrency: 1 });
      return parseLinuxMounts(yield* input.readFile("/proc/self/mountinfo"), resolvedDirs);
    }
    const lookup = yield* Cache.get(subprocessMountCache, "mounts").pipe(Effect.forkIn(scope));
    return yield* Fiber.join(lookup);
  });

  const sampleDisks = Effect.gen(function* () {
    const previous = (yield* Ref.get(input.levels)).disk;
    const primaryStats = yield* Effect.forEach(t3DiskDirs, (dir) => readDiskSpace(dir), {
      concurrency: MAX_IN_FLIGHT_PRIMARY_PROBES,
    });
    const disk = pickWorstDiskSpace(previous, primaryStats);
    const statsByPath = new Map(t3DiskDirs.map((dir, index) => [dir, primaryStats[index] ?? null]));
    let mounts: ReadonlyArray<DiscoveredMount> = [];
    // Reserve primary slots strictly for `t3DiskDirs`; run all optional discovery and mount probes
    // (T3-first) under one shared deadline so slow drives never starve pressure checks or the 5 s RPC.
    yield* Effect.gen(function* () {
      const discovered = yield* discoverMounts;
      mounts = [
        ...discovered.filter((entry) => entry.isT3Storage),
        ...discovered.filter((entry) => !entry.isT3Storage),
      ].slice(0, MAX_REPORTED_DISKS);
      const optionalMounts = mounts
        .filter((entry) => !statsByPath.has(entry.mount))
        .map((entry) => entry.mount);
      yield* Effect.forEach(
        optionalMounts,
        (mount) =>
          readDiskSpace(mount, { optional: true }).pipe(
            Effect.tap((stats) =>
              Effect.sync(() => {
                statsByPath.set(mount, stats);
              }),
            ),
          ),
        { concurrency: MAX_IN_FLIGHT_OPTIONAL_PROBES, discard: true },
      );
    }).pipe(Effect.timeoutOption(platform === "win32" ? "2 seconds" : "1500 millis"));
    const disks: Array<HostDiskSnapshot> = [];
    for (const entry of mounts) {
      const stats = statsByPath.get(entry.mount) ?? null;
      if (stats === null || stats.total <= 0) continue;
      disks.push({
        mount: entry.mount,
        ...(entry.label ? { label: entry.label } : {}),
        freeBytes: stats.free,
        totalBytes: stats.total,
        ...(entry.isT3Storage ? { isT3Storage: true } : {}),
        ...(entry.isWslDrive ? { isWslDrive: true } : {}),
      });
    }
    disks.sort((left, right) => {
      const t3Delta = Number(right.isT3Storage === true) - Number(left.isT3Storage === true);
      if (t3Delta !== 0) return t3Delta;
      if (right.totalBytes !== left.totalBytes) return right.totalBytes - left.totalBytes;
      return left.mount.localeCompare(right.mount);
    });
    return { disk, disks };
  });

  return { diskSpace, sampleDisks } as const;
});
