import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ShipQueueThreadHold } from "@t3tools/contracts/orchestrationV2";
import { PEER_LINK_SHIP_QUEUE_SPOKE_STATE_ROUTE } from "@t3tools/contracts/peerLink";
import type { PendingGuardRequest } from "@t3tools/guard-protocol/protocol";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";

import * as ServerConfig from "../config.ts";
import { isSystemSentinelThread } from "../devtools/ServerApprovalThreadTarget.ts";
import type { ShipQueueHoldCoordinator } from "../devtools/ShipQueueThreadHoldSync.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerShipQueueProxy from "./PeerShipQueueProxy.ts";
import {
  makeSpokeRemoteGuardSync,
  type ControllerResolution,
  type RemoteGuardApprovalResponder,
} from "./PeerShipQueueSpokeApprovals.ts";
import { postControllerJson } from "./PeerShipQueueSpokeClient.ts";
import {
  createSpokeNoticeRetryTracker,
  deliverSpokeJobNotices,
  SpokeNoticeLedger,
} from "./PeerShipQueueSpokeNotices.ts";
import type {
  PeerShipQueueSpokeStateResult,
  SpokeShipQueueJobSnapshot,
} from "./PeerShipQueueSpokeReceiver.ts";

export type { RemoteGuardApprovalResponder };

const ACTIVE_POLL_MS = 2_000;
const IDLE_POLL_MS = 30_000;
const MAX_SPOKE_STATE_BYTES = 2 * 1024 * 1024;
const TRANSIENT_LINK_ERRORS = new Set(["unreachable", "storage"]);
let spokeSyncCommandSeq = 0;

const holdKey = (jobs: ReadonlyArray<ShipQueueThreadHold>) =>
  jobs.map((job) => job.jobId).join(",");

export interface PeerShipQueueSpokeSyncHandle {
  readonly reconcileNow: Effect.Effect<void>;
  readonly respondToRemoteApproval: RemoteGuardApprovalResponder;
  readonly triggerWake: () => void;
}

export const startPeerShipQueueSpokeSync = Effect.fn("PeerShipQueueSpokeSync.start")(
  function* (options?: {
    readonly activePollMs?: number | undefined;
    readonly idlePollMs?: number | undefined;
    readonly stateDirOverride?: string | undefined;
    readonly startLoop?: boolean | undefined;
    readonly holdCoordinator?: ShipQueueHoldCoordinator | undefined;
  }): Effect.fn.Return<PeerShipQueueSpokeSyncHandle | undefined, never, Scope.Scope> {
    const threadsOpt = yield* Effect.serviceOption(ThreadManagement.ThreadManagementService);
    const linksOpt = yield* Effect.serviceOption(PeerLinks.PeerLinks);
    const settingsOpt = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    const envOpt = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
    const httpOpt = yield* Effect.serviceOption(HttpClient.HttpClient);
    if (
      Option.isNone(threadsOpt) ||
      Option.isNone(linksOpt) ||
      Option.isNone(settingsOpt) ||
      Option.isNone(envOpt) ||
      Option.isNone(httpOpt)
    ) {
      return undefined;
    }

    const threads = threadsOpt.value;
    const links = linksOpt.value;
    const settings = settingsOpt.value;
    const environment = envOpt.value;
    const httpClient = httpOpt.value;
    const projectionsOpt = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
    const startupOpt = yield* Effect.serviceOption(ServerRuntimeStartup.ServerRuntimeStartup);
    const serverConfigOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const proxyOpt = yield* Effect.serviceOption(PeerShipQueueProxy.PeerShipQueueProxy);
    const stateDir =
      options?.stateDirOverride ??
      (Option.isSome(serverConfigOpt) ? serverConfigOpt.value.stateDir : undefined);
    const ledger = new SpokeNoticeLedger(stateDir);
    const retryTracker = createSpokeNoticeRetryTracker();
    const lock = yield* Semaphore.make(1);

    const appliedHolds = new Set<string>();
    const trackedOpenJobs = new Set<string>();
    let sweptStartupOrphans = false;
    let seededStartupHolds = false;
    let lastRemoteConfigured = false;

    let wakeDeferred = Deferred.makeUnsafe<void>();
    const triggerWake = () => {
      const cur = wakeDeferred;
      wakeDeferred = Deferred.makeUnsafe<void>();
      Deferred.doneUnsafe(cur, Exit.void);
    };

    const awaitStartupReady = Option.isSome(startupOpt)
      ? startupOpt.value.awaitCommandReady.pipe(Effect.ignore)
      : Effect.void;

    const nextCommandId = (tag: string) =>
      Clock.currentTimeMillis.pipe(
        Effect.map((ms) => {
          spokeSyncCommandSeq += 1;
          return CommandId.make(`peer-sq-spoke:${tag}:${ms}:${spokeSyncCommandSeq}`);
        }),
      );

    const resolveActiveController: Effect.Effect<ControllerResolution> = Effect.gen(function* () {
      const [currentSettings, selfId] = yield* Effect.all([
        settings.getSettings.pipe(Effect.orElseSucceed(() => null)),
        environment.getEnvironmentId,
      ]);
      const controllerPeerId = currentSettings?.plugins.shipQueue.enabled
        ? (currentSettings.plugins.shipQueue.controllerPeerId ?? null)
        : null;
      if (!controllerPeerId || controllerPeerId === selfId) return { kind: "unconfigured" };
      const resolved = yield* links.resolve(controllerPeerId).pipe(Effect.result);
      if (resolved._tag === "Failure") {
        return TRANSIENT_LINK_ERRORS.has(resolved.failure.reason)
          ? { kind: "transient" }
          : { kind: "unconfigured" };
      }
      const peer = resolved.success;
      if (peer.link.access !== "full-access" || peer.capabilities.linkShipQueue !== true) {
        return { kind: "unconfigured" };
      }
      return { kind: "ready", peer };
    });

    const applyThreadHold = Effect.fn("PeerShipQueueSpokeSync.applyThreadHold")(function* (
      threadId: string,
      jobs: ReadonlyArray<ShipQueueThreadHold>,
    ) {
      if (Option.isNone(projectionsOpt)) return;
      const run = Effect.gen(function* () {
        const thread = yield* projectionsOpt.value
          .findThread(ThreadId.make(threadId))
          .pipe(Effect.orElseSucceed(() => null));
        if (thread === null || thread.deletedAt !== null) {
          options?.holdCoordinator?.setSourceHolds("remote", threadId, []);
          appliedHolds.delete(threadId);
          return;
        }
        const archived = thread.archivedAt !== null;
        const remoteTarget = archived ? [] : jobs;
        const mergedTarget = options?.holdCoordinator
          ? options.holdCoordinator.setSourceHolds("remote", threadId, remoteTarget)
          : remoteTarget;
        const target = archived ? [] : mergedTarget;
        let dispatchedOk = true;
        if (holdKey(thread.shipQueueJobs ?? []) !== holdKey(target)) {
          dispatchedOk = yield* threads
            .dispatch({
              type: "thread.ship-queue-hold.set",
              commandId: yield* nextCommandId(`hold-${threadId}`),
              threadId: thread.id,
              jobs: [...target],
            })
            .pipe(
              Effect.as(true),
              Effect.catchCause((cause) =>
                Effect.logWarning("Spoke ship-queue thread hold was not updated", {
                  threadId,
                  cause,
                }).pipe(Effect.as(false)),
              ),
            );
        }
        if (!dispatchedOk) return;
        if (remoteTarget.length === 0) appliedHolds.delete(threadId);
        else appliedHolds.add(threadId);
      });
      yield* options?.holdCoordinator ? options.holdCoordinator.withLock(run) : run;
    });

    /**
     * Seeds `appliedHolds` once on first successful remote reconcile from both persisted remote hold
     * ownership (covering archived threads) and any un-ledgered active waiting threads not owned locally.
     */
    const seedPersistedHoldsOnce = Effect.gen(function* () {
      if (seededStartupHolds || Option.isNone(projectionsOpt)) return;
      seededStartupHolds = true;
      for (const id of ledger.getHeldThreadIds()) {
        appliedHolds.add(id);
      }
      const localOwned = options?.holdCoordinator?.getSourceThreadIds("local");
      const candidates = yield* projectionsOpt.value
        .listActiveThreads(undefined, false, undefined, false, ["waiting"])
        .pipe(Effect.orElseSucceed(() => []));
      for (const entry of candidates) {
        if (localOwned?.has(entry.id)) continue;
        const thread = yield* projectionsOpt.value
          .findThread(entry.id)
          .pipe(Effect.orElseSucceed(() => null));
        if ((thread?.shipQueueJobs?.length ?? 0) > 0) {
          appliedHolds.add(entry.id);
        }
      }
    });

    const remoteGuards = yield* makeSpokeRemoteGuardSync({
      threads,
      projectionsOpt,
      links,
      httpClient,
      ledger,
      lock,
      resolveActiveController,
      triggerWake,
    });

    const clearAllRemoteState = Effect.gen(function* () {
      const threadsToClear = new Set([...appliedHolds, ...ledger.getHeldThreadIds()]);
      for (const threadId of threadsToClear) {
        yield* applyThreadHold(threadId, []);
      }
      ledger.setHeldThreadIds([...appliedHolds]);
      const shouldSweep = !sweptStartupOrphans;
      sweptStartupOrphans = true;
      yield* remoteGuards.clearAll(shouldSweep);
      trackedOpenJobs.clear();
    });

    const reconcileOnce = Effect.fn("PeerShipQueueSpokeSync.reconcileOnce")(function* () {
      yield* awaitStartupReady;
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const resolution = yield* resolveActiveController;
          if (resolution.kind === "unconfigured") {
            lastRemoteConfigured = false;
            yield* clearAllRemoteState;
            return { remoteConfigured: false, hasOpenWork: false };
          }
          lastRemoteConfigured = true;
          if (resolution.kind === "transient") {
            return {
              remoteConfigured: true,
              hasOpenWork: trackedOpenJobs.size > 0 || remoteGuards.hasTracked(),
            };
          }
          const res = yield* postControllerJson({
            httpClient,
            links,
            peer: resolution.peer,
            path: PEER_LINK_SHIP_QUEUE_SPOKE_STATE_ROUTE,
            body: { trackedJobIds: [...trackedOpenJobs] },
            maxBytes: MAX_SPOKE_STATE_BYTES,
          });
          if (!res.ok || !res.data) {
            return {
              remoteConfigured: true,
              hasOpenWork: trackedOpenJobs.size > 0 || remoteGuards.hasTracked(),
            };
          }
          const state = res.data as unknown as Partial<PeerShipQueueSpokeStateResult>;
          const jobs: ReadonlyArray<SpokeShipQueueJobSnapshot> = Array.isArray(state.jobs)
            ? state.jobs
            : [];
          const pendingApprovals: ReadonlyArray<PendingGuardRequest> = Array.isArray(
            state.pendingApprovals,
          )
            ? state.pendingApprovals
            : [];

          // 1. Reconcile spoke sidebar holds from open jobs (preserving any local holds).
          yield* seedPersistedHoldsOnce;
          const desiredHolds = new Map<string, Array<ShipQueueThreadHold>>();
          trackedOpenJobs.clear();
          for (const job of jobs) {
            if (job.state === "done" || job.state === "failed") continue;
            trackedOpenJobs.add(job.id);
            if (!job.threadId || isSystemSentinelThread(job.threadId)) continue;
            const title = job.title.trim();
            desiredHolds.set(job.threadId, [
              ...(desiredHolds.get(job.threadId) ?? []),
              { jobId: job.id, ...(title ? { title } : {}) },
            ]);
          }
          for (const threadId of new Set([...desiredHolds.keys(), ...appliedHolds])) {
            yield* applyThreadHold(threadId, desiredHolds.get(threadId) ?? []);
          }
          ledger.setHeldThreadIds([...appliedHolds]);

          // 2. Deliver idempotent CHALLENGED and terminal notices with bounded retries.
          yield* deliverSpokeJobNotices({ jobs, ledger, threads, retryTracker });

          // 3. Reconcile spoke-bound native approval cards (sweeping orphaned pre-restart cards once).
          const shouldSweep = !sweptStartupOrphans;
          sweptStartupOrphans = true;
          yield* remoteGuards.reconcile(pendingApprovals, shouldSweep);

          return {
            remoteConfigured: true,
            hasOpenWork: trackedOpenJobs.size > 0 || remoteGuards.hasTracked(),
          };
        }),
      );
    });

    const unsubProxy = Option.isSome(proxyOpt)
      ? proxyOpt.value.subscribeActivity(triggerWake)
      : () => {};
    const settingsChanges = yield* settings.subscribeChanges;
    yield* Stream.runForEach(settingsChanges, () => Effect.sync(triggerWake)).pipe(
      Effect.forkScoped,
    );
    if (links.streamLinked) {
      yield* Stream.runForEach(links.streamLinked, () => Effect.sync(triggerWake)).pipe(
        Effect.forkScoped,
      );
    }

    if (options?.startLoop !== false) {
      const activeMs = options?.activePollMs ?? ACTIVE_POLL_MS;
      const idleMs = options?.idlePollMs ?? IDLE_POLL_MS;
      yield* Effect.forever(
        Effect.gen(function* () {
          // Capture wakeDeferred BEFORE reconciling so any triggerWake during reconcileOnce wakes immediately.
          const curWake = wakeDeferred;
          const result = yield* reconcileOnce().pipe(
            Effect.orElseSucceed(() => ({
              remoteConfigured: lastRemoteConfigured,
              hasOpenWork: trackedOpenJobs.size > 0 || remoteGuards.hasTracked(),
            })),
          );
          if (!result.remoteConfigured) {
            yield* Deferred.await(curWake);
          } else {
            yield* Effect.raceFirst(
              Deferred.await(curWake),
              Effect.sleep(Duration.millis(result.hasOpenWork ? activeMs : idleMs)),
            );
          }
        }),
      ).pipe(Effect.forkScoped);
    }

    yield* Effect.addFinalizer(() => Effect.sync(unsubProxy));

    return {
      reconcileNow: reconcileOnce().pipe(Effect.ignore, Effect.asVoid),
      respondToRemoteApproval: remoteGuards.respond,
      triggerWake,
    } satisfies PeerShipQueueSpokeSyncHandle;
  },
);
