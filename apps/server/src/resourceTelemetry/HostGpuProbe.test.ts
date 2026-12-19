import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";

import {
  classifyHostGpuHealth,
  formatHostGpuAlertMessage,
  gpuAlertEpisodeKey,
  makeHostGpuProbe,
  parseKernelGpuSignals,
} from "./HostGpuProbe.ts";

const writeKfdProcess = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  kfdRoot: string,
  procRoot: string,
  input: {
    readonly pid: number;
    readonly comm: string;
    readonly vramFiles: Readonly<Record<string, string>>;
    readonly queues: number;
  },
) {
  const kfdDir = path.join(kfdRoot, String(input.pid));
  const queuesDir = path.join(kfdDir, "queues");
  yield* fs.makeDirectory(queuesDir, { recursive: true });
  for (let i = 0; i < input.queues; i += 1) {
    yield* fs.makeDirectory(path.join(queuesDir, String(i)), { recursive: true });
  }
  for (const [name, value] of Object.entries(input.vramFiles)) {
    yield* fs.writeFileString(path.join(kfdDir, name), `${value}\n`);
  }
  const procDir = path.join(procRoot, String(input.pid));
  yield* fs.makeDirectory(procDir, { recursive: true });
  yield* fs.writeFileString(path.join(procDir, "comm"), `${input.comm}\n`);
});

describe("HostGpuProbe", () => {
  it("parses GPU-scoped signals and rejects unrelated words and reset recovery lines", () => {
    const log = [
      "amdgpu: Runlist is getting oversubscribed due to too many queues. Expect reduced ROCm performance.",
      "amdgpu: Runlist is getting oversubscribed due to too many queues. Expect reduced ROCm performance.",
      "amdgpu 0000:2d:00.0: amdgpu: ring comp_1.2.1 timeout, signaled seq=10, emitted seq=12",
      "amdgpu: HW Exception by GPU node-1 (reason :GPU Hang)",
      "amdgpu 0000:2d:00.0: amdgpu: GPU reset begin!",
      "amdgpu 0000:2d:00.0: amdgpu: GPU reset begin, pending jobs",
      "amdgpu 0000:2d:00.0: amdgpu: GPU reset incomplete, device lost",
      "amdgpu 0000:2d:00.0: amdgpu: GPU reset succeeded, trying to resume",
      "amdgpu 0000:2d:00.0: amdgpu: GPU reset completed",
      "amdgpu 0000:2d:00.0: amdgpu: GPU reset end with ret = 0",
      "amdgpu 0000:2d:00.0: amdgpu: VRAM is lost due to GPU reset!",
      "systemd-udevd: registering device hit timeout",
      "net0: recovering from link timeout",
      "amdgpu: recovering from link timeout",
      "docker0: port 1 entered disabled state",
      "string parser timeout reached",
      "Runlist is getting oversubscribed without driver prefix",
    ].join("\n");

    const signals = parseKernelGpuSignals(log);
    const byKind = new Map(signals.map((signal) => [signal.kind, signal]));
    expect(byKind.get("oversubscribed")?.count).toBe(2);
    expect(byKind.get("ring_timeout")?.count).toBe(1);
    expect(byKind.get("gpu_hang")?.count).toBe(1);
    expect(byKind.get("gpu_reset")?.count).toBe(3);
    expect(byKind.get("vram_lost")?.count).toBe(1);
    expect(signals).toHaveLength(5);
  });

  it("ignores idle zero-queue processes and VRAM-only daemons when classifying contention", () => {
    const calm = classifyHostGpuHealth({
      sampledAt: 1000,
      processes: [
        { pid: 10, comm: "idle_daemon", vramBytes: 0, queues: 0 },
        { pid: 11, comm: "cached_server", vramBytes: 2 * 1024 * 1024 * 1024, queues: 0 },
        { pid: 12, comm: "compute_worker", vramBytes: 512 * 1024 * 1024, queues: 4 },
      ],
      kernelSignals: [],
    });
    expect(calm.severity).toBe("none");
    expect(calm.reason).toBe("none");
    expect(calm.activeProcesses.map((proc) => proc.pid)).toEqual([12, 11]);
    expect(calm.activeQueueProcesses.map((proc) => proc.pid)).toEqual([12]);

    const concurrent = classifyHostGpuHealth({
      sampledAt: 1000,
      processes: [
        { pid: 10, comm: "idle_daemon", vramBytes: 0, queues: 0 },
        { pid: 12, comm: "compute_worker", vramBytes: 512 * 1024 * 1024, queues: 4 },
        { pid: 13, comm: "gpu_bench", vramBytes: 768 * 1024 * 1024, queues: 4 },
      ],
      kernelSignals: [],
    });
    expect(concurrent.severity).toBe("elevated");
    expect(concurrent.reason).toBe("concurrent_compute");
    expect(concurrent.totalQueues).toBe(8);
    expect(formatHostGpuAlertMessage(concurrent)).toContain(
      "gpu_bench(pid=13, queues=4, vram=768MiB)",
    );
    expect(formatHostGpuAlertMessage(concurrent)).not.toContain("idle_daemon");
  });

  it("escalates sustained oversubscription with multiple queue owners and kernel faults to severe", () => {
    const sustained = classifyHostGpuHealth({
      sampledAt: 2000,
      processes: [
        { pid: 21, comm: "worker_a", vramBytes: 100 * 1024 * 1024, queues: 4 },
        { pid: 22, comm: "worker_b", vramBytes: 200 * 1024 * 1024, queues: 4 },
      ],
      kernelSignals: [
        { kind: "oversubscribed", count: 10, sample: "Runlist is getting oversubscribed" },
      ],
    });
    expect(sustained.severity).toBe("severe");
    expect(sustained.reason).toBe("runlist_oversubscribed");
    expect(gpuAlertEpisodeKey(sustained)).toBe("severe:runlist_oversubscribed:oversubscribed");

    const fault = classifyHostGpuHealth({
      sampledAt: 3000,
      processes: [],
      kernelSignals: [{ kind: "ring_timeout", count: 1, sample: "ring comp_1.2.1 timeout" }],
    });
    expect(fault.severity).toBe("severe");
    expect(fault.reason).toBe("kernel_fault");
  });

  it.effect(
    "reads real KFD sysfs directory fixtures and fails open on missing sysfs or journal",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-gpu-probe-" });
          const kfdRoot = path.join(tmp, "kfd", "proc");
          const procRoot = path.join(tmp, "proc");
          yield* writeKfdProcess(fs, path, kfdRoot, procRoot, {
            pid: 100,
            comm: "idle_mcp",
            vramFiles: { vram_1: "0" },
            queues: 0,
          });
          yield* writeKfdProcess(fs, path, kfdRoot, procRoot, {
            pid: 200,
            comm: "model_worker",
            vramFiles: { vram_1: "104857600", vram_2: "209715200" },
            queues: 4,
          });
          yield* writeKfdProcess(fs, path, kfdRoot, procRoot, {
            pid: 300,
            comm: "gpu_bench",
            vramFiles: { vram_1: "524288000" },
            queues: 4,
          });
          yield* fs.writeFileString(path.join(kfdRoot, "not-a-pid"), "ignored\n");

          const logReads = yield* Ref.make(0);
          const probe = yield* makeHostGpuProbe({
            kfdProcRoot: kfdRoot,
            procRoot,
            platform: "linux",
            readKernelLog: Ref.updateAndGet(logReads, (n) => n + 1).pipe(
              Effect.as("amdgpu: Runlist is getting oversubscribed due to too many queues."),
            ),
          });

          const first = yield* probe.read;
          expect(first).not.toBeNull();
          expect(first?.severity).toBe("elevated");
          expect(first?.reason).toBe("runlist_oversubscribed");
          expect(first?.activeProcesses.map((proc) => proc.pid)).toEqual([300, 200]);
          expect(first?.totalVramBytes).toBe(104857600 + 209715200 + 524288000);
          expect(first?.totalQueues).toBe(8);
          expect(yield* Ref.get(logReads)).toBe(1);

          const failedLogProbe = yield* makeHostGpuProbe({
            kfdProcRoot: kfdRoot,
            procRoot,
            platform: "linux",
            readKernelLog: Effect.die(new Error("journal unavailable")),
          });
          const degraded = yield* failedLogProbe.read;
          expect(degraded?.severity).toBe("elevated");
          expect(degraded?.reason).toBe("concurrent_compute");
          expect(degraded?.kernelSignals).toEqual([]);

          const missingProbe = yield* makeHostGpuProbe({
            kfdProcRoot: path.join(tmp, "missing-kfd"),
            procRoot,
            platform: "linux",
            readKernelLog: Ref.updateAndGet(logReads, (n) => n + 1).pipe(Effect.as("")),
          });
          expect(yield* missingProbe.read).toBeNull();
          expect(yield* Ref.get(logReads)).toBe(1);

          const darwinProbe = yield* makeHostGpuProbe({
            kfdProcRoot: kfdRoot,
            procRoot,
            platform: "darwin",
            readKernelLog: Ref.updateAndGet(logReads, (n) => n + 1).pipe(Effect.as("")),
          });
          expect(yield* darwinProbe.read).toBeNull();
          expect(yield* Ref.get(logReads)).toBe(1);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
