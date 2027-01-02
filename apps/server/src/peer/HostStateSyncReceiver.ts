import type {
  PeerLinkHostStateSyncRequest,
  PeerLinkHostStateSyncResponse,
} from "@t3tools/contracts/hostState";
import { managedCapabilityDenial } from "@t3tools/contracts/managedPolicy";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedProviders from "../policy/managedProviders.ts";
import { reconcileCernoForHost } from "../plugins/PluginCliSync.ts";
import * as Settings from "../serverSettings.ts";
import { applyIncomingHostState } from "./HostStateApply.ts";
import { captureHostStateSummary } from "./HostStateCapture.ts";
import { HostStateStore, HostStateStoreService } from "./HostStateStore.ts";

export interface HostStateSyncReceiverOptions {
  readonly hostConfigPath?: string | undefined;
  readonly prefix?: string | undefined;
  readonly arch?: string | undefined;
  readonly reconcileSourcePlugins?: boolean | undefined;
}

export class PeerHostStateSyncRefused extends Schema.TaggedError<PeerHostStateSyncRefused>()(
  "PeerHostStateSyncRefused",
  {
    reason: Schema.Literals(["disabled", "not_a_full_access_link"]),
    message: Schema.String,
  },
) {}

export class HostStateSyncReceiver extends Context.Service<
  HostStateSyncReceiver,
  {
    readonly apply: (
      caller: EnvironmentAuth.McpClientSession,
      request: PeerLinkHostStateSyncRequest,
    ) => Effect.Effect<PeerLinkHostStateSyncResponse, PeerHostStateSyncRefused>;
  }
>()("t3/peer/HostStateSyncReceiver") {}

const CERNO_RECEIVER_BACKOFF_MS = [60_000, 300_000, 900_000] as const;

const makeReceiver = Effect.fn("HostStateSyncReceiver.make")(function* (
  options?: HostStateSyncReceiverOptions,
) {
  const serverSettings = yield* Settings.ServerSettingsService;
  const serverEnv = yield* ServerEnvironment.ServerEnvironment;
  const configOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const sharedStoreOpt = yield* Effect.serviceOption(HostStateStoreService);
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const homeDir = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const hostArch = yield* HostProcess.Architecture;
  const rawEnv = yield* HostProcess.Environment;
  const env = ManagedProviders.providerHostEnvironment(serverSettings.managedPolicy, rawEnv);
  const stateDir = Option.isSome(configOpt) ? configOpt.value.stateDir : undefined;
  const maxRuntimeMode = serverSettings.managedPolicy?.limits?.maxRuntimeMode;
  const disabled = managedCapabilityDenial(serverSettings.managedPolicy, "linkedEnvironments");
  const scope = yield* Effect.scope;
  const applyLock = yield* Semaphore.make(1);
  const cernoLock = yield* Semaphore.make(1);
  let cernoFailures = 0;
  let cernoNextRetryAtMs = 0;
  const store = Option.isSome(sharedStoreOpt) ? sharedStoreOpt.value : new HostStateStore(stateDir);
  const allowSourceReconcile = options?.reconcileSourcePlugins ?? false;

  const apply: HostStateSyncReceiver["Service"]["apply"] = Effect.fn("HostStateSyncReceiver.apply")(
    function* (caller, request) {
      if (disabled !== undefined) {
        return yield* new PeerHostStateSyncRefused({ reason: "disabled", message: disabled });
      }
      if (
        !caller.peerLink ||
        caller.access !== "full-access" ||
        (maxRuntimeMode !== undefined && maxRuntimeMode !== "full-access")
      ) {
        return yield* new PeerHostStateSyncRefused({
          reason: "not_a_full_access_link",
          message: "Only a full-access link may sync host state here.",
        });
      }

      const result = yield* applyLock.withPermits(1)(
        Effect.gen(function* () {
          const applied = yield* applyIncomingHostState({
            snapshot: request.snapshot,
            serverSettings,
            store,
            homeDir,
            stateDir: stateDir ?? pathService.join(homeDir, ".t3", "userdata"),
            platform,
            arch: options?.arch ?? hostArch,
            prefix: options?.prefix,
            hostConfigPath: options?.hostConfigPath,
            env,
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, pathService),
          );

          const descriptor = yield* serverEnv.getDescriptor;
          const latestSettings = yield* serverSettings.getSettings.pipe(Effect.orDie);
          const nowMs = yield* Clock.currentTimeMillis;
          const summary = captureHostStateSummary({
            descriptor,
            settings: latestSettings,
            store,
            homeDir,
            platform,
            arch: options?.arch ?? hostArch,
            prefix: options?.prefix,
            stateDir,
            hostConfigPath: options?.hostConfigPath,
            env,
            nowMs,
            agentConfigFileCount:
              applied.applied.agentConfig.length + applied.skipped.agentConfig.length,
          });

          return { ...applied, summary };
        }),
      );

      if (result.shouldReconcileCerno && allowSourceReconcile) {
        const triggerNowMs = yield* Clock.currentTimeMillis;
        if (triggerNowMs >= cernoNextRetryAtMs) {
          yield* cernoLock
            .withPermitsIfAvailable(1)(
              Effect.gen(function* () {
                const infos: string[] = [];
                const warnings: string[] = [];
                const cernoRes = yield* Effect.promise(() =>
                  reconcileCernoForHost({
                    enabled: true,
                    platform,
                    arch: options?.arch ?? hostArch,
                    homeDir,
                    prefix: options?.prefix,
                    env,
                    log: (msg) => infos.push(msg),
                    warn: (msg) => warnings.push(msg),
                  }).catch((err) => {
                    warnings.push(
                      `host-state-sync: cerno reconcile error: ${err instanceof Error ? err.message : String(err)}`,
                    );
                    return { action: "failed" as const };
                  }),
                );
                if (cernoRes.action === "failed") {
                  const backoffMs =
                    CERNO_RECEIVER_BACKOFF_MS[
                      Math.min(cernoFailures, CERNO_RECEIVER_BACKOFF_MS.length - 1)
                    ] ?? 900_000;
                  cernoFailures += 1;
                  cernoNextRetryAtMs = (yield* Clock.currentTimeMillis) + backoffMs;
                } else {
                  cernoFailures = 0;
                  cernoNextRetryAtMs = 0;
                }
                for (const msg of infos) yield* Effect.logInfo(msg);
                for (const msg of warnings) yield* Effect.logWarning(msg);
              }),
            )
            .pipe(Effect.forkIn(scope));
        }
      }

      const appliedCount =
        result.applied.providers.length +
        (result.applied.providerSettings?.length ?? 0) +
        result.applied.mcpServers.length +
        result.applied.agentConfig.length +
        result.applied.plugins.length +
        (result.applied.hostConfig ? 1 : 0);
      if (appliedCount > 0) {
        yield* Effect.logInfo("Applied synced host state from peer link", {
          applied: result.applied,
        });
      }

      return {
        applied: result.applied,
        skipped: result.skipped,
        summary: result.summary,
      };
    },
  );

  return HostStateSyncReceiver.of({ apply });
});

export const makeReceiverLayer = (options?: HostStateSyncReceiverOptions) =>
  Layer.effect(HostStateSyncReceiver, makeReceiver(options));

export const layerReceiver = makeReceiverLayer({ reconcileSourcePlugins: true });
