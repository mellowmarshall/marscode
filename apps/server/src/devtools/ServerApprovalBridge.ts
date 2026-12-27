import { CommandId, type RuntimeRequestId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { SERVER_APPROVAL_REQUEST_ID_PREFIX } from "@t3tools/contracts/orchestrationV2";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import type { GuardBrokerEvent, PendingGuardRequest } from "@t3tools/guard-protocol/protocol";
import { resolveQueueRoot } from "@t3tools/ship-queue/cli";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as RuntimeRequestService from "../orchestration-v2/RuntimeRequestService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import type { GuardGrantBroker } from "./GuardGrantBroker.ts";
import { isRemoteOwnedJob } from "./GuardGrantBrokerService.ts";
import {
  dismissEndedShipQueueGuards,
  respondToGuardApproval,
  watchShipQueueJobsDir,
  type ServerApprovalActionError,
  type TrackedGuardApproval,
} from "./ServerApprovalGuardDecision.ts";
import {
  guardNativeRequestId,
  parseGuardNativeRequestId,
  parseRemoteGuardNativeRequestId,
  presentGuardRequest,
  type NativeApprovalSpec,
} from "./ServerApprovalPresentation.ts";
import {
  makeApprovalThreadResolver,
  SYSTEM_APPROVALS_THREAD_ID,
} from "./ServerApprovalThreadTarget.ts";
import { makeShipQueueJobEndNotices } from "./ShipQueueJobEndNotice.ts";
import {
  makeShipQueueThreadHolds,
  type ShipQueueHoldCoordinator,
} from "./ShipQueueThreadHoldSync.ts";

const LEGACY_DEP_REQUEST_PREFIX = `${SERVER_APPROVAL_REQUEST_ID_PREFIX}dep:`;
const MAX_STALE_CARD_SKIPS = 8;

export interface ServerApprovalBridgeHandle {
  readonly reconcileNow: Effect.Effect<void>;
}

export const startServerApprovalBridge = Effect.fn("ServerApprovalBridge.start")(function* (input: {
  readonly broker: GuardGrantBroker;
  readonly shipQueueRootOverride?: string | undefined;
  readonly remoteGuardResponder?:
    | ((
        input: RuntimeRequestService.ServerApprovalRespondInput,
      ) => Effect.Effect<void, ServerApprovalActionError>)
    | undefined;
  readonly holdCoordinator?: ShipQueueHoldCoordinator | undefined;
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
  const guardReconcileLock = yield* Semaphore.make(1);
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

  const dispatchOpenApproval = (threadId: ThreadId, tag: string, spec: NativeApprovalSpec) =>
    Effect.flatMap(nextCommandId(tag), (commandId) =>
      threads.dispatch({
        type: "server_approval.open",
        commandId,
        threadId,
        requestId: spec.requestId,
        requestKind: spec.requestKind,
        appName: spec.appName,
        prompt: spec.prompt,
        ...(spec.reason === undefined ? {} : { reason: spec.reason }),
        options: [...spec.options],
        ...(spec.expiresAt === undefined ? {} : { expiresAt: spec.expiresAt }),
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

  const firstOpenableAttempt = Effect.fn("ServerApprovalBridge.firstOpenableAttempt")(function* (
    threadId: ThreadId,
    guardRequestId: string,
    fromAttempt: number,
  ) {
    if (Option.isNone(projectionsOpt)) return fromAttempt;
    let attempt = fromAttempt;
    for (let tries = 0; tries < MAX_STALE_CARD_SKIPS; tries += 1) {
      const existing = yield* projectionsOpt.value
        .getRuntimeRequest(threadId, guardNativeRequestId(guardRequestId, attempt))
        .pipe(Effect.orElseSucceed(() => undefined));
      if (existing === undefined || existing.status === "pending") return attempt;
      attempt += 1;
    }
    return attempt;
  });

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

  const queueRoot = input.shipQueueRootOverride ?? resolveQueueRoot(process.env);
  const openGuardApproval = Effect.fn("ServerApprovalBridge.openGuard")(function* (
    request: PendingGuardRequest,
  ) {
    yield* awaitStartupReady;
    if (isRemoteOwnedJob(input.broker, queueRoot, request.jobId)) return;
    if (trackedGuards.has(request.requestId) || openingGuards.has(request.requestId)) return;
    openingGuards.add(request.requestId);
    try {
      const threadId = yield* resolver.resolveTargetThread(request.threadId);
      if (threadId === null) return;
      if (earlyClosedGuards.has(request.requestId)) return;
      if (!input.broker.listPending().some((item) => item.requestId === request.requestId)) {
        return;
      }
      const attempt = yield* firstOpenableAttempt(
        threadId,
        request.requestId,
        guardOpenAttempts.get(request.requestId) ?? 0,
      );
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
      yield* dispatchOpenApproval(threadId, `open-guard-${request.requestId}`, spec).pipe(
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

  const dismissLegacyDepApprovalsEffect = Effect.fn("ServerApprovalBridge.dismissLegacyDep")(
    function* () {
      if (Option.isNone(projectionsOpt)) return;
      const candidateThreadIds = new Set<ThreadId>([SYSTEM_APPROVALS_THREAD_ID]);
      const snapshot = yield* projectionsOpt.value
        .getShellSnapshot()
        .pipe(Effect.orElseSucceed(() => null));
      if (snapshot !== null) {
        for (const shell of snapshot.threads) {
          if (shell.pendingRuntimeRequest?.id.startsWith(LEGACY_DEP_REQUEST_PREFIX)) {
            candidateThreadIds.add(shell.id);
          }
        }
      }
      for (const threadId of candidateThreadIds) {
        const snap = yield* projectionsOpt.value
          .getThreadSnapshot(threadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (snap === null) continue;
        for (const req of snap.projection.runtimeRequests) {
          if (req.status !== "pending" || !req.id.startsWith(LEGACY_DEP_REQUEST_PREFIX)) continue;
          yield* threads
            .dispatch({
              type: "server_approval.close",
              commandId: yield* nextCommandId("dismiss-legacy-dep"),
              threadId,
              requestId: req.id,
              status: "cancelled",
            })
            .pipe(Effect.ignore);
        }
      }
    },
  );

  const jobEndNotices = makeShipQueueJobEndNotices({ queueRoot, threads });
  const threadHolds = Option.isSome(projectionsOpt)
    ? makeShipQueueThreadHolds({
        queueRoot,
        threads,
        findThread: projectionsOpt.value.findThread,
        holdCoordinator: input.holdCoordinator,
      })
    : undefined;
  const jobEndLock = yield* Semaphore.make(1);
  let legacyDepsDismissed = false;

  const reconcileTrackedGuardsEffect = Effect.fn("ServerApprovalBridge.reconcileGuards")(
    function* () {
      yield* awaitStartupReady;
      yield* guardReconcileLock.withPermits(1)(
        Effect.gen(function* () {
          jobsWatcher.refreshDirs();
          if (!legacyDepsDismissed) {
            legacyDepsDismissed = true;
            yield* dismissLegacyDepApprovalsEffect().pipe(Effect.ignore);
          }
          dismissEndedShipQueueGuards(queueRoot, input.broker);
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
            if (isRemoteOwnedJob(input.broker, queueRoot, liveReq.jobId)) continue;
            if (!trackedGuards.has(liveReq.requestId) && !openingGuards.has(liveReq.requestId)) {
              yield* openGuardApproval(liveReq);
            }
          }
        }),
      );
      yield* jobEndLock.withPermits(1)(
        Effect.gen(function* () {
          if (threadHolds !== undefined) yield* threadHolds.reconcile().pipe(Effect.ignore);
          yield* jobEndNotices.reconcile().pipe(Effect.ignore);
        }),
      );
    },
  );

  const jobsWatcher = watchShipQueueJobsDir(queueRoot, () => {
    runFork(reconcileTrackedGuardsEffect().pipe(Effect.ignore));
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
      return yield* respondToGuardApproval({
        broker: input.broker,
        guardRequestId,
        nativeRequestId: respondInput.requestId,
        decision,
        approvedVia,
        trackedGuards,
        guardOpenAttempts,
        reopenGuardIfStillPending,
        expireCard: Effect.flatMap(nextCommandId("expire-stale-guard-click"), (commandId) =>
          threads.dispatch({
            type: "server_approval.close",
            commandId,
            threadId: respondInput.threadId,
            requestId: respondInput.requestId,
            status: "expired",
          }),
        ).pipe(Effect.ignore),
      });
    }
    if (parseRemoteGuardNativeRequestId(respondInput.requestId) !== null) {
      if (input.remoteGuardResponder) {
        return yield* input.remoteGuardResponder(respondInput);
      }
      yield* threads
        .dispatch({
          type: "server_approval.close",
          commandId: yield* nextCommandId("expire-unhandled-remote-guard"),
          threadId: respondInput.threadId,
          requestId: respondInput.requestId,
          status: "expired",
        })
        .pipe(Effect.ignore);
      return;
    }
    if (respondInput.requestId.startsWith(LEGACY_DEP_REQUEST_PREFIX)) {
      yield* threads
        .dispatch({
          type: "server_approval.close",
          commandId: yield* nextCommandId("dismiss-legacy-dep-click"),
          threadId: respondInput.threadId,
          requestId: respondInput.requestId,
          status: "cancelled",
        })
        .pipe(Effect.ignore);
    }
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

  const reconcileNow = reconcileTrackedGuardsEffect().pipe(Effect.ignore, Effect.asVoid);

  yield* awaitStartupReady.pipe(
    Effect.andThen(reconcileNow.pipe(Effect.repeat(Schedule.spaced("15 seconds")))),
    Effect.forkScoped,
  );

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      unregisterResponder();
      unsubscribeBroker();
      jobsWatcher.close();
    }),
  );

  return {
    reconcileNow,
  } satisfies ServerApprovalBridgeHandle;
});
