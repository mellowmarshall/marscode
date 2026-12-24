import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as Config from "../config.ts";
import {
  makeHostGpuSampler,
  parseDarwinIoAccelerator,
  parseNvidiaSmiOutput,
} from "./HostGpuSampler.ts";
import * as HostResources from "./HostResources.ts";
import * as NativeTelemetryClient from "./NativeTelemetryClient.ts";

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

const layerConfig = Config.layerTest(process.cwd(), { prefix: "host-gpu-" }).pipe(
  Layer.provide(NodeServices.layer),
);

function makeStaticProbes() {
  let reads = 0;
  return Layer.succeed(HostResources.HostSystemProbes, {
    realpath: (path) => Promise.resolve(path),
    statfs: () => Promise.resolve({ bavail: 512 * MiB, blocks: 1024 * MiB, bsize: 1 }),
    totalmem: () => 16 * GiB,
    freemem: () => 8 * GiB,
    loadavg: () => [0, 0, 0],
    availableParallelism: () => 8,
    cpus: () => {
      const elapsed = 100 * reads++;
      return Array.from({ length: 8 }, () => ({
        times: { user: elapsed * 0.2, nice: 0, sys: 0, idle: elapsed * 0.8, irq: 0 },
      }));
    },
  });
}

function makeFakeFs(options: {
  readonly files?: Readonly<Record<string, string>>;
  readonly dirs?: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly existingPaths?: ReadonlySet<string>;
}) {
  const files = options.files ?? {};
  const dirs = options.dirs ?? {};
  const existing = options.existingPaths ?? new Set<string>();
  return FileSystem.layerNoop({
    readDirectory: (path) => {
      const entries = dirs[path];
      if (!entries) {
        return Effect.fail(
          PlatformError.systemError({
            _tag: "NotFound",
            module: "FileSystem",
            method: "readDirectory",
            pathOrDescriptor: path,
          }),
        );
      }
      return Effect.succeed([...entries]);
    },
    readFileString: (path) => {
      if (!Object.hasOwn(files, path)) {
        return Effect.fail(
          PlatformError.systemError({
            _tag: "NotFound",
            module: "FileSystem",
            method: "readFileString",
            pathOrDescriptor: path,
          }),
        );
      }
      return Effect.succeed(files[path]!);
    },
    exists: (path) =>
      Effect.succeed(existing.has(path) || Object.hasOwn(files, path) || Object.hasOwn(dirs, path)),
  });
}

function makeSpawner(
  handler: (command: string) => Effect.Effect<string, PlatformError.PlatformError>,
) {
  return Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      if (command._tag !== "StandardCommand") {
        return Effect.die("unexpected command");
      }
      const exitCode = Effect.succeed(ChildProcessSpawner.ExitCode(0));
      return handler(command.command).pipe(
        Effect.map((stdout) =>
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode,
            exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited" as const, code })),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.encodeText(Stream.make(stdout)),
            stderr: Stream.empty,
            all: Stream.encodeText(Stream.make(stdout)),
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        ),
      );
    }),
  );
}

describe("HostGpuSampler parsers", () => {
  it("parses nvidia-smi CSV and prefers the discrete GPU with higher VRAM", () => {
    const parsed = parseNvidiaSmiOutput(
      ["12, 512, 4096, NVIDIA T400", "67, 8192, 24576, NVIDIA GeForce RTX 4090"].join("\n"),
    );
    expect(parsed).toEqual({
      utilization: 0.67,
      vramUsedBytes: 8192 * MiB,
      vramTotalBytes: 24576 * MiB,
      name: "NVIDIA GeForce RTX 4090",
    });
  });

  it("handles unavailable utilization and ignores malformed rows in nvidia-smi CSV", () => {
    expect(parseNvidiaSmiOutput("invalid line")).toBeNull();
    expect(parseNvidiaSmiOutput("[N/A], 1024, 8192, NVIDIA L4")).toEqual({
      utilization: null,
      vramUsedBytes: 1024 * MiB,
      vramTotalBytes: 8192 * MiB,
      name: "NVIDIA L4",
    });
  });

  it("parses macOS ioreg IOAccelerator output", () => {
    const sample = `
+-o AGXAcceleratorG15C  <class AGXAcceleratorG15C, id 0x1000004f8>
  {
    "model" = "Apple M3 Max"
    "PerformanceStatistics" = {"Alloc system memory"=2147483648,"Device Utilization %"=34,"In use system memory"=1073741824}
  }
`;
    expect(parseDarwinIoAccelerator(sample)).toEqual({
      utilization: 0.34,
      name: "Apple M3 Max",
    });
  });
});

describe("HostGpuSampler runtime behavior", () => {
  it.effect("reads Linux DRM sysfs GPU utilization and VRAM without spawning", () =>
    Effect.gen(function* () {
      const host = yield* HostResources.HostResources;
      const fiber = yield* Effect.forkChild(host.read);
      yield* TestClock.adjust("200 millis");
      const snapshot = yield* Fiber.join(fiber);

      expect(snapshot.gpu).toEqual({
        utilization: 0.28,
        vramUsedBytes: 2 * GiB,
        vramTotalBytes: 16 * GiB,
      });
    }).pipe(
      Effect.provide(
        HostResources.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              makeFakeFs({
                dirs: { "/sys/class/drm": ["card0", "card1", "card1-DP-1"] },
                files: {
                  "/proc/meminfo": `MemTotal: ${16 * 1024 * 1024} kB\nMemAvailable: ${8 * 1024 * 1024} kB\n`,
                  "/sys/class/drm/card0/device/power/runtime_status": "suspended\n",
                  "/sys/class/drm/card0/device/vendor": "0x1002\n",
                  "/sys/class/drm/card0/device/gpu_busy_percent": "99\n",
                  "/sys/class/drm/card0/device/mem_info_vram_used": `${256 * MiB}\n`,
                  "/sys/class/drm/card0/device/mem_info_vram_total": `${512 * MiB}\n`,
                  "/sys/class/drm/card1/device/power/runtime_status": "active\n",
                  "/sys/class/drm/card1/device/vendor": "0x1002\n",
                  "/sys/class/drm/card1/device/gpu_busy_percent": "28\n",
                  "/sys/class/drm/card1/device/mem_info_vram_used": `${2 * GiB}\n`,
                  "/sys/class/drm/card1/device/mem_info_vram_total": `${16 * GiB}\n`,
                },
              }),
              Layer.succeed(HostProcess.Platform, "linux"),
              makeStaticProbes(),
              NativeTelemetryClient.layerTest(),
              layerConfig,
              Layer.succeed(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make(() => Effect.die("unexpected spawn on AMD DRM linux")),
              ),
            ),
          ),
        ),
      ),
    ),
  );

  it.effect("prefers NVIDIA dGPU via nvidia-smi on hybrid Linux hosts with an iGPU", () => {
    const commands: Array<string> = [];
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const readFile = (path: string) =>
        fs.readFileString(path).pipe(Effect.orElseSucceed(() => ""));
      const { sampleGpu } = yield* makeHostGpuSampler({ readFile });
      const gpu = yield* sampleGpu;

      expect(commands).toEqual(["nvidia-smi"]);
      expect(gpu).toEqual({
        utilization: 0.64,
        vramUsedBytes: 4096 * MiB,
        vramTotalBytes: 16384 * MiB,
        name: "NVIDIA RTX 4080",
      });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makeFakeFs({
            dirs: { "/sys/class/drm": ["card0", "card1"] },
            files: {
              "/sys/class/drm/card0/device/power/runtime_status": "active\n",
              "/sys/class/drm/card0/device/vendor": "0x1002\n",
              "/sys/class/drm/card0/device/gpu_busy_percent": "3\n",
              "/sys/class/drm/card0/device/mem_info_vram_used": `${128 * MiB}\n`,
              "/sys/class/drm/card0/device/mem_info_vram_total": `${512 * MiB}\n`,
              "/sys/class/drm/card1/device/power/runtime_status": "active\n",
              "/sys/class/drm/card1/device/vendor": "0x10de\n",
            },
          }),
          Layer.succeed(HostProcess.Platform, "linux"),
          Layer.succeed(HostProcess.Environment, {}),
          makeSpawner((command) => {
            commands.push(command);
            return Effect.succeed("64, 4096, 16384, NVIDIA RTX 4080\n");
          }),
        ),
      ),
    );
  });

  it.effect("does not wake a runtime-suspended NVIDIA dGPU on hybrid Linux laptops", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const readFile = (path: string) =>
        fs.readFileString(path).pipe(Effect.orElseSucceed(() => ""));
      const { sampleGpu } = yield* makeHostGpuSampler({ readFile });
      const gpu = yield* sampleGpu;

      expect(gpu).toEqual({
        utilization: 0.05,
        vramUsedBytes: 128 * MiB,
        vramTotalBytes: 512 * MiB,
      });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makeFakeFs({
            dirs: { "/sys/class/drm": ["card0", "card1"] },
            existingPaths: new Set(["/proc/driver/nvidia/version"]),
            files: {
              "/sys/class/drm/card0/device/power/runtime_status": "active\n",
              "/sys/class/drm/card0/device/vendor": "0x1002\n",
              "/sys/class/drm/card0/device/gpu_busy_percent": "5\n",
              "/sys/class/drm/card0/device/mem_info_vram_used": `${128 * MiB}\n`,
              "/sys/class/drm/card0/device/mem_info_vram_total": `${512 * MiB}\n`,
              "/sys/class/drm/card1/device/power/runtime_status": "suspended\n",
              "/sys/class/drm/card1/device/vendor": "0x10de\n",
            },
          }),
          Layer.succeed(HostProcess.Platform, "linux"),
          Layer.succeed(HostProcess.Environment, {}),
          Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() => Effect.die("woke suspended NVIDIA dGPU")),
          ),
        ),
      ),
    ),
  );

  it.effect("does not spawn nvidia-smi on WSL when /dev/dxg exists without WSL nvidia-smi", () =>
    Effect.gen(function* () {
      const { sampleGpu } = yield* makeHostGpuSampler({
        readFile: () => Effect.succeed(""),
      });
      assert.isNull(yield* sampleGpu);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makeFakeFs({
            existingPaths: new Set(["/dev/dxg"]),
          }),
          Layer.succeed(HostProcess.Platform, "linux"),
          Layer.succeed(HostProcess.Environment, {}),
          Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() => Effect.die("unexpected spawn on non-NVIDIA WSL")),
          ),
        ),
      ),
    ),
  );

  it.effect("reads macOS GPU utilization via ioreg and caches subprocess probes for 15s", () => {
    let spawns = 0;
    return Effect.gen(function* () {
      const { sampleGpu } = yield* makeHostGpuSampler({
        readFile: () => Effect.succeed(""),
      });
      const first = yield* sampleGpu;
      expect(first).toEqual({
        utilization: 0.22,
        name: "Apple M4 Pro",
      });
      expect(spawns).toBe(1);

      yield* TestClock.adjust("10 seconds");
      const cached = yield* sampleGpu;
      expect(cached).toEqual(first);
      expect(spawns).toBe(1);

      yield* TestClock.adjust("6 seconds");
      const refreshed = yield* sampleGpu;
      expect(refreshed).toEqual(first);
      expect(spawns).toBe(2);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makeFakeFs({}),
          Layer.succeed(HostProcess.Platform, "darwin"),
          Layer.succeed(HostProcess.Environment, {}),
          makeSpawner((command) => {
            spawns += 1;
            expect(command).toBe("/usr/sbin/ioreg");
            return Effect.succeed(
              '+-o AGXAccelerator <class AGXAccelerator>\n  {\n    "model" = "Apple M4 Pro"\n    "PerformanceStatistics" = {"Device Utilization %"=22}\n  }\n',
            );
          }),
        ),
      ),
    );
  });

  it.effect(
    "returns null after timeout when a subprocess probe hangs without blocking callers",
    () =>
      Effect.gen(function* () {
        let spawns = 0;
        const layer = Layer.mergeAll(
          makeFakeFs({
            existingPaths: new Set(["C:\\Windows\\System32\\nvidia-smi.exe"]),
          }),
          Layer.succeed(HostProcess.Platform, "win32"),
          Layer.succeed(HostProcess.Environment, { SystemRoot: "C:\\Windows" }),
          Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() => {
              spawns += 1;
              return Effect.never;
            }),
          ),
        );
        yield* Effect.gen(function* () {
          const { sampleGpu } = yield* makeHostGpuSampler({
            readFile: () => Effect.succeed(""),
          });
          const fiber = yield* Effect.forkChild(sampleGpu);
          yield* TestClock.adjust("1 second");
          assert.isNull(yield* Fiber.join(fiber));
          expect(spawns).toBe(1);

          yield* TestClock.adjust("5 seconds");
          assert.isNull(yield* sampleGpu);
          expect(spawns).toBe(1);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("backs off for 60s after a failed subprocess probe and recovers afterwards", () =>
    Effect.gen(function* () {
      let spawns = 0;
      let shouldFail = true;
      const layer = Layer.mergeAll(
        makeFakeFs({
          existingPaths: new Set(["C:\\Windows\\System32\\nvidia-smi.exe"]),
        }),
        Layer.succeed(HostProcess.Platform, "win32"),
        Layer.succeed(HostProcess.Environment, { SystemRoot: "C:\\Windows" }),
        makeSpawner(() => {
          spawns += 1;
          if (shouldFail) {
            return Effect.fail(
              PlatformError.systemError({
                _tag: "NotFound",
                module: "ChildProcess",
                method: "spawn",
              }),
            );
          }
          return Effect.succeed("45, 2048, 8192, NVIDIA RTX 4060\n");
        }),
      );
      yield* Effect.gen(function* () {
        const { sampleGpu } = yield* makeHostGpuSampler({
          readFile: () => Effect.succeed(""),
        });
        assert.isNull(yield* sampleGpu);
        expect(spawns).toBe(1);

        shouldFail = false;
        yield* TestClock.adjust("30 seconds");
        assert.isNull(yield* sampleGpu);
        expect(spawns).toBe(1);

        yield* TestClock.adjust("31 seconds");
        const recovered = yield* sampleGpu;
        expect(spawns).toBe(2);
        expect(recovered).toEqual({
          utilization: 0.45,
          vramUsedBytes: 2048 * MiB,
          vramTotalBytes: 8192 * MiB,
          name: "NVIDIA RTX 4060",
        });
      }).pipe(Effect.provide(layer));
    }),
  );
});
