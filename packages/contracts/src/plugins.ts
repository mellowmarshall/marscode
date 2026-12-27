import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { EnvironmentId } from "./baseSchemas.ts";

const PLUGIN_IDS = ["cerno", "playbook", "shipQueue", "hostGuards", "mrp"] as const;
export const PluginId = Schema.Literals(PLUGIN_IDS);
export type PluginId = typeof PluginId.Type;

export const MANAGED_CLI_PLUGIN_IDS = ["shipQueue", "playbook", "hostGuards"] as const;
export type ManagedCliPluginId = (typeof MANAGED_CLI_PLUGIN_IDS)[number];

const SOURCE_MANAGED_PLUGIN_IDS = ["cerno"] as const;
export const SourceManagedPluginId = Schema.Literals(SOURCE_MANAGED_PLUGIN_IDS);
export type SourceManagedPluginId = typeof SourceManagedPluginId.Type;

export interface PluginCliManifest {
  readonly schema: 1;
  readonly plugins: Readonly<Record<ManagedCliPluginId, { readonly digest: string }>>;
}

export const CernoPluginSettings = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  trackLiveWatchers: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  keepSessionsWhileWatching: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
});
export type CernoPluginSettings = typeof CernoPluginSettings.Type;
const DEFAULT_CERNO_PLUGIN_SETTINGS: CernoPluginSettings = Schema.decodeSync(CernoPluginSettings)(
  {},
);

export const PlaybookPluginSettings = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
});
export type PlaybookPluginSettings = typeof PlaybookPluginSettings.Type;
const DEFAULT_PLAYBOOK_PLUGIN_SETTINGS: PlaybookPluginSettings = Schema.decodeSync(
  PlaybookPluginSettings,
)({});

export const ShipQueuePluginSettings = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  controllerPeerId: Schema.optionalKey(Schema.NullOr(EnvironmentId)),
});
export type ShipQueuePluginSettings = typeof ShipQueuePluginSettings.Type;
const DEFAULT_SHIP_QUEUE_PLUGIN_SETTINGS: ShipQueuePluginSettings = Schema.decodeSync(
  ShipQueuePluginSettings,
)({});

export const HostGuardsPluginSettings = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
});
export type HostGuardsPluginSettings = typeof HostGuardsPluginSettings.Type;
const DEFAULT_HOST_GUARDS_PLUGIN_SETTINGS: HostGuardsPluginSettings = Schema.decodeSync(
  HostGuardsPluginSettings,
)({});

export const MRP_POLL_INTERVAL_MIN_MS = 250;
export const MRP_POLL_INTERVAL_MAX_MS = 30_000;

export const MrpPluginSettings = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  runRoots: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  pollIntervalMs: Schema.Number.pipe(Schema.withDecodingDefault(Effect.succeed(1000))),
});
export type MrpPluginSettings = typeof MrpPluginSettings.Type;
const DEFAULT_MRP_PLUGIN_SETTINGS: MrpPluginSettings = Schema.decodeSync(MrpPluginSettings)({});

export const PluginsSettings = Schema.Struct({
  cerno: CernoPluginSettings.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_CERNO_PLUGIN_SETTINGS)),
  ),
  playbook: PlaybookPluginSettings.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PLAYBOOK_PLUGIN_SETTINGS)),
  ),
  shipQueue: ShipQueuePluginSettings.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SHIP_QUEUE_PLUGIN_SETTINGS)),
  ),
  hostGuards: HostGuardsPluginSettings.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_HOST_GUARDS_PLUGIN_SETTINGS)),
  ),
  mrp: MrpPluginSettings.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_MRP_PLUGIN_SETTINGS)),
  ),
});
export type PluginsSettings = typeof PluginsSettings.Type;
export const DEFAULT_PLUGINS_SETTINGS: PluginsSettings = Schema.decodeSync(PluginsSettings)({});

export const PluginsSettingsPatch = Schema.Struct({
  cerno: Schema.optionalKey(
    Schema.Struct({
      enabled: Schema.optionalKey(Schema.Boolean),
      trackLiveWatchers: Schema.optionalKey(Schema.Boolean),
      keepSessionsWhileWatching: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  playbook: Schema.optionalKey(
    Schema.Struct({
      enabled: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  shipQueue: Schema.optionalKey(
    Schema.Struct({
      enabled: Schema.optionalKey(Schema.Boolean),
      controllerPeerId: Schema.optionalKey(Schema.NullOr(EnvironmentId)),
    }),
  ),
  hostGuards: Schema.optionalKey(
    Schema.Struct({
      enabled: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  mrp: Schema.optionalKey(
    Schema.Struct({
      enabled: Schema.optionalKey(Schema.Boolean),
      runRoots: Schema.optionalKey(Schema.Array(Schema.String)),
      pollIntervalMs: Schema.optionalKey(Schema.Number),
    }),
  ),
});
export type PluginsSettingsPatch = typeof PluginsSettingsPatch.Type;
