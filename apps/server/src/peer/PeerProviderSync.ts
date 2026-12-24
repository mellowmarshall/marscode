import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import { managedCapabilityDenial } from "@t3tools/contracts/managedPolicy";
import type {
  PeerLinkProviderSyncEntry,
  PeerLinkProviderSyncRequest,
  PeerLinkProviderSyncResponse,
} from "@t3tools/contracts/peerLink";
import {
  type ProviderDriverKind,
  type ProviderInstanceConfig,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import { resolveProviderInstanceEnabled, type ServerSettings } from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ManagedProviders from "../policy/managedProviders.ts";
import { isDriverAvailableForPeerSync } from "../provider/autoEnableProviders.ts";
import { BUILT_IN_DRIVERS } from "../provider/builtInDrivers.ts";
import * as Settings from "../serverSettings.ts";
import * as PeerLinks from "./PeerLinks.ts";

const DEV_REPLAY_INSTANCE_ID = ProviderInstanceId.make("devReplay");
const MAX_SYNC_PROVIDERS = 64;
const SYNC_PEER_CONCURRENCY = 4;
const SETTINGS_SYNC_DEBOUNCE = Duration.seconds(2);
const DEFAULT_PENDING_RETRY_INTERVAL = Duration.minutes(15);
const DEFAULT_PERIODIC_SYNC_INTERVAL = Duration.hours(6);

export interface PeerProviderSyncOptions {
  readonly pendingRetryInterval?: Duration.Input;
  readonly periodicSyncInterval?: Duration.Input;
}

const REGISTERED_DRIVERS: ReadonlySet<ProviderDriverKind> = new Set(
  BUILT_IN_DRIVERS.map((driver) => driver.driverKind),
);

const ProviderSyncApi = HttpApi.make(EnvironmentHttpApi.identifier)
  .add(EnvironmentHttpApi.groups.peerLink)
  .annotateMerge(EnvironmentHttpApi.annotations);

export class PeerProviderSyncRefused extends Schema.TaggedError<PeerProviderSyncRefused>()(
  "PeerProviderSyncRefused",
  {
    reason: Schema.Literals(["disabled", "not_a_full_access_link"]),
    message: Schema.String,
  },
) {}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function trimOptionalString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= maxLength ? trimmed : undefined;
}

function sanitizePortableConfig(
  driver: ProviderDriverKind,
  rawConfig: unknown,
): Record<string, unknown> | null | undefined {
  if (driver === "acpRegistry") {
    const config = asRecord(rawConfig);
    if (config === null) return null;
    const source = config["source"];
    if (source !== undefined && source !== "registry") return null;
    const agentId = trimOptionalString(config["agentId"], 128);
    if (agentId === undefined) return null;
    const authMethodId = trimOptionalString(config["authMethodId"], 128);
    return {
      source: "registry",
      agentId,
      ...(authMethodId === undefined ? {} : { authMethodId }),
    };
  }
  return undefined;
}

export function collectSyncableProviders(
  settings: Pick<ServerSettings, "providerInstances">,
  allowedDrivers: ReadonlySet<ProviderDriverKind> = REGISTERED_DRIVERS,
): ReadonlyArray<PeerLinkProviderSyncEntry> {
  const entries: Array<PeerLinkProviderSyncEntry> = [];
  const sortedIds = Object.keys(settings.providerInstances).toSorted();
  for (const rawId of sortedIds) {
    if (entries.length >= MAX_SYNC_PROVIDERS) break;
    const instanceId = rawId as ProviderInstanceId;
    if (instanceId === DEV_REPLAY_INSTANCE_ID) continue;
    const instance = settings.providerInstances[instanceId];
    if (instance === undefined) continue;
    if (!allowedDrivers.has(instance.driver)) continue;
    if (!resolveProviderInstanceEnabled(instance)) continue;
    const config = sanitizePortableConfig(instance.driver, instance.config);
    if (config === null) continue;
    const displayName = trimOptionalString(instance.displayName, 160);
    const accentColor = trimOptionalString(instance.accentColor, 64);
    entries.push({
      instanceId,
      driver: instance.driver,
      ...(displayName === undefined ? {} : { displayName }),
      ...(accentColor === undefined ? {} : { accentColor }),
      ...(config === undefined ? {} : { config }),
    });
  }
  return entries;
}

function sanitizeIncomingProviderSyncEntry(
  entry: PeerLinkProviderSyncEntry,
  allowedDrivers: ReadonlySet<ProviderDriverKind> = REGISTERED_DRIVERS,
): ProviderInstanceConfig | null {
  if (entry.instanceId === DEV_REPLAY_INSTANCE_ID) return null;
  if (!allowedDrivers.has(entry.driver)) return null;
  const config = sanitizePortableConfig(entry.driver, entry.config);
  if (config === null) return null;
  const displayName = trimOptionalString(entry.displayName, 160);
  const accentColor = trimOptionalString(entry.accentColor, 64);
  return {
    driver: entry.driver,
    enabled: true,
    ...(displayName === undefined ? {} : { displayName }),
    ...(accentColor === undefined ? {} : { accentColor }),
    ...(config === undefined ? {} : { config }),
  };
}

export class PeerProviderSyncReceiver extends Context.Service<
  PeerProviderSyncReceiver,
  {
    readonly apply: (
      caller: EnvironmentAuth.McpClientSession,
      request: PeerLinkProviderSyncRequest,
    ) => Effect.Effect<PeerLinkProviderSyncResponse, PeerProviderSyncRefused>;
  }
>()("t3/peer/PeerProviderSync/PeerProviderSyncReceiver") {}

export class PeerProviderSync extends Context.Service<
  PeerProviderSync,
  {
    readonly syncNow: Effect.Effect<void>;
    readonly syncPeer: (environmentId: EnvironmentId) => Effect.Effect<void>;
  }
>()("t3/peer/PeerProviderSync") {}

const makeReceiver = Effect.gen(function* () {
  const serverSettings = yield* Settings.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homeDir = yield* HostProcess.HomeDirectory;
  const rawEnv = yield* HostProcess.Environment;
  const env = ManagedProviders.providerHostEnvironment(serverSettings.managedPolicy, rawEnv);
  const maxRuntimeMode = serverSettings.managedPolicy?.limits?.maxRuntimeMode;
  const disabled = managedCapabilityDenial(serverSettings.managedPolicy, "linkedEnvironments");

  const apply: PeerProviderSyncReceiver["Service"]["apply"] = Effect.fn(
    "PeerProviderSyncReceiver.apply",
  )(function* (caller, request) {
    if (disabled !== undefined) {
      return yield* new PeerProviderSyncRefused({ reason: "disabled", message: disabled });
    }
    if (
      !caller.peerLink ||
      caller.access !== "full-access" ||
      (maxRuntimeMode !== undefined && maxRuntimeMode !== "full-access")
    ) {
      return yield* new PeerProviderSyncRefused({
        reason: "not_a_full_access_link",
        message: "Only a full-access link may sync providers here.",
      });
    }

    const applied: Array<ProviderInstanceId> = [];
    const skipped: Array<ProviderInstanceId> = [];
    const seen = new Set<ProviderInstanceId>();

    for (const entry of request.providers.slice(0, MAX_SYNC_PROVIDERS)) {
      if (seen.has(entry.instanceId)) continue;
      seen.add(entry.instanceId);
      if (
        ManagedProviders.disallowedDriverReason(serverSettings.managedPolicy, entry.driver) !==
        undefined
      ) {
        skipped.push(entry.instanceId);
        continue;
      }
      const sanitized = sanitizeIncomingProviderSyncEntry(entry);
      if (sanitized === null) {
        skipped.push(entry.instanceId);
        continue;
      }
      const locallyRunnable = yield* isDriverAvailableForPeerSync(entry.driver, {
        env,
        homeDir,
        stateDir: config.stateDir,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
      if (!locallyRunnable) {
        skipped.push(entry.instanceId);
        continue;
      }
      const provisioned =
        serverSettings.provisionProviderInstance !== undefined
          ? yield* serverSettings
              .provisionProviderInstance(entry.instanceId, sanitized)
              .pipe(Effect.orElseSucceed(() => false))
          : false;
      if (provisioned) applied.push(entry.instanceId);
      else skipped.push(entry.instanceId);
    }

    if (applied.length > 0) {
      yield* Effect.logInfo("Applied synced providers from peer link", { applied });
    }

    return { applied, skipped };
  });

  return PeerProviderSyncReceiver.of({ apply });
});

export const layerReceiver = Layer.effect(PeerProviderSyncReceiver, makeReceiver);

const make = Effect.fn("PeerProviderSync.make")(function* (options?: PeerProviderSyncOptions) {
  const links = yield* PeerLinks.PeerLinks;
  const serverSettings = yield* Settings.ServerSettingsService;
  const httpClient = yield* HttpClient.HttpClient;
  const lastPushed = yield* Ref.make<ReadonlyArray<PeerLinkProviderSyncEntry> | null>(null);
  const pendingPeers = yield* Ref.make<ReadonlySet<EnvironmentId>>(new Set());
  const pendingRetryInterval = Duration.fromInputUnsafe(
    options?.pendingRetryInterval ?? DEFAULT_PENDING_RETRY_INTERVAL,
  );
  const periodicSyncInterval = Duration.fromInputUnsafe(
    options?.periodicSyncInterval ?? DEFAULT_PERIODIC_SYNC_INTERVAL,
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

  const pushToPeer = Effect.fn("PeerProviderSync.pushToPeer")(function* (
    environmentId: EnvironmentId,
    providers: ReadonlyArray<PeerLinkProviderSyncEntry>,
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
    if (peer.capabilities.linkProviderSync !== true) {
      yield* clearPending(environmentId);
      return;
    }

    let responseStatus: number | undefined;
    const observedHttpClient = httpClient.pipe(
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
              links.recordExpiry(environmentId, expiresAt).pipe(Effect.ignoreCause({ log: true })),
          },
        );
      }),
    );
    const api = yield* HttpApiClient.make(ProviderSyncApi, { baseUrl: peer.url }).pipe(
      Effect.provideService(HttpClient.HttpClient, observedHttpClient),
    );
    const pushed = yield* api.peerLink
      .providerSync({
        headers: { authorization: `Bearer ${peer.token}` },
        payload: { providers: [...providers] },
      })
      .pipe(
        Effect.timeout(PeerLinks.probeTimeout(peer.url)),
        Effect.as(true),
        Effect.catchCause((cause) =>
          Effect.logDebug("Peer provider sync skipped", {
            environmentId,
            cause,
          }).pipe(Effect.as(false)),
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

  const syncWithProviders = Effect.fn("PeerProviderSync.syncWithProviders")(function* (
    providers: ReadonlyArray<PeerLinkProviderSyncEntry>,
  ) {
    if (links.disabled !== undefined || providers.length === 0) return;
    const peers = yield* links.names.pipe(Effect.orElseSucceed(() => []));
    if (peers.length === 0) return;
    yield* Effect.forEach(peers, (peer) => pushToPeer(peer.environmentId, providers), {
      concurrency: SYNC_PEER_CONCURRENCY,
      discard: true,
    });
  });

  const syncNow = Effect.fn("PeerProviderSync.syncNow")(function* () {
    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => undefined));
    if (settings === undefined) return;
    const providers = collectSyncableProviders(settings);
    yield* Ref.set(lastPushed, providers);
    yield* syncWithProviders(providers);
  });

  const syncPeer = Effect.fn("PeerProviderSync.syncPeer")(function* (environmentId: EnvironmentId) {
    if (links.disabled !== undefined) return;
    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => undefined));
    if (settings === undefined) return;
    const providers = collectSyncableProviders(settings);
    if (providers.length === 0) return;
    yield* pushToPeer(environmentId, providers);
  });

  const retryPending = Effect.fn("PeerProviderSync.retryPending")(function* () {
    if (links.disabled !== undefined) return;
    const pending = yield* Ref.get(pendingPeers);
    if (pending.size === 0) return;
    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => undefined));
    if (settings === undefined) return;
    const providers = collectSyncableProviders(settings);
    if (providers.length === 0) {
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
    yield* Effect.forEach(toRetry, (environmentId) => pushToPeer(environmentId, providers), {
      concurrency: SYNC_PEER_CONCURRENCY,
      discard: true,
    });
  });

  const settingsChanges = yield* serverSettings.subscribeChanges;
  yield* syncNow().pipe(
    Effect.catchCause((cause) => Effect.logDebug("Initial peer provider sync failed", { cause })),
    Effect.forkScoped,
  );
  if (links.streamLinked !== undefined) {
    yield* links.streamLinked.pipe(
      Stream.runForEach((environmentId) =>
        syncPeer(environmentId).pipe(
          Effect.catchCause((cause) =>
            Effect.logDebug("Peer provider sync on link failed", { environmentId, cause }),
          ),
        ),
      ),
      Effect.forkScoped,
    );
  }
  yield* settingsChanges.pipe(
    Stream.debounce(SETTINGS_SYNC_DEBOUNCE),
    Stream.runForEach((settings) =>
      Effect.gen(function* () {
        const next = collectSyncableProviders(settings);
        const previous = yield* Ref.get(lastPushed);
        if (previous !== null && Equal.equals(previous, next)) return;
        yield* Ref.set(lastPushed, next);
        yield* syncWithProviders(next);
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logDebug("Peer provider sync update failed", { cause }),
        ),
      ),
    ),
    Effect.forkScoped,
  );
  yield* retryPending().pipe(
    Effect.catchCause((cause) =>
      Effect.logDebug("Pending peer provider sync retry failed", { cause }),
    ),
    Effect.repeat(Schedule.spaced(pendingRetryInterval)),
    Effect.delay(pendingRetryInterval),
    Effect.forkScoped,
  );
  yield* syncNow().pipe(
    Effect.catchCause((cause) => Effect.logDebug("Periodic peer provider sync failed", { cause })),
    Effect.repeat(Schedule.spaced(periodicSyncInterval)),
    Effect.delay(periodicSyncInterval),
    Effect.forkScoped,
  );

  return PeerProviderSync.of({ syncNow: syncNow(), syncPeer });
});

export const makeLayer = (options?: PeerProviderSyncOptions) =>
  Layer.effect(PeerProviderSync, make(options));

export const layer = makeLayer();
