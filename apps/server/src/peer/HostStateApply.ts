import type {
  HostStateDomainOutcome,
  HostStatePortablePluginsSettings,
  HostStateProviderSettingKey,
  HostStateSnapshot,
} from "@t3tools/contracts/hostState";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { PluginId } from "@t3tools/contracts/plugins";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { defaultHostConfigPath, writeDevtoolsHostConfig } from "../devtools/DevtoolsConfig.ts";
import * as DevtoolsFleetConfigCache from "../devtools/DevtoolsFleetConfigCache.ts";
import * as ManagedProviders from "../policy/managedProviders.ts";
import { inspectManagedPlugins } from "../plugins/PluginStatusInspect.ts";
import { isDriverAvailableForPeerSync } from "../provider/autoEnableProviders.ts";
import type * as Settings from "../serverSettings.ts";
import { applyIncomingAgentConfigFiles } from "./PeerAgentConfigSyncApply.ts";
import { normalizeSyncMtimeMs } from "./PeerAgentConfigSyncRules.ts";
import {
  extractPortablePluginsSettings,
  observeLocalSettingsSections,
  readLocalHostConfigSnapshot,
} from "./HostStateCapture.ts";
import { applyIncomingMcpServers } from "./HostStateMcpApply.ts";
import {
  collectSyncableProviders,
  MAX_SYNC_PROVIDERS,
  mergePortableProviderMetadata,
  sanitizeIncomingProviderEntry,
} from "./HostStateProviders.ts";
import {
  digestSectionValue,
  HOST_STATE_PROVIDER_SETTING_KEYS,
  type HostStateStore,
} from "./HostStateStore.ts";

const DRIVER_CHECK_CONCURRENCY = 4;
const MAX_SECTION_TIMESTAMP_MS = Date.UTC(2100, 0, 1);

function clampSectionTimestampMs(raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.min(Math.floor(raw), MAX_SECTION_TIMESTAMP_MS);
}

export interface ApplyIncomingHostStateInput {
  readonly snapshot: HostStateSnapshot;
  readonly serverSettings: Settings.ServerSettingsService["Service"];
  readonly store: HostStateStore;
  readonly homeDir: string;
  readonly stateDir: string;
  readonly platform: NodeJS.Platform;
  readonly arch?: string | undefined;
  readonly prefix?: string | undefined;
  readonly hostConfigPath?: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly nowMs?: number | undefined;
}

export interface ApplyIncomingHostStateResult {
  readonly applied: HostStateDomainOutcome;
  readonly skipped: HostStateDomainOutcome;
  readonly shouldReconcileCerno: boolean;
}

export const applyIncomingHostState = Effect.fn("HostStateApply.applyIncomingHostState")(function* (
  input: ApplyIncomingHostStateInput,
): Effect.fn.Return<ApplyIncomingHostStateResult, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
  const { snapshot, serverSettings, store, homeDir, stateDir, platform, env } = input;

  // Observe local settings digests first so unlinked spokes never compare against stale 0 timestamps.
  const currentSettingsBefore = yield* serverSettings.getSettings.pipe(
    Effect.orElseSucceed(() => undefined),
  );
  const localTimestamps =
    currentSettingsBefore !== undefined
      ? observeLocalSettingsSections({
          settings: currentSettingsBefore,
          store,
          homeDir,
          stateDir,
          nowMs,
        }).timestamps
      : store.getTimestamps();

  // 1. Providers (deduplicated & bounded-parallel driver checks; additive for missing + newest-write metadata)
  const appliedProviders: Array<ProviderInstanceId> = [];
  const skippedProviders: Array<ProviderInstanceId> = [];
  const incomingProvidersTs = clampSectionTimestampMs(snapshot.providers.updatedAtMs);
  const providersNewer = incomingProvidersTs > localTimestamps.providers;
  let providersWriteFailed = false;

  const uniqueProviders: Array<(typeof snapshot.providers.entries)[number]> = [];
  const seenProviders = new Set<ProviderInstanceId>();
  for (const entry of snapshot.providers.entries.slice(0, MAX_SYNC_PROVIDERS)) {
    if (seenProviders.has(entry.instanceId)) continue;
    seenProviders.add(entry.instanceId);
    uniqueProviders.push(entry);
  }

  const candidateDrivers = [...new Set(uniqueProviders.map((entry) => entry.driver))];
  const driverAvailList = yield* Effect.forEach(
    candidateDrivers,
    (driver) =>
      isDriverAvailableForPeerSync(driver, { env, homeDir, stateDir }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, pathService),
        Effect.map((available) => [driver, available] as const),
      ),
    { concurrency: DRIVER_CHECK_CONCURRENCY },
  );
  const driverAvailMap = new Map<ProviderDriverKind, boolean>(driverAvailList);

  yield* Effect.gen(function* () {
    store.beginPeerApply("providers");
    const freshSettingsForProviders = yield* serverSettings.getSettings.pipe(
      Effect.orElseSucceed(() => currentSettingsBefore),
    );
    for (const entry of uniqueProviders) {
      if (
        ManagedProviders.disallowedDriverReason(serverSettings.managedPolicy, entry.driver) !==
        undefined
      ) {
        skippedProviders.push(entry.instanceId);
        continue;
      }
      const sanitized = sanitizeIncomingProviderEntry(entry);
      if (sanitized === null || driverAvailMap.get(entry.driver) !== true) {
        skippedProviders.push(entry.instanceId);
        continue;
      }
      const existing = freshSettingsForProviders?.providerInstances[entry.instanceId];
      if (existing === undefined) {
        if (serverSettings.provisionProviderInstance === undefined) {
          skippedProviders.push(entry.instanceId);
          continue;
        }
        const provisioned = yield* serverSettings
          .provisionProviderInstance(entry.instanceId, sanitized)
          .pipe(
            Effect.map((ok) => ({ ok, failed: false })),
            Effect.orElseSucceed(() => ({ ok: false, failed: true })),
          );
        if (provisioned.failed) providersWriteFailed = true;
        if (provisioned.ok) appliedProviders.push(entry.instanceId);
        else skippedProviders.push(entry.instanceId);
      } else if (providersNewer) {
        const merged = mergePortableProviderMetadata(existing, sanitized);
        if (merged !== null) {
          const updated = yield* serverSettings
            .updateProviderInstance({
              operation: "upsert",
              instanceId: entry.instanceId,
              instance: merged,
            })
            .pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            );
          if (updated) {
            appliedProviders.push(entry.instanceId);
          } else {
            providersWriteFailed = true;
            skippedProviders.push(entry.instanceId);
          }
        } else {
          skippedProviders.push(entry.instanceId);
        }
      } else {
        skippedProviders.push(entry.instanceId);
      }
    }

    if (!providersWriteFailed && (appliedProviders.length > 0 || providersNewer)) {
      const latest = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => undefined));
      if (latest !== undefined) {
        store.recordAppliedSection(
          "providers",
          digestSectionValue(collectSyncableProviders(latest)),
          Math.max(localTimestamps.providers, incomingProvidersTs),
        );
      }
    } else if (providersWriteFailed && appliedProviders.length > 0) {
      const latest = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => undefined));
      if (latest !== undefined) {
        store.recordAppliedDigestOnly(
          "providers",
          digestSectionValue(collectSyncableProviders(latest)),
        );
      }
    }
  }).pipe(Effect.ensuring(Effect.sync(() => store.endPeerApply("providers"))));

  // 1b. Portable provider settings (per-key newest-write with per-key managed policy locks)
  const appliedProviderSettings: Array<HostStateProviderSettingKey> = [];
  const skippedProviderSettings: Array<HostStateProviderSettingKey> = [];
  const incomingProviderSettings = snapshot.providers.settings;
  const incomingProviderSettingsTimestamps = snapshot.providers.settingsTimestamps;
  const hasIncomingProviderSettings =
    incomingProviderSettings !== undefined && incomingProviderSettingsTimestamps !== undefined;

  if (hasIncomingProviderSettings) {
    const currentForProviderSettings = yield* serverSettings.getSettings.pipe(
      Effect.orElseSucceed(() => undefined),
    );
    if (currentForProviderSettings === undefined) {
      skippedProviderSettings.push(...HOST_STATE_PROVIDER_SETTING_KEYS);
    } else {
      const freshProviderSettingsTimestamps = observeLocalSettingsSections({
        settings: currentForProviderSettings,
        store,
        homeDir,
        stateDir,
        nowMs,
      }).providerSettingsTimestamps;

      yield* Effect.gen(function* () {
        store.beginPeerApply("providerSettings");

        const patch: {
          antigravityAccountPoolingEnabled?: boolean;
          autoUpdateProviders?: boolean;
        } = {};
        const patchedKeys: Array<HostStateProviderSettingKey> = [];
        const convergedEntries: Array<{
          readonly key: HostStateProviderSettingKey;
          readonly digest: string;
          readonly incomingTimestampMs: number;
        }> = [];

        for (const key of HOST_STATE_PROVIDER_SETTING_KEYS) {
          const incomingTs = clampSectionTimestampMs(incomingProviderSettingsTimestamps[key]);
          const localTs = freshProviderSettingsTimestamps[key];
          const locked = isManagedSettingPath(serverSettings.managedPolicy, key);
          if (locked || incomingTs <= localTs) {
            skippedProviderSettings.push(key);
            continue;
          }
          convergedEntries.push({
            key,
            digest: digestSectionValue(incomingProviderSettings[key]),
            incomingTimestampMs: Math.max(localTs, incomingTs),
          });
          if (currentForProviderSettings[key] !== incomingProviderSettings[key]) {
            patch[key] = incomingProviderSettings[key];
            patchedKeys.push(key);
          } else {
            skippedProviderSettings.push(key);
          }
        }

        let writeFailed = false;
        if (patchedKeys.length > 0) {
          const updated = yield* serverSettings.updateSettings(patch).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
          if (updated) {
            appliedProviderSettings.push(...patchedKeys);
          } else {
            writeFailed = true;
            skippedProviderSettings.push(...patchedKeys);
          }
        }

        if (!writeFailed && convergedEntries.length > 0) {
          store.recordAppliedProviderSettings(convergedEntries);
        }
      }).pipe(Effect.ensuring(Effect.sync(() => store.endPeerApply("providerSettings"))));
    }
  }

  // 2. MCP servers
  const mcpResult = yield* applyIncomingMcpServers({
    entries: snapshot.mcpServers.entries,
    incomingTimestampMs: clampSectionTimestampMs(snapshot.mcpServers.updatedAtMs),
    localTimestampMs: localTimestamps.mcpServers,
    serverSettings,
    store,
    homeDir,
    env,
  }).pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, pathService),
  );

  // 3. Agent config files (per-file mtime newest-write)
  const agentResult = yield* applyIncomingAgentConfigFiles({
    files: snapshot.agentConfig.files,
    homeDir,
    platform,
    nowMs,
  }).pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, pathService),
  );

  // 4. Plugins (newest-write portable settings + source-built cerno trigger)
  const appliedPlugins: Array<PluginId> = [];
  const skippedPlugins: Array<PluginId> = [];
  const incomingPluginsTs = clampSectionTimestampMs(snapshot.plugins.updatedAtMs);
  const pluginsLocked = isManagedSettingPath(serverSettings.managedPolicy, "plugins");
  const allPluginIds: ReadonlyArray<PluginId> = [
    "cerno",
    "playbook",
    "shipQueue",
    "hostGuards",
    "mrp",
  ];
  let shouldReconcileCerno = false;
  let pluginsWriteFailed = false;

  const currentForPlugins = yield* serverSettings.getSettings.pipe(
    Effect.orElseSucceed(() => undefined),
  );
  if (
    !pluginsLocked &&
    currentForPlugins !== undefined &&
    incomingPluginsTs > localTimestamps.plugins
  ) {
    yield* Effect.gen(function* () {
      store.beginPeerApply("plugins");
      const localPortable = extractPortablePluginsSettings(currentForPlugins.plugins);
      const incomingPortable: HostStatePortablePluginsSettings = snapshot.plugins.settings;
      const changedIds: Array<PluginId> = [];
      for (const id of allPluginIds) {
        if (digestSectionValue(localPortable[id]) !== digestSectionValue(incomingPortable[id])) {
          changedIds.push(id);
        }
      }
      if (changedIds.length > 0) {
        const updated = yield* serverSettings
          .updateSettings({
            plugins: {
              cerno: incomingPortable.cerno,
              playbook: incomingPortable.playbook,
              shipQueue: { enabled: incomingPortable.shipQueue.enabled },
              hostGuards: incomingPortable.hostGuards,
              mrp: {
                enabled: incomingPortable.mrp.enabled,
                pollIntervalMs: incomingPortable.mrp.pollIntervalMs,
              },
            },
          })
          .pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
        if (updated) {
          appliedPlugins.push(...changedIds);
        } else {
          pluginsWriteFailed = true;
        }
      }
      if (!pluginsWriteFailed) {
        const latestAfterPlugins = yield* serverSettings.getSettings.pipe(
          Effect.orElseSucceed(() => currentForPlugins),
        );
        store.recordAppliedSection(
          "plugins",
          digestSectionValue(extractPortablePluginsSettings(latestAfterPlugins.plugins)),
          incomingPluginsTs,
        );
      }
    }).pipe(Effect.ensuring(Effect.sync(() => store.endPeerApply("plugins"))));
  }

  for (const id of allPluginIds) {
    if (!appliedPlugins.includes(id)) skippedPlugins.push(id);
  }

  const latestSettings = yield* serverSettings.getSettings.pipe(
    Effect.orElseSucceed(() => currentForPlugins),
  );
  if (latestSettings?.plugins.cerno.enabled) {
    const incomingCerno = snapshot.plugins.sourcePlugins.find((p) => p.pluginId === "cerno");
    const localInspect = inspectManagedPlugins({
      plugins: latestSettings.plugins,
      platform,
      arch: input.arch,
      homeDir,
      prefix: input.prefix,
      env,
    });
    const localCerno = localInspect.installed.find((p) => p.id === "cerno");
    const localCernoSource = localInspect.sourcePlugins.find((p) => p.pluginId === "cerno");
    if (localCerno && localCerno.status !== "unsupported") {
      const missingOrStale = localCerno.status === "missing" || localCerno.status === "stale";
      const newerCommit =
        incomingCerno?.commitSha !== undefined &&
        incomingCerno.commitSha !== localCernoSource?.commitSha &&
        (incomingCerno.commitTimestampMs ?? 0) > (localCernoSource?.commitTimestampMs ?? 0);
      if (missingOrStale || newerCommit) {
        shouldReconcileCerno = true;
      }
    }
  }

  // 5. Host devtools config (host-config.json newest-write mtime stamped atomically BEFORE rename)
  const hostConfigPath = input.hostConfigPath ?? defaultHostConfigPath();
  const localHostCfg = readLocalHostConfigSnapshot(hostConfigPath, nowMs);
  const incomingHostCfgTs =
    snapshot.hostConfig.updatedAtMs > 0
      ? normalizeSyncMtimeMs(snapshot.hostConfig.updatedAtMs, nowMs)
      : 0;
  let appliedHostConfig = false;
  if (
    incomingHostCfgTs > 0 &&
    incomingHostCfgTs > localHostCfg.updatedAtMs &&
    digestSectionValue(localHostCfg.config) !== digestSectionValue(snapshot.hostConfig.config)
  ) {
    const written = writeDevtoolsHostConfig(
      snapshot.hostConfig.config as unknown as Record<string, unknown>,
      hostConfigPath,
      { mtimeMs: incomingHostCfgTs },
    );
    if (written.ok) {
      store.recordHostConfigTimestamp(incomingHostCfgTs);
      DevtoolsFleetConfigCache.invalidateFleetConfigCache();
      appliedHostConfig = true;
    }
  }

  return {
    applied: {
      providers: appliedProviders,
      ...(hasIncomingProviderSettings ? { providerSettings: appliedProviderSettings } : {}),
      mcpServers: mcpResult.applied,
      agentConfig: agentResult.applied,
      plugins: appliedPlugins,
      hostConfig: appliedHostConfig,
    },
    skipped: {
      providers: skippedProviders,
      ...(hasIncomingProviderSettings ? { providerSettings: skippedProviderSettings } : {}),
      mcpServers: mcpResult.skipped,
      agentConfig: agentResult.skipped,
      plugins: skippedPlugins,
      hostConfig: !appliedHostConfig,
    },
    shouldReconcileCerno,
  };
});
