import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import { managedCapabilityDenial } from "@t3tools/contracts/managedPolicy";
import type {
  PeerLinkAgentConfigFile,
  PeerLinkAgentConfigSyncRequest,
  PeerLinkAgentConfigSyncResponse,
} from "@t3tools/contracts/peerLink";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as Settings from "../serverSettings.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { applyIncomingAgentConfigFiles } from "./PeerAgentConfigSyncApply.ts";
import { collectSyncableAgentConfigFiles } from "./PeerAgentConfigSyncPortable.ts";
import { areAgentConfigFilesEqual } from "./PeerAgentConfigSyncRules.ts";

const SYNC_PEER_CONCURRENCY = 4;
const DEFAULT_LOCAL_SCAN_INTERVAL = Duration.minutes(5);
const DEFAULT_PENDING_RETRY_INTERVAL = Duration.minutes(15);
const DEFAULT_PERIODIC_SYNC_INTERVAL = Duration.hours(6);

export interface PeerAgentConfigSyncOptions {
  readonly localScanInterval?: Duration.Input;
  readonly pendingRetryInterval?: Duration.Input;
  readonly periodicSyncInterval?: Duration.Input;
}

const AgentConfigSyncApi = HttpApi.make(EnvironmentHttpApi.identifier)
  .add(EnvironmentHttpApi.groups.peerLink)
  .annotateMerge(EnvironmentHttpApi.annotations);

export class PeerAgentConfigSyncRefused extends Schema.TaggedError<PeerAgentConfigSyncRefused>()(
  "PeerAgentConfigSyncRefused",
  {
    reason: Schema.Literals(["disabled", "not_a_full_access_link"]),
    message: Schema.String,
  },
) {}

export class PeerAgentConfigSyncReceiver extends Context.Service<
  PeerAgentConfigSyncReceiver,
  {
    readonly apply: (
      caller: EnvironmentAuth.McpClientSession,
      request: PeerLinkAgentConfigSyncRequest,
    ) => Effect.Effect<PeerLinkAgentConfigSyncResponse, PeerAgentConfigSyncRefused>;
  }
>()("t3/peer/PeerAgentConfigSync/PeerAgentConfigSyncReceiver") {}

export class PeerAgentConfigSync extends Context.Service<
  PeerAgentConfigSync,
  {
    readonly syncNow: Effect.Effect<void>;
    readonly syncPeer: (environmentId: EnvironmentId) => Effect.Effect<void>;
  }
>()("t3/peer/PeerAgentConfigSync") {}

const makeReceiver = Effect.gen(function* () {
  const serverSettings = yield* Settings.ServerSettingsService;
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const homeDir = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const maxRuntimeMode = serverSettings.managedPolicy?.limits?.maxRuntimeMode;
  const disabled = managedCapabilityDenial(serverSettings.managedPolicy, "linkedEnvironments");
  const applyLock = yield* Semaphore.make(1);

  const apply: PeerAgentConfigSyncReceiver["Service"]["apply"] = Effect.fn(
    "PeerAgentConfigSyncReceiver.apply",
  )(function* (caller, request) {
    if (disabled !== undefined) {
      return yield* new PeerAgentConfigSyncRefused({ reason: "disabled", message: disabled });
    }
    if (
      !caller.peerLink ||
      caller.access !== "full-access" ||
      (maxRuntimeMode !== undefined && maxRuntimeMode !== "full-access")
    ) {
      return yield* new PeerAgentConfigSyncRefused({
        reason: "not_a_full_access_link",
        message: "Only a full-access link may sync agent config here.",
      });
    }

    const result = yield* applyLock.withPermits(1)(
      applyIncomingAgentConfigFiles({
        files: request.files,
        homeDir,
        platform,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, pathService),
      ),
    );

    if (result.applied.length > 0) {
      yield* Effect.logInfo("Applied synced agent config files from peer link", {
        applied: result.applied,
      });
    }

    return result;
  });

  return PeerAgentConfigSyncReceiver.of({ apply });
});

export const layerReceiver = Layer.effect(PeerAgentConfigSyncReceiver, makeReceiver);

const make = Effect.fn("PeerAgentConfigSync.make")(function* (
  options?: PeerAgentConfigSyncOptions,
) {
  const links = yield* PeerLinks.PeerLinks;
  const httpClient = yield* HttpClient.HttpClient;
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const homeDir = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const lastPushed = yield* Ref.make<ReadonlyArray<PeerLinkAgentConfigFile> | null>(null);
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

  const collectLocal = () =>
    collectSyncableAgentConfigFiles(homeDir, platform).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, pathService),
    );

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

  const pushToPeer = Effect.fn("PeerAgentConfigSync.pushToPeer")(function* (
    environmentId: EnvironmentId,
    files: ReadonlyArray<PeerLinkAgentConfigFile>,
  ) {
    const stored = yield* links.get(environmentId).pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(stored)) {
      yield* clearPending(environmentId);
      return;
    }
    if (stored.value.access !== "full-access") {
      yield* clearPending(environmentId);
      return;
    }
    if (DateTime.isLessThanOrEqualTo(stored.value.expiresAt, yield* DateTime.now)) {
      yield* clearPending(environmentId);
      return;
    }

    const resolved = yield* links.resolve(environmentId).pipe(Effect.result);
    if (resolved._tag === "Failure") {
      if (resolved.failure.reason === "unreachable") {
        yield* markPending(environmentId);
      } else {
        yield* clearPending(environmentId);
      }
      return;
    }
    const peer = resolved.success;
    if (peer.capabilities.linkAgentConfigSync !== true) {
      yield* clearPending(environmentId);
      return;
    }

    let responseStatus: number | undefined;
    const observedHttpClient = HttpClient.transform(
      httpClient.pipe(
        HttpClient.tap((response) => {
          responseStatus = response.status;
          return Option.match(
            Option.filter(
              Option.flatMap(
                Option.fromNullishOr(response.headers[McpInvocationContext.LINK_EXPIRES_AT_HEADER]),
                DateTime.make,
              ),
              (expiresAt) => DateTime.isGreaterThan(expiresAt, stored.value.expiresAt),
            ),
            {
              onNone: () => Effect.void,
              onSome: (expiresAt) =>
                links
                  .recordExpiry(environmentId, expiresAt)
                  .pipe(Effect.ignoreCause({ log: true })),
            },
          );
        }),
      ),
      (response) =>
        response.pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" })),
    );
    const api = yield* HttpApiClient.make(AgentConfigSyncApi, { baseUrl: peer.url }).pipe(
      Effect.provideService(HttpClient.HttpClient, observedHttpClient),
    );
    const pushed = yield* api.peerLink
      .agentConfigSync({
        headers: { authorization: `Bearer ${peer.token}` },
        payload: { files: [...files] },
      })
      .pipe(
        Effect.timeout(PeerLinks.probeTimeout(peer.url)),
        Effect.as(true),
        Effect.catchCause((cause) =>
          (responseStatus !== undefined && responseStatus >= 400
            ? Effect.logWarning("Peer agent config sync rejected", {
                environmentId,
                status: responseStatus,
                cause,
              })
            : Effect.logDebug("Peer agent config sync skipped", {
                environmentId,
                cause,
              })
          ).pipe(Effect.as(false)),
        ),
      );
    const permanentClientRejection =
      responseStatus !== undefined &&
      responseStatus >= 400 &&
      responseStatus < 500 &&
      responseStatus !== 408 &&
      responseStatus !== 429;
    if (pushed || permanentClientRejection) yield* clearPending(environmentId);
    else yield* markPending(environmentId);
  });

  const syncWithFiles = Effect.fn("PeerAgentConfigSync.syncWithFiles")(function* (
    files: ReadonlyArray<PeerLinkAgentConfigFile>,
  ) {
    if (links.disabled !== undefined || files.length === 0) return;
    const peers = yield* links.names.pipe(Effect.orElseSucceed(() => []));
    if (peers.length === 0) return;
    yield* Effect.forEach(peers, (peer) => pushToPeer(peer.environmentId, files), {
      concurrency: SYNC_PEER_CONCURRENCY,
      discard: true,
    });
  });

  const syncNow = Effect.fn("PeerAgentConfigSync.syncNow")(function* () {
    const files = yield* collectLocal();
    yield* Ref.set(lastPushed, files);
    yield* syncWithFiles(files);
  });

  const syncIfChanged = Effect.fn("PeerAgentConfigSync.syncIfChanged")(function* () {
    if (links.disabled !== undefined) return;
    const next = yield* collectLocal();
    const previous = yield* Ref.get(lastPushed);
    if (previous !== null && areAgentConfigFilesEqual(previous, next)) return;
    yield* Ref.set(lastPushed, next);
    yield* syncWithFiles(next);
  });

  const syncPeer = Effect.fn("PeerAgentConfigSync.syncPeer")(function* (
    environmentId: EnvironmentId,
  ) {
    if (links.disabled !== undefined) return;
    const files = yield* collectLocal();
    if (files.length === 0) return;
    yield* pushToPeer(environmentId, files);
  });

  const retryPending = Effect.fn("PeerAgentConfigSync.retryPending")(function* () {
    if (links.disabled !== undefined) return;
    const pending = yield* Ref.get(pendingPeers);
    if (pending.size === 0) return;
    const files = yield* collectLocal();
    if (files.length === 0) {
      yield* Ref.set(pendingPeers, new Set());
      return;
    }
    const activePeers = yield* links.names.pipe(Effect.orElseSucceed(() => []));
    const activeIds = new Set(activePeers.map((peer) => peer.environmentId));
    const toRetry = [...pending].filter((id) => activeIds.has(id));
    if (toRetry.length !== pending.size) {
      yield* Ref.update(pendingPeers, (current) => {
        const next = new Set<EnvironmentId>();
        for (const id of current) {
          if (activeIds.has(id)) next.add(id);
        }
        return next;
      });
    }
    if (toRetry.length === 0) return;
    yield* Effect.forEach(toRetry, (environmentId) => pushToPeer(environmentId, files), {
      concurrency: SYNC_PEER_CONCURRENCY,
      discard: true,
    });
  });

  yield* syncNow().pipe(
    Effect.catchCause((cause) =>
      Effect.logDebug("Initial peer agent config sync failed", { cause }),
    ),
    Effect.forkScoped,
  );
  if (links.streamLinked !== undefined) {
    yield* links.streamLinked.pipe(
      Stream.runForEach((environmentId) =>
        syncPeer(environmentId).pipe(
          Effect.catchCause((cause) =>
            Effect.logDebug("Peer agent config sync on link failed", { environmentId, cause }),
          ),
        ),
      ),
      Effect.forkScoped,
    );
  }
  yield* syncIfChanged().pipe(
    Effect.catchCause((cause) => Effect.logDebug("Local peer agent config scan failed", { cause })),
    Effect.repeat(localScanSchedule),
    Effect.delay(localScanInterval),
    Effect.forkScoped,
  );
  yield* retryPending().pipe(
    Effect.catchCause((cause) =>
      Effect.logDebug("Pending peer agent config sync retry failed", { cause }),
    ),
    Effect.repeat(pendingSchedule),
    Effect.delay(pendingRetryInterval),
    Effect.forkScoped,
  );
  yield* syncNow().pipe(
    Effect.catchCause((cause) =>
      Effect.logDebug("Periodic peer agent config sync failed", { cause }),
    ),
    Effect.repeat(periodicSchedule),
    Effect.delay(periodicSyncInterval),
    Effect.forkScoped,
  );

  return PeerAgentConfigSync.of({ syncNow: syncNow(), syncPeer });
});

export const makeLayer = (options?: PeerAgentConfigSyncOptions) =>
  Layer.effect(PeerAgentConfigSync, make(options));

export const layer = makeLayer();
