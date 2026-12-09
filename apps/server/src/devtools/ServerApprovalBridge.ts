import {
  CommandId,
  RuntimeRequestId,
  type ProviderApprovalDecision,
  type ThreadId,
} from "@t3tools/contracts";
import type { GuardBrokerEvent, PendingGuardRequest } from "@t3tools/guard-protocol/protocol";
import { resolveQueueRoot } from "@t3tools/ship-queue/cli";
import type { DepRepoSummary } from "@t3tools/ship-queue/depsTypes";
import { cancelRequested, isEnded, readJob } from "@t3tools/ship-queue/jobStore";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as RuntimeRequestService from "../orchestration-v2/RuntimeRequestService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { readApprovalPluginFlags } from "../plugins/PluginGate.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import type { GuardGrantBroker } from "./GuardGrantBroker.ts";
import {
  applyDepApprovalDecision,
  collectDesiredDepHolds,
  mapNativeDepDecision,
  presentDepHoldRequest,
  ServerApprovalActionError,
  watchShipQueueDepDirs,
} from "./ServerApprovalDepSync.ts";
import {
  mapNativeGuardDecision,
  parseGuardNativeRequestId,
  presentGuardRequest,
} from "./ServerApprovalPresentation.ts";
import { makeApprovalThreadResolver } from "./ServerApprovalThreadTarget.ts";

interface TrackedGuardApproval {
  readonly guardRequestId: string;
  readonly nativeRequestId: RuntimeRequestId;
  readonly threadId: ThreadId;
  readonly request: PendingGuardRequest;
  readonly offeredDecisions: ReadonlySet<ProviderApprovalDecision>;
}

interface TrackedDepApproval {
  readonly holdKey: string;
  readonly nativeRequestId: RuntimeRequestId;
  readonly threadId: ThreadId;
  readonly hold: DepRepoSummary;
  readonly canApprove: boolean;
  readonly canReject: boolean;
  readonly offeredDecisions: ReadonlySet<ProviderApprovalDecision>;
}

export interface ServerApprovalBridgeHandle {
  readonly syncDepHolds: () => void;
  readonly reconcileNow: Effect.Effect<void>;
}

export const startServerApprovalBridge = Effect.fn("ServerApprovalBridge.start")(function* (input: {
  readonly broker: GuardGrantBroker;
  readonly shipQueueRootOverride?: string | undefined;
}): Effect.fn.Return<ServerApprovalBridgeHandle | undefined, never, Scope.Scope> {
  const threadsOpt = yield* Effect.serviceOption(ThreadManagement.ThreadManagementService);
  const runtimeRequestsOpt = yield* Effect.serviceOption(
    RuntimeRequestService.RuntimeRequestServiceV2,
  );
  if (Option.isNone(threadsOpt) || Option.isNone(runtimeRequestsOpt)) {
    return undefined;
  }

  const threads = threadsOpt.value;
  const runtimeRequests = runtimeRequestsOpt.value;
  const projectionsOpt = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const startupOpt = yield* Effect.serviceOption(ServerRuntimeStartup.ServerRuntimeStartup);
  const resolver = yield* makeApprovalThreadResolver(threads);
  const services = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(services);

  const trackedGuards = new Map<string, TrackedGuardApproval>();
  const openingGuards = new Set<string>();
  const guardOpenAttempts = new Map<string, number>();
  const earlyClosedGuards = new Map<string, "approved" | "denied" | "expired" | "disconnected">();
  const trackedDepsByHoldKey = new Map<string, TrackedDepApproval>();
  const trackedDepsByNativeId = new Map<RuntimeRequestId, TrackedDepApproval>();
  const depSyncLock = yield* Semaphore.make(1);
  const guardReconcileLock = yield* Semaphore.make(1);
  const bootTag = (yield* Clock.currentTimeMillis).toString(36);
  let depOpenSeq = 0;
  let commandSeq = 0;

  const awaitStartupReady = Option.isSome(startupOpt)
    ? startupOpt.value.awaitCommandReady.pipe(Effect.ignore)
    : Effect.void;

  const nextCommandId = (tag: string) =>
    Clock.currentTimeMillis.pipe(
      Effect.map((ms) => {
        commandSeq += 1;
        return CommandId.make(`server-approval:${tag}:${ms}:${commandSeq}`);
      }),
    );

  const isRuntimeRequestPending = Effect.fn("ServerApprovalBridge.isRuntimeRequestPending")(
    function* (threadId: ThreadId, requestId: RuntimeRequestId) {
      if (Option.isNone(projectionsOpt)) return true;
      const req = yield* projectionsOpt.value
        .getRuntimeRequest(threadId, requestId)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (req === undefined || (req.status !== "pending" && req.status !== "resolved")) {
        return false;
      }
      const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
      return shell !== null && shell.deletedAt === null;
    },
  );

  const closeGuardApproval = Effect.fn("ServerApprovalBridge.closeGuard")(function* (
    guardRequestId: string,
    brokerDecision: "approved" | "denied" | "expired" | "disconnected",
  ) {
    const tracked = trackedGuards.get(guardRequestId);
    if (!tracked) {
      if (openingGuards.has(guardRequestId)) {
        earlyClosedGuards.set(guardRequestId, brokerDecision);
      }
      return;
    }
    trackedGuards.delete(guardRequestId);
    guardOpenAttempts.delete(guardRequestId);
    earlyClosedGuards.delete(guardRequestId);
    const status =
      brokerDecision === "expired"
        ? ("expired" as const)
        : brokerDecision === "disconnected"
          ? ("cancelled" as const)
          : ("resolved" as const);
    const decision: ProviderApprovalDecision | undefined =
      brokerDecision === "approved"
        ? "accept"
        : brokerDecision === "denied"
          ? "decline"
          : undefined;
    yield* threads
      .dispatch({
        type: "server_approval.close",
        commandId: yield* nextCommandId(`close-guard-${guardRequestId}`),
        threadId: tracked.threadId,
        requestId: tracked.nativeRequestId,
        status,
        ...(decision === undefined ? {} : { decision }),
      })
      .pipe(Effect.ignore);
  });

  const openGuardApproval = Effect.fn("ServerApprovalBridge.openGuard")(function* (
    request: PendingGuardRequest,
  ) {
    yield* awaitStartupReady;
    if (trackedGuards.has(request.requestId) || openingGuards.has(request.requestId)) return;
    openingGuards.add(request.requestId);
    try {
      const threadId = yield* resolver.resolveTargetThread(request.threadId);
      if (threadId === null) return;
      if (earlyClosedGuards.has(request.requestId)) return;
      if (!input.broker.listPending().some((item) => item.requestId === request.requestId)) {
        return;
      }
      const attempt = guardOpenAttempts.get(request.requestId) ?? 0;
      guardOpenAttempts.set(request.requestId, attempt + 1);
      const spec = presentGuardRequest(request, attempt);
      const tracked: TrackedGuardApproval = {
        guardRequestId: request.requestId,
        nativeRequestId: spec.requestId,
        threadId,
        request,
        offeredDecisions: new Set(spec.options.map((opt) => opt.decision)),
      };
      trackedGuards.set(request.requestId, tracked);
      yield* threads
        .dispatch({
          type: "server_approval.open",
          commandId: yield* nextCommandId(`open-guard-${request.requestId}`),
          threadId,
          requestId: spec.requestId,
          requestKind: spec.requestKind,
          appName: spec.appName,
          prompt: spec.prompt,
          ...(spec.reason === undefined ? {} : { reason: spec.reason }),
          options: [...spec.options],
          ...(spec.expiresAt === undefined ? {} : { expiresAt: spec.expiresAt }),
        })
        .pipe(
          Effect.catch((err) => {
            trackedGuards.delete(request.requestId);
            return Effect.logWarning("Failed to open native guard approval", {
              guardRequestId: request.requestId,
              threadId,
              err,
            });
          }),
        );
      const deferredClose = earlyClosedGuards.get(request.requestId);
      if (deferredClose !== undefined) {
        yield* closeGuardApproval(request.requestId, deferredClose);
      }
    } finally {
      openingGuards.delete(request.requestId);
      earlyClosedGuards.delete(request.requestId);
    }
  });

  const queueRoot = input.shipQueueRootOverride ?? resolveQueueRoot(process.env);

  const reconcileTrackedGuardsEffect = Effect.fn("ServerApprovalBridge.reconcileGuards")(
    function* () {
      yield* awaitStartupReady;
      yield* guardReconcileLock.withPermits(1)(
        Effect.gen(function* () {
          for (const req of input.broker.listPending()) {
            if (req.guard !== "ship-queue" || !req.jobId) continue;
            const job = readJob(queueRoot, req.jobId);
            if (job !== null && (isEnded(job) || cancelRequested(queueRoot, req.jobId))) {
              input.broker.dismissPending(req.requestId, "ship-queue job ended");
            }
          }
          const pendingById = new Map(
            input.broker.listPending().map((req) => [req.requestId, req] as const),
          );
          for (const [guardRequestId, tracked] of trackedGuards.entries()) {
            if (openingGuards.has(guardRequestId)) continue;
            const liveReq = pendingById.get(guardRequestId);
            if (!liveReq) {
              yield* closeGuardApproval(guardRequestId, "disconnected");
              continue;
            }
            const stillPending = yield* isRuntimeRequestPending(
              tracked.threadId,
              tracked.nativeRequestId,
            );
            if (!stillPending) {
              trackedGuards.delete(guardRequestId);
              yield* openGuardApproval(liveReq);
            }
          }
          for (const liveReq of pendingById.values()) {
            if (!trackedGuards.has(liveReq.requestId) && !openingGuards.has(liveReq.requestId)) {
              yield* openGuardApproval(liveReq);
            }
          }
        }),
      );
    },
  );

  const syncDepHoldsEffect = Effect.fn("ServerApprovalBridge.syncDepHolds")(function* () {
    yield* awaitStartupReady;
    yield* depSyncLock.withPermits(1)(
      Effect.gen(function* () {
        const plugins = yield* readApprovalPluginFlags();
        const nowMs = yield* Clock.currentTimeMillis;
        const desiredByHoldKey = plugins.shipQueue
          ? collectDesiredDepHolds(queueRoot, nowMs)
          : new Map();

        for (const [holdKey, tracked] of trackedDepsByHoldKey.entries()) {
          const stillPending = yield* isRuntimeRequestPending(
            tracked.threadId,
            tracked.nativeRequestId,
          );
          if (!stillPending) {
            trackedDepsByHoldKey.delete(holdKey);
            trackedDepsByNativeId.delete(tracked.nativeRequestId);
            continue;
          }
          if (desiredByHoldKey.has(holdKey)) continue;
          trackedDepsByHoldKey.delete(holdKey);
          trackedDepsByNativeId.delete(tracked.nativeRequestId);
          yield* threads
            .dispatch({
              type: "server_approval.close",
              commandId: yield* nextCommandId(`close-dep-${tracked.hold.repo}`),
              threadId: tracked.threadId,
              requestId: tracked.nativeRequestId,
              status: "resolved",
            })
            .pipe(Effect.ignore);
        }

        for (const [holdKey, desired] of desiredByHoldKey.entries()) {
          if (trackedDepsByHoldKey.has(holdKey)) continue;
          const threadId = yield* resolver.resolveTargetThread(desired.requestedThreadId);
          if (threadId === null) continue;
          depOpenSeq += 1;
          const nativeId = RuntimeRequestId.make(`${holdKey}:${bootTag}:${depOpenSeq}`);
          const presented = presentDepHoldRequest(
            desired.hold,
            nowMs,
            nativeId,
            desired.expiresAtIso,
          );
          const tracked: TrackedDepApproval = {
            holdKey,
            nativeRequestId: nativeId,
            threadId,
            hold: desired.hold,
            canApprove: presented.canApprove,
            canReject: presented.canReject,
            offeredDecisions: new Set(presented.spec.options.map((opt) => opt.decision)),
          };
          trackedDepsByHoldKey.set(holdKey, tracked);
          trackedDepsByNativeId.set(nativeId, tracked);
          yield* threads
            .dispatch({
              type: "server_approval.open",
              commandId: yield* nextCommandId(`open-dep-${desired.hold.repo}`),
              threadId,
              requestId: presented.spec.requestId,
              requestKind: presented.spec.requestKind,
              appName: presented.spec.appName,
              prompt: presented.spec.prompt,
              ...(presented.spec.reason === undefined ? {} : { reason: presented.spec.reason }),
              options: [...presented.spec.options],
              ...(presented.spec.expiresAt === undefined
                ? {}
                : { expiresAt: presented.spec.expiresAt }),
            })
            .pipe(
              Effect.catch((err) => {
                trackedDepsByHoldKey.delete(holdKey);
                trackedDepsByNativeId.delete(nativeId);
                return Effect.logWarning("Failed to open native dep hold approval", {
                  repo: desired.hold.repo,
                  threadId,
                  err,
                });
              }),
            );
        }
      }),
    );
  });

  const depWatcher = watchShipQueueDepDirs(queueRoot, () => {
    runFork(reconcileTrackedGuardsEffect().pipe(Effect.ignore));
    runFork(syncDepHoldsEffect().pipe(Effect.ignore));
  });

  const reopenGuardIfStillPending = Effect.fn("ServerApprovalBridge.reopenGuard")(function* (
    guardRequestId: string,
  ) {
    const liveReq = input.broker
      .listPending()
      .find((candidate) => candidate.requestId === guardRequestId);
    if (liveReq) {
      yield* openGuardApproval(liveReq).pipe(Effect.ignore);
    }
  });

  const respondToServerApproval: RuntimeRequestService.ServerApprovalResponder = Effect.fn(
    "ServerApprovalBridge.respond",
  )(function* (respondInput: RuntimeRequestService.ServerApprovalRespondInput) {
    const decision = respondInput.decision ?? "decline";
    const approvedVia = respondInput.approvedVia ?? "t3-approval";
    const guardRequestId = parseGuardNativeRequestId(respondInput.requestId);
    if (guardRequestId !== null) {
      const tracked = trackedGuards.get(guardRequestId);
      if (tracked && tracked.nativeRequestId !== respondInput.requestId) {
        return yield* new ServerApprovalActionError({
          message: "Approval card was superseded by a newer prompt",
        });
      }
      const pendingReq =
        tracked?.request ??
        input.broker.listPending().find((candidate) => candidate.requestId === guardRequestId);
      if (tracked?.nativeRequestId === respondInput.requestId) {
        trackedGuards.delete(guardRequestId);
      }
      if (!pendingReq) return;

      const plugins = yield* readApprovalPluginFlags();
      if (!plugins.hostGuards) {
        yield* reopenGuardIfStillPending(guardRequestId);
        return yield* new ServerApprovalActionError({
          message: "Host guards plugin is disabled",
        });
      }

      const offered =
        tracked?.offeredDecisions ??
        new Set(presentGuardRequest(pendingReq).options.map((opt) => opt.decision));
      if (decision !== "cancel" && !offered.has(decision)) {
        yield* reopenGuardIfStillPending(guardRequestId);
        return yield* new ServerApprovalActionError({
          message: `Decision '${decision}' is not offered for this approval`,
        });
      }

      const mapped = mapNativeGuardDecision(pendingReq, decision);
      const result = input.broker.resolveRequest(guardRequestId, {
        ...mapped,
        approvedVia,
      });
      if (!result.found) return;
      if (result.error) {
        yield* reopenGuardIfStillPending(guardRequestId);
        return yield* new ServerApprovalActionError({ message: result.error });
      }
      if (result.persisted) {
        const ok = yield* Effect.promise(() => result.persisted!);
        if (!ok) {
          yield* reopenGuardIfStillPending(guardRequestId);
          return yield* new ServerApprovalActionError({
            message: "Failed to persist bundled guard grant",
          });
        }
      }
      guardOpenAttempts.delete(guardRequestId);
      return;
    }

    const trackedDep = trackedDepsByNativeId.get(respondInput.requestId);
    if (!trackedDep) return;
    trackedDepsByNativeId.delete(respondInput.requestId);
    trackedDepsByHoldKey.delete(trackedDep.holdKey);

    const plugins = yield* readApprovalPluginFlags();
    if (!plugins.shipQueue) {
      return yield* new ServerApprovalActionError({
        message: "Ship queue plugin is disabled",
      });
    }
    if (decision !== "cancel" && !trackedDep.offeredDecisions.has(decision)) {
      depWatcher.trigger();
      return yield* new ServerApprovalActionError({
        message: `Decision '${decision}' is not offered for this dependency hold`,
      });
    }

    const mappedDep = mapNativeDepDecision(
      trackedDep.hold,
      trackedDep.canApprove,
      trackedDep.canReject,
      decision,
    );
    yield* applyDepApprovalDecision({
      queueRoot,
      broker: input.broker,
      hostGuardsEnabled: plugins.hostGuards,
      threadId: respondInput.threadId,
      approvedVia,
      mappedDep,
      onSync: depWatcher.trigger,
    });
  });

  const unregisterResponder =
    yield* runtimeRequests.registerServerApprovalResponder(respondToServerApproval);

  const unsubscribeBroker = input.broker.subscribe((event: GuardBrokerEvent) => {
    if (event.type === "pending_added") {
      runFork(openGuardApproval(event.request).pipe(Effect.ignore));
    } else if (event.type === "pending_resolved") {
      runFork(closeGuardApproval(event.requestId, event.decision).pipe(Effect.ignore));
    } else if (event.type === "snapshot") {
      for (const req of event.pending) {
        runFork(openGuardApproval(req).pipe(Effect.ignore));
      }
    }
  });

  const reconcileNow = Effect.all(
    [reconcileTrackedGuardsEffect().pipe(Effect.ignore), syncDepHoldsEffect().pipe(Effect.ignore)],
    { concurrency: "unbounded" },
  ).pipe(Effect.asVoid);

  // Wait for startup recovery, reconcile immediately, then repeat every 15s until scope closes.
  yield* awaitStartupReady.pipe(
    Effect.andThen(reconcileNow.pipe(Effect.repeat(Schedule.spaced("15 seconds")))),
    Effect.forkScoped,
  );

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      unregisterResponder();
      unsubscribeBroker();
      depWatcher.close();
    }),
  );

  return {
    syncDepHolds: depWatcher.trigger,
    reconcileNow,
  } satisfies ServerApprovalBridgeHandle;
});
