import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HostStateSnapshot } from "@t3tools/contracts/hostState";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";

import * as ServerConfig from "../config.ts";
import { defaultHostConfigPath, watchHostConfigFile } from "../devtools/DevtoolsConfig.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Settings from "../serverSettings.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { captureHostState, observeLocalSettingsSections } from "./HostStateCapture.ts";
import { pushHostStateToPeer } from "./HostStatePush.ts";
import {
  digestSectionValue,
  HostStateStore,
  HostStateStoreService,
  type HostStatePeerReport,
} from "./HostStateStore.ts";

const SYNC_PEER_CONCURRENCY = 4;
const SETTINGS_SYNC_DEBOUNCE = Duration.seconds(2);
const DEFAULT_LOCAL_SCAN_INTERVAL = Duration.minutes(5);
const DEFAULT_PENDING_RETRY_INTERVAL = Duration.minutes(15);
const DEFAULT_PERIODIC_SYNC_INTERVAL = Duration.hours(6);

export interface HostStateSyncOptions {
  readonly localScanInterval?: Duration.Input;
  readonly pendingRetryInterval?: Duration.Input;
  readonly periodicSyncInterval?: Duration.Input;
  readonly hostConfigPath?: string | undefined;
  readonly prefix?: string | undefined;
  readonly arch?: string | undefined;
}

export interface FleetHostStateReport {
  readonly local: HostStateSnapshot;
  readonly peers: ReadonlyArray<HostStatePeerReport>;
}

export class HostStateSync extends Context.Service<
  HostStateSync,
  {
    readonly syncNow: Effect.Effect<void>;
    readonly syncPeer: (environmentId: EnvironmentId) => Effect.Effect<void>;
    readonly getLocalSnapshot: Effect.Effect<HostStateSnapshot>;
    readonly getFleetHostState: Effect.Effect<FleetHostStateReport>;
  }
>()("t3/peer/HostStateSync") {}

function snapshotSyncFingerprint(snapshot: HostStateSnapshot): string {
  return digestSectionValue({
    providers: snapshot.providers,
    mcpServers: snapshot.mcpServers,
    agentConfig: snapshot.agentConfig,
    plugins: {
      updatedAtMs: snapshot.plugins.updatedAtMs,
      settings: snapshot.plugins.settings,
      sourcePlugins: snapshot.plugins.sourcePlugins,
    },
    hostConfig: snapshot.hostConfig,
  });
}

const make = Effect.fn("HostStateSync.make")(function* (options?: HostStateSyncOptions) {
  const links = yield* PeerLinks.PeerLinks;
  const serverSettings = yield* Settings.ServerSettingsService;
  const serverEnv = yield* ServerEnvironment.ServerEnvironment;
  const configOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const sharedStoreOpt = yield* Effect.serviceOption(HostStateStoreService);
  const httpClient = yield* HttpClient.HttpClient;
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const homeDir = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const hostArch = yield* HostProcess.Architecture;
  const rawEnv = yield* HostProcess.Environment;
  const stateDir = Option.isSome(configOpt) ? configOpt.value.stateDir : undefined;
  const store = Option.isSome(sharedStoreOpt) ? sharedStoreOpt.value : new HostStateStore(stateDir);
  const syncLock = yield* Semaphore.make(1);
  const lastFingerprint = yield* Ref.make<string | null>(null);
  const pendingPeers = yield* Ref.make<ReadonlySet<EnvironmentId>>(new Set());

  const localScanInterval = Duration.fromInputUnsafe(
    options?.localScanInterval ?? DEFAULT_LOCAL_SCAN_INTERVAL,
  );
  const pendingRetryInterval = Duration.fromInputUnsafe(
    options?.pendingRetryInterval ?? DEFAULT_PENDING_RETRY_INTERVAL,
  );
  const periodicSyncInterval = Duration.fromInputUnsafe(
    options?.periodicSyncInterval ?? DEFAULT_PERIODIC_SYNC_INTERVAL,
  );
  const localScanSchedule =
    options?.localScanInterval === undefined
      ? Schedule.jittered(Schedule.spaced(localScanInterval))
      : Schedule.spaced(localScanInterval);
  const pendingSchedule =
    options?.pendingRetryInterval === undefined
      ? Schedule.jittered(Schedule.spaced(pendingRetryInterval))
      : Schedule.spaced(pendingRetryInterval);
  const periodicSchedule =
    options?.periodicSyncInterval === undefined
      ? Schedule.jittered(Schedule.spaced(periodicSyncInterval))
      : Schedule.spaced(periodicSyncInterval);

  const captureLocal = Effect.fn("HostStateSync.captureLocal")(function* () {
    const descriptor = yield* serverEnv.getDescriptor;
    const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
    return yield* captureHostState({
      descriptor,
      settings,
      store,
      homeDir,
      platform,
      arch: options?.arch ?? hostArch,
      prefix: options?.prefix,
      stateDir,
      hostConfigPath: options?.hostConfigPath,
      env: rawEnv,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, pathService),
    );
  });

  const markPending = (environmentId: EnvironmentId) =>
    Ref.update(pendingPeers, (current) => {
      if (current.has(environmentId)) return current;
      const next = new Set(current);
      next.add(environmentId);
      return next;
    });

  const clearPending = (environmentId: EnvironmentId) =>
    Ref.update(pendingPeers, (current) => {
      if (!current.has(environmentId)) return current;
      const next = new Set(current);
      next.delete(environmentId);
      return next;
    });

  const outcomeEnvironmentId = (outcome: PeerLinks.ResolvedPeerLinkOutcome): EnvironmentId =>
    outcome.ok ? outcome.peer.link.environmentId : outcome.link.environmentId;

  const resolveBatch = (environmentIds?: ReadonlySet<EnvironmentId>) =>
    links.resolveAll !== undefined
      ? links
          .resolveAll({
            access: "full-access",
            ...(environmentIds !== undefined ? { environmentIds } : {}),
            concurrency: SYNC_PEER_CONCURRENCY,
          })
          .pipe(Effect.orElseSucceed((): ReadonlyArray<PeerLinks.ResolvedPeerLinkOutcome> => []))
      : Effect.succeed<ReadonlyArray<PeerLinks.ResolvedPeerLinkOutcome>>([]);

  const pushToPeer = (
    resolvedOutcome: PeerLinks.ResolvedPeerLinkOutcome,
    snapshot: HostStateSnapshot,
  ) =>
    pushHostStateToPeer({
      resolvedOutcome,
      snapshot,
      links,
      httpClient,
      store,
      markPending,
      clearPending,
    });

  const syncNow = Effect.fn("HostStateSync.syncNow")(function* () {
    yield* syncLock.withPermits(1)(
      Effect.gen(function* () {
        if (links.disabled !== undefined) return;
        const resolved = yield* resolveBatch();
        store.prunePeers(new Set(resolved.map(outcomeEnvironmentId)));
        if (resolved.length === 0) return;
        const snapshot = yield* captureLocal();
        yield* Ref.set(lastFingerprint, snapshotSyncFingerprint(snapshot));
        yield* Effect.forEach(resolved, (outcome) => pushToPeer(outcome, snapshot), {
          concurrency: SYNC_PEER_CONCURRENCY,
          discard: true,
        });
      }),
    );
  });

  const syncIfChanged = Effect.fn("HostStateSync.syncIfChanged")(function* () {
    yield* syncLock.withPermits(1)(
      Effect.gen(function* () {
        if (links.disabled !== undefined) return;
        const resolved = yield* resolveBatch();
        store.prunePeers(new Set(resolved.map(outcomeEnvironmentId)));
        if (resolved.length === 0) return;
        const snapshot = yield* captureLocal();
        const nextFp = snapshotSyncFingerprint(snapshot);
        const prevFp = yield* Ref.get(lastFingerprint);
        if (prevFp !== null && prevFp === nextFp) return;
        yield* Ref.set(lastFingerprint, nextFp);
        yield* Effect.forEach(resolved, (outcome) => pushToPeer(outcome, snapshot), {
          concurrency: SYNC_PEER_CONCURRENCY,
          discard: true,
        });
      }),
    );
  });

  const syncPeer = Effect.fn("HostStateSync.syncPeer")(function* (environmentId: EnvironmentId) {
    yield* syncLock.withPermits(1)(
      Effect.gen(function* () {
        if (links.disabled !== undefined) return;
        const resolved = yield* resolveBatch(new Set([environmentId]));
        if (resolved.length === 0) {
          yield* clearPending(environmentId);
          store.removePeerReport(environmentId);
          return;
        }
        const snapshot = yield* captureLocal();
        yield* pushToPeer(resolved[0]!, snapshot);
      }),
    );
  });

  const retryPending = Effect.fn("HostStateSync.retryPending")(function* () {
    yield* syncLock.withPermits(1)(
      Effect.gen(function* () {
        if (links.disabled !== undefined) return;
        const pending = yield* Ref.get(pendingPeers);
        if (pending.size === 0) return;
        const resolved = yield* resolveBatch(pending);
        const activeIds = new Set(resolved.map(outcomeEnvironmentId));
        if (activeIds.size !== pending.size) {
          yield* Ref.update(pendingPeers, (current) => {
            const next = new Set<EnvironmentId>();
            for (const id of current) {
              if (activeIds.has(id)) next.add(id);
            }
            return next;
          });
        }
        if (resolved.length === 0) return;
        const snapshot = yield* captureLocal();
        yield* Effect.forEach(resolved, (outcome) => pushToPeer(outcome, snapshot), {
          concurrency: SYNC_PEER_CONCURRENCY,
          discard: true,
        });
      }),
    );
  });

  const getFleetHostState = Effect.fn("HostStateSync.getFleetHostState")(function* () {
    const local = yield* captureLocal();
    return {
      local,
      peers: store.listPeerReports(),
    } satisfies FleetHostStateReport;
  });

  const settingsChanges = yield* serverSettings.subscribeChanges;
  const initialSettings = yield* serverSettings.getSettings.pipe(
    Effect.orElseSucceed(() => undefined),
  );
  if (initialSettings !== undefined) {
    observeLocalSettingsSections({
      settings: initialSettings,
      store,
      homeDir,
      stateDir,
      nowMs: yield* Clock.currentTimeMillis,
    });
  }

  yield* syncNow().pipe(
    Effect.catchCause((cause) => Effect.logDebug("Initial peer host state sync failed", { cause })),
    Effect.forkScoped,
  );
  if (links.streamLinked !== undefined) {
    yield* links.streamLinked.pipe(
      Stream.runForEach((environmentId) =>
        syncPeer(environmentId).pipe(
          Effect.catchCause((cause) =>
            Effect.logDebug("Peer host state sync on link failed", { environmentId, cause }),
          ),
        ),
      ),
      Effect.forkScoped,
    );
  }
  yield* settingsChanges.pipe(
    Stream.tap(() =>
      Effect.gen(function* () {
        // Read authoritative current settings so queued intermediate PubSub events from a
        // completed multi-write peer apply never stamp stale digests with nowMs.
        const latest = yield* serverSettings.getSettings.pipe(
          Effect.orElseSucceed(() => undefined),
        );
        if (latest === undefined) return;
        const nowMs = yield* Clock.currentTimeMillis;
        observeLocalSettingsSections({
          settings: latest,
          store,
          homeDir,
          stateDir,
          nowMs,
        });
      }),
    ),
    Stream.debounce(SETTINGS_SYNC_DEBOUNCE),
    Stream.runForEach(() =>
      syncIfChanged().pipe(
        Effect.catchCause((cause) =>
          Effect.logDebug("Peer host state sync settings update failed", { cause }),
        ),
      ),
    ),
    Effect.forkScoped,
  );

  const hostConfigWatchPath = options?.hostConfigPath ?? defaultHostConfigPath();
  const hostConfigQueue = yield* Queue.dropping<void>(16);
  const stopHostConfigWatch = watchHostConfigFile(() => {
    Queue.offerUnsafe(hostConfigQueue, undefined);
  }, hostConfigWatchPath);
  yield* Effect.addFinalizer(() => Effect.sync(stopHostConfigWatch));
  yield* Stream.fromQueue(hostConfigQueue).pipe(
    Stream.debounce(SETTINGS_SYNC_DEBOUNCE),
    Stream.runForEach(() =>
      syncIfChanged().pipe(
        Effect.catchCause((cause) =>
          Effect.logDebug("Peer host state sync host-config update failed", { cause }),
        ),
      ),
    ),
    Effect.forkScoped,
  );

  yield* syncIfChanged().pipe(
    Effect.catchCause((cause) =>
      Effect.logDebug("Peer host state sync local scan failed", { cause }),
    ),
    Effect.repeat(localScanSchedule),
    Effect.delay(localScanInterval),
    Effect.forkScoped,
  );
  yield* retryPending().pipe(
    Effect.catchCause((cause) =>
      Effect.logDebug("Pending peer host state sync retry failed", { cause }),
    ),
    Effect.repeat(pendingSchedule),
    Effect.delay(pendingRetryInterval),
    Effect.forkScoped,
  );
  yield* syncNow().pipe(
    Effect.catchCause((cause) =>
      Effect.logDebug("Periodic peer host state sync failed", { cause }),
    ),
    Effect.repeat(periodicSchedule),
    Effect.delay(periodicSyncInterval),
    Effect.forkScoped,
  );

  return HostStateSync.of({
    syncNow: syncNow(),
    syncPeer,
    getLocalSnapshot: captureLocal(),
    getFleetHostState: getFleetHostState(),
  });
});

export const makeLayer = (options?: HostStateSyncOptions) =>
  Layer.effect(HostStateSync, make(options));

export const layer = makeLayer();
