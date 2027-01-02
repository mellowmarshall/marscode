import * as Schema from "effect/Schema";

import { McpServerName, McpServerTransport } from "./agentTools.ts";
import { EnvironmentId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ExecutionEnvironmentPlatform } from "./environment.ts";
import {
  MRP_POLL_INTERVAL_MAX_MS,
  MRP_POLL_INTERVAL_MIN_MS,
  PluginId,
  SourceManagedPluginId,
} from "./plugins.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

const NonNegativeFiniteNumber = Schema.Number.check(
  Schema.isFinite(),
  Schema.isGreaterThanOrEqualTo(0),
);

export const HostStateProviderEntry = Schema.Struct({
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  displayName: Schema.optionalKey(TrimmedNonEmptyString),
  accentColor: Schema.optionalKey(TrimmedNonEmptyString),
  config: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
export type HostStateProviderEntry = typeof HostStateProviderEntry.Type;

export const HostStateMcpEntry = Schema.Struct({
  name: McpServerName,
  transport: McpServerTransport,
  eager: Schema.optionalKey(Schema.Boolean),
});
export type HostStateMcpEntry = typeof HostStateMcpEntry.Type;

export const HostStateAgentConfigFile = Schema.Struct({
  path: TrimmedNonEmptyString,
  content: Schema.String,
  mtimeMs: NonNegativeFiniteNumber,
  linkTarget: Schema.optionalKey(TrimmedNonEmptyString),
});
export type HostStateAgentConfigFile = typeof HostStateAgentConfigFile.Type;

export const HostStatePortablePluginsSettings = Schema.Struct({
  cerno: Schema.Struct({
    enabled: Schema.Boolean,
    trackLiveWatchers: Schema.Boolean,
    keepSessionsWhileWatching: Schema.Boolean,
  }),
  playbook: Schema.Struct({
    enabled: Schema.Boolean,
  }),
  shipQueue: Schema.Struct({
    enabled: Schema.Boolean,
  }),
  hostGuards: Schema.Struct({
    enabled: Schema.Boolean,
  }),
  mrp: Schema.Struct({
    enabled: Schema.Boolean,
    pollIntervalMs: Schema.Number.check(
      Schema.isFinite(),
      Schema.isBetween({ minimum: MRP_POLL_INTERVAL_MIN_MS, maximum: MRP_POLL_INTERVAL_MAX_MS }),
    ),
  }),
});
export type HostStatePortablePluginsSettings = typeof HostStatePortablePluginsSettings.Type;

export const HostStatePluginInstallStatus = Schema.Literals([
  "installed",
  "missing",
  "stale",
  "unsupported",
  "error",
]);
export type HostStatePluginInstallStatus = typeof HostStatePluginInstallStatus.Type;

export const HostStateInstalledPlugin = Schema.Struct({
  id: PluginId,
  enabled: Schema.Boolean,
  status: HostStatePluginInstallStatus,
  version: Schema.optionalKey(TrimmedNonEmptyString),
  detail: Schema.optionalKey(Schema.String),
});
export type HostStateInstalledPlugin = typeof HostStateInstalledPlugin.Type;

export const HostStateSourcePlugin = Schema.Struct({
  pluginId: SourceManagedPluginId,
  repoUrl: TrimmedNonEmptyString,
  branch: TrimmedNonEmptyString,
  commitSha: Schema.optionalKey(TrimmedNonEmptyString),
  commitTimestampMs: Schema.optionalKey(NonNegativeFiniteNumber),
});
export type HostStateSourcePlugin = typeof HostStateSourcePlugin.Type;

export const HostStateReviewEffort = Schema.Literals([
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultrathink",
]);
export type HostStateReviewEffort = typeof HostStateReviewEffort.Type;

export const HostStateReviewModelSpec = Schema.Struct({
  provider: TrimmedNonEmptyString,
  model: TrimmedNonEmptyString,
  effort: HostStateReviewEffort,
});
export type HostStateReviewModelSpec = typeof HostStateReviewModelSpec.Type;

export const HostStateReviewRoleConfig = Schema.Struct({
  default: HostStateReviewModelSpec,
  fallbacks: Schema.Array(HostStateReviewModelSpec).check(Schema.isMaxLength(12)),
  min_remaining_pct: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
});
export type HostStateReviewRoleConfig = typeof HostStateReviewRoleConfig.Type;

export const HostStateDevtoolsHostConfig = Schema.Struct({
  challenge_timeout_s: Schema.Int.check(Schema.isBetween({ minimum: 30, maximum: 900 })),
  playbook_challenge: HostStateReviewRoleConfig,
  ship_queue_review: HostStateReviewRoleConfig,
  guards: Schema.Struct({
    request_timeout_s: Schema.Int.check(Schema.isBetween({ minimum: 30, maximum: 600 })),
    grant_ttl_s: Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 600 })),
  }),
  jobs: Schema.Struct({
    default_stall_minutes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 240 })),
  }),
});
export type HostStateDevtoolsHostConfig = typeof HostStateDevtoolsHostConfig.Type;

export const HostStateDomain = Schema.Literals([
  "providers",
  "mcp",
  "agentConfig",
  "plugins",
  "hostConfig",
]);
export type HostStateDomain = typeof HostStateDomain.Type;

export const HostStateBlocker = Schema.Struct({
  domain: HostStateDomain,
  item: TrimmedNonEmptyString,
  reason: Schema.String,
});
export type HostStateBlocker = typeof HostStateBlocker.Type;

export const HostStateProviderSettingKey = Schema.Literals([
  "antigravityAccountPoolingEnabled",
  "autoUpdateProviders",
]);
export type HostStateProviderSettingKey = typeof HostStateProviderSettingKey.Type;

export const HostStatePortableProviderSettings = Schema.Struct({
  antigravityAccountPoolingEnabled: Schema.Boolean,
  autoUpdateProviders: Schema.Boolean,
});
export type HostStatePortableProviderSettings = typeof HostStatePortableProviderSettings.Type;

export const HostStateProviderSettingsTimestamps = Schema.Struct({
  antigravityAccountPoolingEnabled: NonNegativeFiniteNumber,
  autoUpdateProviders: NonNegativeFiniteNumber,
});
export type HostStateProviderSettingsTimestamps = typeof HostStateProviderSettingsTimestamps.Type;

export const HostStateSectionTimestamps = Schema.Struct({
  providers: NonNegativeFiniteNumber,
  providerSettings: Schema.optionalKey(NonNegativeFiniteNumber),
  mcpServers: NonNegativeFiniteNumber,
  plugins: NonNegativeFiniteNumber,
  hostConfig: NonNegativeFiniteNumber,
});
export type HostStateSectionTimestamps = typeof HostStateSectionTimestamps.Type;

export const HostStateSnapshot = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  capturedAtMs: NonNegativeFiniteNumber,
  environmentId: EnvironmentId,
  label: Schema.String,
  platform: ExecutionEnvironmentPlatform,
  serverVersion: TrimmedNonEmptyString,
  providers: Schema.Struct({
    updatedAtMs: NonNegativeFiniteNumber,
    entries: Schema.Array(HostStateProviderEntry).check(Schema.isMaxLength(64)),
    settings: Schema.optionalKey(HostStatePortableProviderSettings),
    settingsTimestamps: Schema.optionalKey(HostStateProviderSettingsTimestamps),
  }),
  mcpServers: Schema.Struct({
    updatedAtMs: NonNegativeFiniteNumber,
    entries: Schema.Array(HostStateMcpEntry).check(Schema.isMaxLength(64)),
  }),
  agentConfig: Schema.Struct({
    files: Schema.Array(HostStateAgentConfigFile).check(Schema.isMaxLength(256)),
  }),
  plugins: Schema.Struct({
    updatedAtMs: NonNegativeFiniteNumber,
    settings: HostStatePortablePluginsSettings,
    installed: Schema.Array(HostStateInstalledPlugin).check(Schema.isMaxLength(16)),
    sourcePlugins: Schema.Array(HostStateSourcePlugin).check(Schema.isMaxLength(8)),
  }),
  hostConfig: Schema.Struct({
    updatedAtMs: NonNegativeFiniteNumber,
    config: HostStateDevtoolsHostConfig,
  }),
  blockers: Schema.Array(HostStateBlocker).check(Schema.isMaxLength(64)),
});
export type HostStateSnapshot = typeof HostStateSnapshot.Type;

export const HostStatePeerSummary = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  capturedAtMs: NonNegativeFiniteNumber,
  environmentId: EnvironmentId,
  label: Schema.String,
  platform: ExecutionEnvironmentPlatform,
  serverVersion: TrimmedNonEmptyString,
  sectionTimestamps: HostStateSectionTimestamps,
  providerCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  mcpServerCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  agentConfigFileCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  plugins: Schema.Array(HostStateInstalledPlugin).check(Schema.isMaxLength(16)),
  blockers: Schema.Array(HostStateBlocker).check(Schema.isMaxLength(64)),
});
export type HostStatePeerSummary = typeof HostStatePeerSummary.Type;

export const HostStateDomainOutcome = Schema.Struct({
  providers: Schema.Array(ProviderInstanceId),
  providerSettings: Schema.optionalKey(Schema.Array(HostStateProviderSettingKey)),
  mcpServers: Schema.Array(McpServerName),
  agentConfig: Schema.Array(TrimmedNonEmptyString),
  plugins: Schema.Array(PluginId),
  hostConfig: Schema.Boolean,
});
export type HostStateDomainOutcome = typeof HostStateDomainOutcome.Type;

export const PeerLinkHostStateSyncRequest = Schema.Struct({
  snapshot: HostStateSnapshot,
});
export type PeerLinkHostStateSyncRequest = typeof PeerLinkHostStateSyncRequest.Type;

export const PeerLinkHostStateSyncResponse = Schema.Struct({
  applied: HostStateDomainOutcome,
  skipped: HostStateDomainOutcome,
  summary: HostStatePeerSummary,
});
export type PeerLinkHostStateSyncResponse = typeof PeerLinkHostStateSyncResponse.Type;
