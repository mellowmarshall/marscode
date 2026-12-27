import type {
  McpServerConfig,
  McpServerName,
  McpServerTransport,
} from "@t3tools/contracts/agentTools";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import { isManagedSettingPath, managedCapabilityDenial } from "@t3tools/contracts/managedPolicy";
import type {
  PeerLinkMcpSyncEntry,
  PeerLinkMcpSyncRequest,
  PeerLinkMcpSyncResponse,
} from "@t3tools/contracts/peerLink";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isCommandAvailable } from "@t3tools/shared/shell";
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
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ManagedProviders from "../policy/managedProviders.ts";
import * as Settings from "../serverSettings.ts";
import * as PeerLinks from "./PeerLinks.ts";
import {
  areMcpSyncEntriesEqual,
  collectSyncableMcpServers,
  MAX_SYNC_MCP_SERVERS,
  sanitizeIncomingMcpTransport,
} from "./PeerMcpSyncPortable.ts";

const SYNC_PEER_CONCURRENCY = 4;
const COMMAND_CHECK_CONCURRENCY = 4;
const SETTINGS_SYNC_DEBOUNCE = Duration.seconds(2);
const COMMAND_CHECK_TIMEOUT = Duration.seconds(5);
const DEFAULT_PENDING_RETRY_INTERVAL = Duration.minutes(15);
const DEFAULT_PERIODIC_SYNC_INTERVAL = Duration.hours(6);

export interface PeerMcpSyncOptions {
  readonly pendingRetryInterval?: Duration.Input;
  readonly periodicSyncInterval?: Duration.Input;
}

const McpSyncApi = HttpApi.make(EnvironmentHttpApi.identifier)
  .add(EnvironmentHttpApi.groups.peerLink)
  .annotateMerge(EnvironmentHttpApi.annotations);

export class PeerMcpSyncRefused extends Schema.TaggedError<PeerMcpSyncRefused>()(
  "PeerMcpSyncRefused",
  {
    reason: Schema.Literals(["disabled", "not_a_full_access_link"]),
    message: Schema.String,
  },
) {}

const commandAvailableSafe = (command: string, env: NodeJS.ProcessEnv) =>
  isCommandAvailable(command, { env }).pipe(
    Effect.timeoutOption(COMMAND_CHECK_TIMEOUT),
    Effect.map(Option.getOrElse(() => false)),
    Effect.orElseSucceed(() => false),
  );

const resolveLocalStdioCommand = Effect.fn("PeerMcpSync.resolveLocalStdioCommand")(function* (
  command: string,
  homeDir: string,
  env: NodeJS.ProcessEnv,
  pathService: Path.Path,
) {
  if (yield* commandAvailableSafe(command, env)) return command;
  if (!command.includes("/") && !command.includes("\\")) {
    const localBin = pathService.join(homeDir, ".local", "bin", command);
    if (yield* commandAvailableSafe(localBin, env)) return localBin;
  }
  return null;
});

export class PeerMcpSyncReceiver extends Context.Service<
  PeerMcpSyncReceiver,
  {
    readonly apply: (
      caller: EnvironmentAuth.McpClientSession,
      request: PeerLinkMcpSyncRequest,
    ) => Effect.Effect<PeerLinkMcpSyncResponse, PeerMcpSyncRefused>;
  }
>()("t3/peer/PeerMcpSync/PeerMcpSyncReceiver") {}

export class PeerMcpSync extends Context.Service<
  PeerMcpSync,
  {
    readonly syncNow: Effect.Effect<void>;
    readonly syncPeer: (environmentId: EnvironmentId) => Effect.Effect<void>;
  }
>()("t3/peer/PeerMcpSync") {}

const makeReceiver = Effect.gen(function* () {
  const serverSettings = yield* Settings.ServerSettingsService;
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const homeDir = yield* HostProcess.HomeDirectory;
  const rawEnv = yield* HostProcess.Environment;
  const env = ManagedProviders.providerHostEnvironment(serverSettings.managedPolicy, rawEnv);
  const maxRuntimeMode = serverSettings.managedPolicy?.limits?.maxRuntimeMode;
  const disabled = managedCapabilityDenial(serverSettings.managedPolicy, "linkedEnvironments");

  const apply: PeerMcpSyncReceiver["Service"]["apply"] = Effect.fn("PeerMcpSyncReceiver.apply")(
    function* (caller, request) {
      if (disabled !== undefined) {
        return yield* new PeerMcpSyncRefused({ reason: "disabled", message: disabled });
      }
      if (
        !caller.peerLink ||
        caller.access !== "full-access" ||
        (maxRuntimeMode !== undefined && maxRuntimeMode !== "full-access")
      ) {
        return yield* new PeerMcpSyncRefused({
          reason: "not_a_full_access_link",
          message: "Only a full-access link may sync MCP servers here.",
        });
      }

      const uniqueEntries: Array<PeerLinkMcpSyncEntry> = [];
      const seen = new Set<McpServerName>();
      for (const entry of request.servers.slice(0, MAX_SYNC_MCP_SERVERS)) {
        if (seen.has(entry.name)) continue;
        seen.add(entry.name);
        uniqueEntries.push(entry);
      }

      const locked =
        isManagedSettingPath(serverSettings.managedPolicy, "mcpServers") ||
        isManagedSettingPath(serverSettings.managedPolicy, "autoProvisionedMcpServerNames");
      if (locked || serverSettings.provisionMcpServers === undefined) {
        return { applied: [], skipped: uniqueEntries.map((entry) => entry.name) };
      }

      const currentSettings = yield* serverSettings.getSettings.pipe(
        Effect.orElseSucceed(() => undefined),
      );
      const existingNames = new Set<string>([
        ...Object.keys(currentSettings?.mcpServers ?? {}),
        ...(currentSettings?.autoProvisionedMcpServerNames ?? []),
      ]);
      const candidates = uniqueEntries.filter((entry) => !existingNames.has(entry.name));
      if (candidates.length === 0) {
        return { applied: [], skipped: uniqueEntries.map((entry) => entry.name) };
      }

      const prepared = yield* Effect.forEach(
        candidates,
        Effect.fnUntraced(function* (entry) {
          const sanitizedTransport = sanitizeIncomingMcpTransport(
            entry.transport,
            homeDir,
            pathService,
          );
          if (sanitizedTransport === null) {
            return { entry, transport: null as McpServerTransport | null };
          }
          if (sanitizedTransport.type === "stdio") {
            const resolvedCommand = yield* resolveLocalStdioCommand(
              sanitizedTransport.command,
              homeDir,
              env,
              pathService,
            ).pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(Path.Path, pathService),
            );
            if (resolvedCommand === null) {
              return { entry, transport: null as McpServerTransport | null };
            }
            const transport: McpServerTransport =
              resolvedCommand === sanitizedTransport.command
                ? sanitizedTransport
                : { ...sanitizedTransport, command: resolvedCommand };
            return { entry, transport };
          }
          return { entry, transport: sanitizedTransport };
        }),
        { concurrency: COMMAND_CHECK_CONCURRENCY },
      );

      const toProvision: Array<{
        readonly name: McpServerName;
        readonly server: McpServerConfig;
        readonly eager: boolean;
      }> = [];
      for (const { entry, transport } of prepared) {
        if (transport === null) continue;
        toProvision.push({
          name: entry.name,
          server: { enabled: true, transport },
          eager: transport.type === "stdio" && entry.eager === true,
        });
      }

      const appliedList =
        toProvision.length === 0
          ? []
          : yield* serverSettings
              .provisionMcpServers(toProvision)
              .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<McpServerName>));
      const appliedSet = new Set<McpServerName>(appliedList);
      const applied = uniqueEntries
        .filter((entry) => appliedSet.has(entry.name))
        .map((entry) => entry.name);
      const skipped = uniqueEntries
        .filter((entry) => !appliedSet.has(entry.name))
        .map((entry) => entry.name);

      if (applied.length > 0) {
        yield* Effect.logInfo("Applied synced MCP servers from peer link", { applied });
      }

      return { applied, skipped };
    },
  );

  return PeerMcpSyncReceiver.of({ apply });
});

export const layerReceiver = Layer.effect(PeerMcpSyncReceiver, makeReceiver);

const make = Effect.fn("PeerMcpSync.make")(function* (options?: PeerMcpSyncOptions) {
  const links = yield* PeerLinks.PeerLinks;
  const serverSettings = yield* Settings.ServerSettingsService;
  const httpClient = yield* HttpClient.HttpClient;
  const homeDir = yield* HostProcess.HomeDirectory;
  const lastPushed = yield* Ref.make<ReadonlyArray<PeerLinkMcpSyncEntry> | null>(null);
  const pendingPeers = yield* Ref.make<ReadonlySet<EnvironmentId>>(new Set());
  const pendingRetryInterval = Duration.fromInputUnsafe(
    options?.pendingRetryInterval ?? DEFAULT_PENDING_RETRY_INTERVAL,
  );
  const periodicSyncInterval = Duration.fromInputUnsafe(
    options?.periodicSyncInterval ?? DEFAULT_PERIODIC_SYNC_INTERVAL,
  );
  const pendingSchedule =
    options?.pendingRetryInterval === undefined
      ? Schedule.jittered(Schedule.spaced(pendingRetryInterval))
      : Schedule.spaced(pendingRetryInterval);
  const periodicSchedule =
    options?.periodicSyncInterval === undefined
      ? Schedule.jittered(Schedule.spaced(periodicSyncInterval))
      : Schedule.spaced(periodicSyncInterval);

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

  const pushToPeer = Effect.fn("PeerMcpSync.pushToPeer")(function* (
    environmentId: EnvironmentId,
    servers: ReadonlyArray<PeerLinkMcpSyncEntry>,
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
    if (peer.capabilities.linkMcpSync !== true) {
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
    const api = yield* HttpApiClient.make(McpSyncApi, { baseUrl: peer.url }).pipe(
      Effect.provideService(HttpClient.HttpClient, observedHttpClient),
    );
    const pushed = yield* api.peerLink
      .mcpSync({
        headers: { authorization: `Bearer ${peer.token}` },
        payload: { servers: [...servers] },
      })
      .pipe(
        Effect.timeout(PeerLinks.probeTimeout(peer.url)),
        Effect.as(true),
        Effect.catchCause((cause) =>
          Effect.logDebug("Peer MCP sync skipped", {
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

  const syncWithServers = Effect.fn("PeerMcpSync.syncWithServers")(function* (
    servers: ReadonlyArray<PeerLinkMcpSyncEntry>,
  ) {
    if (links.disabled !== undefined || servers.length === 0) return;
    const peers = yield* links.names.pipe(Effect.orElseSucceed(() => []));
    if (peers.length === 0) return;
    yield* Effect.forEach(peers, (peer) => pushToPeer(peer.environmentId, servers), {
      concurrency: SYNC_PEER_CONCURRENCY,
      discard: true,
    });
  });

  const syncNow = Effect.fn("PeerMcpSync.syncNow")(function* () {
    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => undefined));
    if (settings === undefined) return;
    const servers = collectSyncableMcpServers(settings, homeDir);
    yield* Ref.set(lastPushed, servers);
    yield* syncWithServers(servers);
  });

  const syncPeer = Effect.fn("PeerMcpSync.syncPeer")(function* (environmentId: EnvironmentId) {
    if (links.disabled !== undefined) return;
    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => undefined));
    if (settings === undefined) return;
    const servers = collectSyncableMcpServers(settings, homeDir);
    if (servers.length === 0) return;
    yield* pushToPeer(environmentId, servers);
  });

  const retryPending = Effect.fn("PeerMcpSync.retryPending")(function* () {
    if (links.disabled !== undefined) return;
    const pending = yield* Ref.get(pendingPeers);
    if (pending.size === 0) return;
    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => undefined));
    if (settings === undefined) return;
    const servers = collectSyncableMcpServers(settings, homeDir);
    if (servers.length === 0) {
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
    yield* Effect.forEach(toRetry, (environmentId) => pushToPeer(environmentId, servers), {
      concurrency: SYNC_PEER_CONCURRENCY,
      discard: true,
    });
  });

  const settingsChanges = yield* serverSettings.subscribeChanges;
  yield* syncNow().pipe(
    Effect.catchCause((cause) => Effect.logDebug("Initial peer MCP sync failed", { cause })),
    Effect.forkScoped,
  );
  if (links.streamLinked !== undefined) {
    yield* links.streamLinked.pipe(
      Stream.runForEach((environmentId) =>
        syncPeer(environmentId).pipe(
          Effect.catchCause((cause) =>
            Effect.logDebug("Peer MCP sync on link failed", { environmentId, cause }),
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
        const next = collectSyncableMcpServers(settings, homeDir);
        const previous = yield* Ref.get(lastPushed);
        if (previous !== null && areMcpSyncEntriesEqual(previous, next)) return;
        yield* Ref.set(lastPushed, next);
        yield* syncWithServers(next);
      }).pipe(
        Effect.catchCause((cause) => Effect.logDebug("Peer MCP sync update failed", { cause })),
      ),
    ),
    Effect.forkScoped,
  );
  yield* retryPending().pipe(
    Effect.catchCause((cause) => Effect.logDebug("Pending peer MCP sync retry failed", { cause })),
    Effect.repeat(pendingSchedule),
    Effect.delay(pendingRetryInterval),
    Effect.forkScoped,
  );
  yield* syncNow().pipe(
    Effect.catchCause((cause) => Effect.logDebug("Periodic peer MCP sync failed", { cause })),
    Effect.repeat(periodicSchedule),
    Effect.delay(periodicSyncInterval),
    Effect.forkScoped,
  );

  return PeerMcpSync.of({ syncNow: syncNow(), syncPeer });
});

export const makeLayer = (options?: PeerMcpSyncOptions) => Layer.effect(PeerMcpSync, make(options));

export const layer = makeLayer();
