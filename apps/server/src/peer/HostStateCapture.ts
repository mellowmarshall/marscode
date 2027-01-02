// oxlint-disable effecttsgo/node-builtin-import -- Captures one canonical HostStateSnapshot (bounded strictly below 1 MiB) and fast summaries without redundant disk rescans.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import type {
  HostStateBlocker,
  HostStateDevtoolsHostConfig,
  HostStateMcpEntry,
  HostStatePeerSummary,
  HostStatePortablePluginsSettings,
  HostStatePortableProviderSettings,
  HostStateProviderEntry,
  HostStateProviderSettingsTimestamps,
  HostStateSectionTimestamps,
  HostStateSnapshot,
} from "@t3tools/contracts/hostState";
import {
  DEFAULT_PLUGINS_SETTINGS,
  MRP_POLL_INTERVAL_MAX_MS,
  MRP_POLL_INTERVAL_MIN_MS,
} from "@t3tools/contracts/plugins";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

import { defaultHostConfigPath, readDevtoolsHostConfig } from "../devtools/DevtoolsConfig.ts";
import { inspectManagedPlugins } from "../plugins/PluginStatusInspect.ts";
import { collectSyncableAgentConfigFiles } from "./PeerAgentConfigSyncPortable.ts";
import { normalizeSyncMtimeMs } from "./PeerAgentConfigSyncRules.ts";
import { collectSyncableMcpServers } from "./PeerMcpSyncPortable.ts";
import { collectSyncableProviders } from "./HostStateProviders.ts";
import { digestSectionValue, type HostStateStore } from "./HostStateStore.ts";

// Strictly below ServerHttp API_MAX_BODY_BYTES (1 MiB = 1_048_576 bytes) with headroom for `{ snapshot }` envelope.
export const MAX_TOTAL_SNAPSHOT_WIRE_BYTES = 940 * 1024;
const SNAPSHOT_ENVELOPE_OVERHEAD_BYTES = 256;

export function extractPortablePluginsSettings(
  plugins: ServerSettings["plugins"],
): HostStatePortablePluginsSettings {
  return {
    cerno: {
      enabled: plugins.cerno.enabled,
      trackLiveWatchers: plugins.cerno.trackLiveWatchers,
      keepSessionsWhileWatching: plugins.cerno.keepSessionsWhileWatching,
    },
    playbook: {
      enabled: plugins.playbook.enabled,
    },
    shipQueue: {
      enabled: plugins.shipQueue.enabled,
    },
    hostGuards: {
      enabled: plugins.hostGuards.enabled,
    },
    mrp: {
      enabled: plugins.mrp.enabled,
      pollIntervalMs: Number.isFinite(plugins.mrp.pollIntervalMs)
        ? Math.min(
            MRP_POLL_INTERVAL_MAX_MS,
            Math.max(MRP_POLL_INTERVAL_MIN_MS, Math.round(plugins.mrp.pollIntervalMs)),
          )
        : 1000,
    },
  };
}

const DEFAULT_PORTABLE_PLUGINS_DIGEST = digestSectionValue(
  extractPortablePluginsSettings(DEFAULT_PLUGINS_SETTINGS),
);

export function extractPortableProviderSettings(
  settings: Pick<ServerSettings, "antigravityAccountPoolingEnabled" | "autoUpdateProviders">,
): HostStatePortableProviderSettings {
  return {
    antigravityAccountPoolingEnabled: settings.antigravityAccountPoolingEnabled,
    autoUpdateProviders: settings.autoUpdateProviders,
  };
}

const DEFAULT_PORTABLE_PROVIDER_SETTINGS = extractPortableProviderSettings(DEFAULT_SERVER_SETTINGS);

export function readLocalHostConfigSnapshot(
  hostConfigPath: string,
  nowMs: number,
): {
  readonly exists: boolean;
  readonly updatedAtMs: number;
  readonly config: HostStateDevtoolsHostConfig;
} {
  let exists = false;
  let updatedAtMs = 0;
  try {
    const stat = NodeFS.statSync(hostConfigPath);
    if (stat.isFile()) {
      exists = true;
      updatedAtMs = normalizeSyncMtimeMs(stat.mtimeMs, nowMs);
    }
  } catch {
    exists = false;
    updatedAtMs = 0;
  }
  const config = readDevtoolsHostConfig(hostConfigPath);
  return { exists, updatedAtMs, config };
}

function readSettingsSeedMtimeMs(stateDir: string | undefined, nowMs: number): number | undefined {
  if (!stateDir) return undefined;
  try {
    const stat = NodeFS.statSync(NodePath.join(stateDir, "settings.json"));
    if (stat.isFile()) {
      return normalizeSyncMtimeMs(stat.mtimeMs, nowMs);
    }
  } catch {
    // Missing settings.json falls back to nowMs for non-default sections.
  }
  return undefined;
}

/**
 * Observes local settings digests and updates per-section timestamps in memory/disk without
 * performing any filesystem skill/rule tree scan. Safe to run even when no peers are linked.
 */
export function observeLocalSettingsSections(input: {
  readonly settings: ServerSettings;
  readonly store: HostStateStore;
  readonly homeDir: string;
  readonly stateDir?: string | undefined;
  readonly nowMs: number;
}): {
  readonly providersEntries: ReadonlyArray<HostStateProviderEntry>;
  readonly portableProviderSettings: HostStatePortableProviderSettings;
  readonly providerSettingsTimestamps: HostStateProviderSettingsTimestamps;
  readonly mcpEntries: ReadonlyArray<HostStateMcpEntry>;
  readonly portablePlugins: HostStatePortablePluginsSettings;
  readonly timestamps: HostStateSectionTimestamps;
} {
  const providersEntries = collectSyncableProviders(input.settings);
  const portableProviderSettings = extractPortableProviderSettings(input.settings);
  const mcpEntries = collectSyncableMcpServers(input.settings, input.homeDir);
  const portablePlugins = extractPortablePluginsSettings(input.settings.plugins);
  const providersDigest = digestSectionValue(providersEntries);
  const mcpDigest = digestSectionValue(mcpEntries);
  const pluginsDigest = digestSectionValue(portablePlugins);
  const seedTimestampMs = readSettingsSeedMtimeMs(input.stateDir, input.nowMs);

  const timestamps = input.store.observeLocalSections({
    digests: {
      providers: providersDigest,
      mcpServers: mcpDigest,
      plugins: pluginsDigest,
    },
    nonDefault: {
      providers: providersEntries.length > 0,
      mcpServers: mcpEntries.length > 0,
      plugins: pluginsDigest !== DEFAULT_PORTABLE_PLUGINS_DIGEST,
    },
    providerSettings: {
      digests: {
        antigravityAccountPoolingEnabled: digestSectionValue(
          portableProviderSettings.antigravityAccountPoolingEnabled,
        ),
        autoUpdateProviders: digestSectionValue(portableProviderSettings.autoUpdateProviders),
      },
      nonDefault: {
        antigravityAccountPoolingEnabled:
          portableProviderSettings.antigravityAccountPoolingEnabled !==
          DEFAULT_PORTABLE_PROVIDER_SETTINGS.antigravityAccountPoolingEnabled,
        autoUpdateProviders:
          portableProviderSettings.autoUpdateProviders !==
          DEFAULT_PORTABLE_PROVIDER_SETTINGS.autoUpdateProviders,
      },
    },
    nowMs: input.nowMs,
    seedTimestampMs,
  });

  return {
    providersEntries,
    portableProviderSettings,
    providerSettingsTimestamps: input.store.getProviderSettingsTimestamps(),
    mcpEntries,
    portablePlugins,
    timestamps,
  };
}

function fitEntriesToBudget<T>(entries: ReadonlyArray<T>, budgetBytes: number): ReadonlyArray<T> {
  if (budgetBytes <= 2) return [];
  const kept: Array<T> = [];
  let used = 2;
  for (const entry of entries) {
    const size = Buffer.byteLength(JSON.stringify(entry), "utf8") + 1;
    if (used + size > budgetBytes) break;
    kept.push(entry);
    used += size;
  }
  return kept;
}

export interface CaptureHostStateInput {
  readonly descriptor: ExecutionEnvironmentDescriptor;
  readonly settings: ServerSettings;
  readonly store: HostStateStore;
  readonly homeDir: string;
  readonly platform: NodeJS.Platform;
  readonly arch?: string | undefined;
  readonly prefix?: string | undefined;
  readonly stateDir?: string | undefined;
  readonly hostConfigPath?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly nowMs?: number | undefined;
}

function computeSnapshotBudgets(input: {
  readonly staticBase: Omit<HostStateSnapshot, "providers" | "mcpServers" | "agentConfig">;
  readonly providersEntries: ReadonlyArray<HostStateSnapshot["providers"]["entries"][number]>;
  readonly providerSettings: HostStatePortableProviderSettings;
  readonly providerSettingsTimestamps: HostStateProviderSettingsTimestamps;
  readonly mcpEntries: ReadonlyArray<HostStateSnapshot["mcpServers"]["entries"][number]>;
}) {
  const providerSettingsWireOverheadBytes =
    Buffer.byteLength(
      JSON.stringify({
        settings: input.providerSettings,
        settingsTimestamps: input.providerSettingsTimestamps,
      }),
      "utf8",
    ) + 16;
  const staticWireBytes =
    Buffer.byteLength(JSON.stringify(input.staticBase), "utf8") +
    SNAPSHOT_ENVELOPE_OVERHEAD_BYTES +
    providerSettingsWireOverheadBytes;
  const providersMaxBytes = Math.max(
    0,
    Math.min(256 * 1024, MAX_TOTAL_SNAPSHOT_WIRE_BYTES - staticWireBytes),
  );
  const boundedProviders = fitEntriesToBudget(input.providersEntries, providersMaxBytes);
  const providersWireBytes = Buffer.byteLength(JSON.stringify(boundedProviders), "utf8") + 48;

  const mcpMaxBytes = Math.max(
    0,
    Math.min(256 * 1024, MAX_TOTAL_SNAPSHOT_WIRE_BYTES - staticWireBytes - providersWireBytes),
  );
  const boundedMcps = fitEntriesToBudget(input.mcpEntries, mcpMaxBytes);
  const mcpWireBytes = Buffer.byteLength(JSON.stringify(boundedMcps), "utf8") + 48;

  const remainingAgentWireBudget = Math.max(
    0,
    MAX_TOTAL_SNAPSHOT_WIRE_BYTES - staticWireBytes - providersWireBytes - mcpWireBytes,
  );
  return { boundedProviders, boundedMcps, remainingAgentWireBudget };
}

export const captureHostState = Effect.fn("HostStateCapture.captureHostState")(function* (
  input: CaptureHostStateInput,
): Effect.fn.Return<HostStateSnapshot, never, FileSystem.FileSystem | Path.Path> {
  const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
  const observed = observeLocalSettingsSections({
    settings: input.settings,
    store: input.store,
    homeDir: input.homeDir,
    stateDir: input.stateDir,
    nowMs,
  });

  const hostConfigPath = input.hostConfigPath ?? defaultHostConfigPath();
  const hostConfigState = readLocalHostConfigSnapshot(hostConfigPath, nowMs);
  input.store.recordHostConfigTimestamp(hostConfigState.updatedAtMs);

  const inspectedPlugins = inspectManagedPlugins({
    plugins: input.settings.plugins,
    platform: input.platform,
    arch: input.arch ?? input.descriptor.platform.arch,
    homeDir: input.homeDir,
    prefix: input.prefix,
    env: input.env,
  });

  const blockers: Array<HostStateBlocker> = [...inspectedPlugins.blockers].slice(0, 64);

  const staticBase: Omit<HostStateSnapshot, "providers" | "mcpServers" | "agentConfig"> = {
    schemaVersion: 1,
    capturedAtMs: nowMs,
    environmentId: input.descriptor.environmentId,
    label: input.descriptor.label,
    platform: input.descriptor.platform,
    serverVersion: input.descriptor.serverVersion,
    plugins: {
      updatedAtMs: observed.timestamps.plugins,
      settings: observed.portablePlugins,
      installed: [...inspectedPlugins.installed],
      sourcePlugins: [...inspectedPlugins.sourcePlugins],
    },
    hostConfig: {
      updatedAtMs: hostConfigState.updatedAtMs,
      config: hostConfigState.config,
    },
    blockers,
  };

  const { boundedProviders, boundedMcps, remainingAgentWireBudget } = computeSnapshotBudgets({
    staticBase,
    providersEntries: observed.providersEntries,
    providerSettings: observed.portableProviderSettings,
    providerSettingsTimestamps: observed.providerSettingsTimestamps,
    mcpEntries: observed.mcpEntries,
  });
  const agentFiles = yield* collectSyncableAgentConfigFiles(
    input.homeDir,
    input.platform,
    nowMs,
    remainingAgentWireBudget,
  );

  return {
    ...staticBase,
    providers: {
      updatedAtMs: observed.timestamps.providers,
      entries: [...boundedProviders],
      settings: observed.portableProviderSettings,
      settingsTimestamps: observed.providerSettingsTimestamps,
    },
    mcpServers: {
      updatedAtMs: observed.timestamps.mcpServers,
      entries: [...boundedMcps],
    },
    agentConfig: {
      files: [...agentFiles],
    },
  };
});

/**
 * Builds a lightweight `HostStatePeerSummary` without walking the agent-config directory tree,
 * keeping `POST /api/peer-link/host-state-sync` responses fast under load.
 */
export function captureHostStateSummary(
  input: CaptureHostStateInput & { readonly agentConfigFileCount: number },
): HostStatePeerSummary {
  const nowMs = input.nowMs ?? 0;
  const observed = observeLocalSettingsSections({
    settings: input.settings,
    store: input.store,
    homeDir: input.homeDir,
    stateDir: input.stateDir,
    nowMs,
  });
  const hostConfigPath = input.hostConfigPath ?? defaultHostConfigPath();
  const hostConfigState = readLocalHostConfigSnapshot(hostConfigPath, nowMs);
  input.store.recordHostConfigTimestamp(hostConfigState.updatedAtMs);

  const inspectedPlugins = inspectManagedPlugins({
    plugins: input.settings.plugins,
    platform: input.platform,
    arch: input.arch ?? input.descriptor.platform.arch,
    homeDir: input.homeDir,
    prefix: input.prefix,
    env: input.env,
  });

  return {
    schemaVersion: 1,
    capturedAtMs: nowMs,
    environmentId: input.descriptor.environmentId,
    label: input.descriptor.label,
    platform: input.descriptor.platform,
    serverVersion: input.descriptor.serverVersion,
    sectionTimestamps: {
      providers: observed.timestamps.providers,
      ...(observed.timestamps.providerSettings !== undefined
        ? { providerSettings: observed.timestamps.providerSettings }
        : {}),
      mcpServers: observed.timestamps.mcpServers,
      plugins: observed.timestamps.plugins,
      hostConfig: hostConfigState.updatedAtMs,
    },
    providerCount: observed.providersEntries.length,
    mcpServerCount: observed.mcpEntries.length,
    agentConfigFileCount: Math.max(0, Math.floor(input.agentConfigFileCount)),
    plugins: [...inspectedPlugins.installed],
    blockers: [...inspectedPlugins.blockers].slice(0, 64),
  };
}
