import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";

import { isSystemSentinelThread } from "../devtools/ServerApprovalThreadTarget.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import {
  DEFAULT_KFD_PROC_ROOT,
  formatHostGpuAlertMessage,
  gpuAlertEpisodeKey,
  makeHostGpuProbe,
  type HostGpuHealthSnapshot,
  type HostGpuReason,
  type HostGpuSeverity,
} from "./HostGpuProbe.ts";

const DEFAULT_POLL_INTERVAL_MS = 15_000;
const DEFAULT_SEND_TIMEOUT_MS = 5_000;
const DEFAULT_RECOVERY_TICKS = 4;
const MAX_THREADS_PER_TICK = 32;
const MAX_TRACKED_THREADS = 1_000;

const SEVERITY_RANK: Readonly<Record<HostGpuSeverity, number>> = {
  none: 0,
  elevated: 1,
  severe: 2,
};

const REASON_RANK: Readonly<Record<HostGpuReason, number>> = {
  none: 0,
  concurrent_compute: 1,
  runlist_oversubscribed: 2,
  kernel_fault: 3,
};

interface SentAlertRecord {
  readonly severity: HostGpuSeverity;
  readonly reason: HostGpuReason;
}

export interface HostGpuGuardTickResult {
  readonly severity: HostGpuSeverity;
  readonly delivered: number;
  readonly skipped: number;
  readonly failed: number;
}

export interface HostGpuGuardOptions {
  readonly kfdProcRoot?: string;
  readonly pollIntervalMs?: number;
  readonly sendTimeoutMs?: number;
  readonly recoveryTicksToClear?: number;
  readonly maxThreadsPerTick?: number;
  readonly maxTrackedThreads?: number;
}

function alertSummary(snapshot: HostGpuHealthSnapshot): string {
  if (snapshot.reason === "kernel_fault") return "Host GPU: kernel fault detected";
  if (snapshot.reason === "runlist_oversubscribed") {
    return "Host GPU: runlist oversubscribed";
  }
  return "Host GPU: concurrent compute detected";
}

function safeCommandId(threadId: ThreadId, episodeId: number, key: string): string {
  const sanitizedKey = key.replaceAll(/[^A-Za-z0-9._:-]+/g, "_");
  return `host-gpu:${threadId}:${episodeId}:${sanitizedKey}`;
}

export function makeHostGpuGuardController(input: {
  readonly readSnapshot: Effect.Effect<HostGpuHealthSnapshot | null>;
  readonly threads: Pick<
    ThreadManagement.ThreadManagementService["Service"],
    "getShellSnapshot" | "sendToThread"
  >;
  readonly sendTimeoutMs?: number;
  readonly recoveryTicksToClear?: number;
  readonly maxThreadsPerTick?: number;
  readonly maxTrackedThreads?: number;
}) {
  const sendTimeoutMs = input.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
  const recoveryTicksToClear = Math.max(1, input.recoveryTicksToClear ?? DEFAULT_RECOVERY_TICKS);
  const maxThreadsPerTick = input.maxThreadsPerTick ?? MAX_THREADS_PER_TICK;
  const maxTrackedThreads = input.maxTrackedThreads ?? MAX_TRACKED_THREADS;
  const sentByThread = new Map<string, SentAlertRecord>();
  let episodeId = 0;
  let episodeActive = false;
  let calmTicks = 0;

  const trimTracked = () => {
    if (sentByThread.size <= maxTrackedThreads) return;
    const overflow = sentByThread.size - maxTrackedThreads;
    let removed = 0;
    for (const threadId of sentByThread.keys()) {
      sentByThread.delete(threadId);
      removed += 1;
      if (removed >= overflow) break;
    }
  };

  const tick: Effect.Effect<HostGpuGuardTickResult> = Effect.gen(function* () {
    const snapshot = yield* input.readSnapshot;
    if (snapshot === null || snapshot.severity === "none") {
      if (episodeActive) {
        calmTicks += 1;
        if (calmTicks >= recoveryTicksToClear) {
          episodeActive = false;
          calmTicks = 0;
          sentByThread.clear();
        }
      }
      return { severity: "none", delivered: 0, skipped: 0, failed: 0 };
    }

    calmTicks = 0;
    if (!episodeActive) {
      episodeActive = true;
      episodeId = Math.max(episodeId + 1, yield* Clock.currentTimeMillis);
      sentByThread.clear();
    }

    const shellSnapshot = yield* input.threads
      .getShellSnapshot({ location: "active", activityCandidatesOnly: true })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Host GPU guard failed to list active threads", { cause }).pipe(
            Effect.as(null),
          ),
        ),
      );
    if (shellSnapshot === null) {
      return { severity: snapshot.severity, delivered: 0, skipped: 0, failed: 0 };
    }

    const key = gpuAlertEpisodeKey(snapshot);
    const message = formatHostGpuAlertMessage(snapshot);
    const summary = alertSummary(snapshot);
    const outcome = snapshot.severity === "severe" ? "failed" : "updated";

    let delivered = 0;
    let skipped = 0;
    let failed = 0;
    let attempted = 0;

    for (const shell of shellSnapshot.threads) {
      if (shell.archivedAt !== null || shell.activeRunId === null) continue;
      if (isSystemSentinelThread(shell.id)) continue;
      const previous = sentByThread.get(shell.id);
      const escalated =
        previous !== undefined &&
        (SEVERITY_RANK[snapshot.severity] > SEVERITY_RANK[previous.severity] ||
          REASON_RANK[snapshot.reason] > REASON_RANK[previous.reason]);
      if (previous !== undefined && !escalated) {
        skipped += 1;
        continue;
      }
      if (attempted >= maxThreadsPerTick) {
        skipped += 1;
        continue;
      }
      attempted += 1;
      const id = safeCommandId(shell.id, episodeId, key);
      const ok = yield* input.threads
        .sendToThread({
          projectId: shell.projectId,
          commandId: CommandId.make(id),
          threadId: shell.id,
          messageId: MessageId.make(id),
          text: message,
          notification: {
            source: { kind: "system" },
            outcome,
            summary,
            detail: message,
          },
          attachments: [],
          mode: "auto",
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          Effect.timeout(`${sendTimeoutMs} millis`),
          Effect.as(true),
          Effect.catchCause((cause) =>
            Effect.logWarning("Host GPU alert was not delivered", {
              threadId: shell.id,
              cause,
            }).pipe(Effect.as(false)),
          ),
        );
      if (ok) {
        sentByThread.set(shell.id, {
          severity: snapshot.severity,
          reason: snapshot.reason,
        });
        delivered += 1;
      } else {
        failed += 1;
      }
    }

    trimTracked();
    return { severity: snapshot.severity, delivered, skipped, failed };
  });

  return { tick, sentCount: () => sentByThread.size };
}

export const startHostGpuGuard = Effect.fn("HostGpuGuard.start")(function* (
  options?: HostGpuGuardOptions,
) {
  const platform = yield* HostProcess.Platform;
  if (platform !== "linux") return;
  const fs = yield* FileSystem.FileSystem;
  const kfdProcRoot = options?.kfdProcRoot ?? DEFAULT_KFD_PROC_ROOT;
  const exists = yield* fs.exists(kfdProcRoot).pipe(Effect.orElseSucceed(() => false));
  if (!exists) return;

  const threadsOpt = yield* Effect.serviceOption(ThreadManagement.ThreadManagementService);
  if (Option.isNone(threadsOpt)) return;

  const pollIntervalMs = options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const probe = yield* makeHostGpuProbe({
    kfdProcRoot,
    platform,
  });
  const controller = makeHostGpuGuardController({
    readSnapshot: probe.read,
    threads: threadsOpt.value,
    ...(options?.sendTimeoutMs === undefined ? {} : { sendTimeoutMs: options.sendTimeoutMs }),
    ...(options?.recoveryTicksToClear === undefined
      ? {}
      : { recoveryTicksToClear: options.recoveryTicksToClear }),
    ...(options?.maxThreadsPerTick === undefined
      ? {}
      : { maxThreadsPerTick: options.maxThreadsPerTick }),
    ...(options?.maxTrackedThreads === undefined
      ? {}
      : { maxTrackedThreads: options.maxTrackedThreads }),
  });
  yield* Effect.repeat(
    controller.tick.pipe(
      Effect.catchCause((cause) => Effect.logWarning("Host GPU guard tick failed", { cause })),
    ),
    Schedule.spaced(`${pollIntervalMs} millis`),
  ).pipe(Effect.forkScoped);
});
