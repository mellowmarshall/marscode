import { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadShellSnapshot,
} from "@t3tools/contracts/orchestrationV2";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import { makeHostGpuGuardController, startHostGpuGuard } from "./HostGpuGuard.ts";
import type { HostGpuHealthSnapshot } from "./HostGpuProbe.ts";
import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";

type SendToThreadResult = Effect.Success<
  ReturnType<ThreadManagement.ThreadManagementService["Service"]["sendToThread"]>
>;

function makeShell(input: {
  readonly id: string;
  readonly activeRunId: string | null;
  readonly archived?: boolean;
}): OrchestrationV2ThreadShell {
  return {
    id: ThreadId.make(input.id),
    projectId: ProjectId.make("project-1"),
    activeRunId: input.activeRunId === null ? null : RunId.make(input.activeRunId),
    archivedAt: input.archived ? "2026-12-01T00:00:00.000Z" : null,
  } as unknown as OrchestrationV2ThreadShell;
}

const elevatedConcurrent: HostGpuHealthSnapshot = {
  sampledAt: 1000,
  severity: "elevated",
  reason: "concurrent_compute",
  activeProcesses: [
    { pid: 101, comm: "worker_a", vramBytes: 512 * 1024 * 1024, queues: 4 },
    { pid: 102, comm: "worker_b", vramBytes: 512 * 1024 * 1024, queues: 4 },
  ],
  activeQueueProcesses: [
    { pid: 101, comm: "worker_a", vramBytes: 512 * 1024 * 1024, queues: 4 },
    { pid: 102, comm: "worker_b", vramBytes: 512 * 1024 * 1024, queues: 4 },
  ],
  kernelSignals: [],
  totalVramBytes: 1024 * 1024 * 1024,
  totalQueues: 8,
};

const elevatedOversubscribed: HostGpuHealthSnapshot = {
  ...elevatedConcurrent,
  reason: "runlist_oversubscribed",
  kernelSignals: [
    { kind: "oversubscribed", count: 3, sample: "Runlist is getting oversubscribed" },
  ],
};

const severeFault: HostGpuHealthSnapshot = {
  ...elevatedOversubscribed,
  severity: "severe",
  reason: "kernel_fault",
  kernelSignals: [{ kind: "gpu_hang", count: 1, sample: "HW Exception: GPU Hang" }],
};

describe("HostGpuGuard", () => {
  it.effect(
    "alerts active threads once per episode, escalates, suppresses downgrades, and resets on recovery",
    () =>
      Effect.gen(function* () {
        const current = yield* Ref.make<HostGpuHealthSnapshot | null>(elevatedConcurrent);
        const sent = yield* Ref.make<
          Array<{ readonly threadId: string; readonly summary: string; readonly mode: string }>
        >([]);
        const failingThread = yield* Ref.make<string | null>("thread-fail");
        const shells: ReadonlyArray<OrchestrationV2ThreadShell> = [
          makeShell({ id: "thread-live", activeRunId: "run-1" }),
          makeShell({ id: "thread-fail", activeRunId: "run-2" }),
          makeShell({ id: "thread-idle", activeRunId: null }),
          makeShell({ id: "thread-archived", activeRunId: "run-3", archived: true }),
          makeShell({ id: "ship-queue-system", activeRunId: "run-4" }),
        ];

        const controller = makeHostGpuGuardController({
          readSnapshot: Ref.get(current),
          threads: {
            getShellSnapshot: () =>
              Effect.succeed({
                schemaVersion: 1,
                snapshotSequence: 1,
                threads: shells,
                archivedThreads: [],
              } as unknown as OrchestrationV2ThreadShellSnapshot),
            sendToThread: (input) =>
              Effect.gen(function* () {
                const failId = yield* Ref.get(failingThread);
                if (input.threadId === failId) {
                  return yield* Effect.fail("delivery failed" as never);
                }
                yield* Ref.update(sent, (rows) => [
                  ...rows,
                  {
                    threadId: input.threadId,
                    summary: input.notification?.summary ?? "",
                    mode: input.mode,
                  },
                ]);
                return {} as SendToThreadResult;
              }),
          },
        });

        const first = yield* controller.tick;
        expect(first).toEqual({ severity: "elevated", delivered: 1, skipped: 0, failed: 1 });
        expect(yield* Ref.get(sent)).toEqual([
          {
            threadId: "thread-live",
            summary: "Host GPU: concurrent compute detected",
            mode: "auto",
          },
        ]);

        yield* Ref.set(failingThread, null);
        const second = yield* controller.tick;
        expect(second).toEqual({ severity: "elevated", delivered: 1, skipped: 1, failed: 0 });

        yield* TestClock.adjust("10 minutes");
        const unchanged = yield* controller.tick;
        expect(unchanged).toEqual({ severity: "elevated", delivered: 0, skipped: 2, failed: 0 });

        yield* Ref.set(current, elevatedOversubscribed);
        const escalatedReason = yield* controller.tick;
        expect(escalatedReason).toEqual({
          severity: "elevated",
          delivered: 2,
          skipped: 0,
          failed: 0,
        });

        yield* Ref.set(current, elevatedConcurrent);
        const downgrade = yield* controller.tick;
        expect(downgrade).toEqual({ severity: "elevated", delivered: 0, skipped: 2, failed: 0 });

        yield* Ref.set(current, severeFault);
        const escalatedSeverity = yield* controller.tick;
        expect(escalatedSeverity).toEqual({
          severity: "severe",
          delivered: 2,
          skipped: 0,
          failed: 0,
        });

        yield* TestClock.adjust("10 minutes");
        const stillSevere = yield* controller.tick;
        expect(stillSevere).toEqual({ severity: "severe", delivered: 0, skipped: 2, failed: 0 });

        yield* Ref.set(current, null);
        const flap = yield* controller.tick;
        expect(flap).toEqual({ severity: "none", delivered: 0, skipped: 0, failed: 0 });
        expect(controller.sentCount()).toBe(2);

        yield* Ref.set(current, severeFault);
        const afterFlap = yield* controller.tick;
        expect(afterFlap).toEqual({ severity: "severe", delivered: 0, skipped: 2, failed: 0 });

        yield* Ref.set(current, null);
        for (let i = 0; i < 3; i += 1) {
          yield* controller.tick;
          expect(controller.sentCount()).toBe(2);
        }
        const recovered = yield* controller.tick;
        expect(recovered).toEqual({ severity: "none", delivered: 0, skipped: 0, failed: 0 });
        expect(controller.sentCount()).toBe(0);

        yield* TestClock.adjust("1 second");
        yield* Ref.set(current, elevatedConcurrent);
        const newEpisode = yield* controller.tick;
        expect(newEpisode).toEqual({ severity: "elevated", delivered: 2, skipped: 0, failed: 0 });
      }),
  );

  it.effect("bounds slow sends with timeout and enforces maxThreadsPerTick cap", () =>
    Effect.gen(function* () {
      const sentCount = yield* Ref.make(0);
      const controller = makeHostGpuGuardController({
        readSnapshot: Effect.succeed(elevatedConcurrent),
        sendTimeoutMs: 50,
        maxThreadsPerTick: 2,
        threads: {
          getShellSnapshot: () =>
            Effect.succeed({
              schemaVersion: 1,
              snapshotSequence: 1,
              threads: [
                makeShell({ id: "t-hang", activeRunId: "r1" }),
                makeShell({ id: "t-ok", activeRunId: "r2" }),
                makeShell({ id: "t-capped", activeRunId: "r3" }),
              ],
              archivedThreads: [],
            } as unknown as OrchestrationV2ThreadShellSnapshot),
          sendToThread: (input) =>
            input.threadId === "t-hang"
              ? Effect.never
              : Ref.update(sentCount, (n) => n + 1).pipe(Effect.as({} as SendToThreadResult)),
        },
      });
      const fiber = yield* Effect.forkChild(controller.tick);
      yield* TestClock.adjust("60 millis");
      const result = yield* Fiber.join(fiber);
      expect(result).toEqual({ severity: "elevated", delivered: 1, skipped: 1, failed: 1 });
      expect(yield* Ref.get(sentCount)).toBe(1);
    }),
  );

  it.effect("stays completely disabled when KFD sysfs is absent", () =>
    startHostGpuGuard({ kfdProcRoot: "/nonexistent/kfd/proc/path" }).pipe(
      Effect.scoped,
      Effect.provide(NodeServices.layer),
      Effect.provideService(HostProcess.Platform, "linux"),
    ),
  );
});
