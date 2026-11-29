import type { PluginId, ServerSettingsPatch } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";

import { PLUGIN_REGISTRY, type PluginDefinition } from "../../plugins/pluginRegistry";
import { Badge } from "../ui/badge";
import { Switch } from "../ui/switch";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedPluginFieldMixed,
  useScopedSettings,
  useUpdateScopedSettings,
} from "./useScopedSettings";

function buildPluginEnabledPatch(id: PluginId, enabled: boolean): ServerSettingsPatch {
  switch (id) {
    case "cerno":
      return { plugins: { cerno: { enabled } } };
    case "playbook":
      return { plugins: { playbook: { enabled } } };
    case "shipQueue":
      return { plugins: { shipQueue: { enabled } } };
    case "hostGuards":
      // Host guards requires Ship Queue; re-enabling Host guards brings Ship Queue along.
      return enabled
        ? { plugins: { hostGuards: { enabled: true }, shipQueue: { enabled: true } } }
        : { plugins: { hostGuards: { enabled: false } } };
  }
}

function PluginCard({
  plugin,
  serverHasPlugins,
  hostGuardsEnabled,
}: {
  readonly plugin: PluginDefinition;
  readonly serverHasPlugins: boolean;
  readonly hostGuardsEnabled: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedPluginFieldMixed(plugin.id, "enabled");

  const enabled = settings.plugins[plugin.id].enabled;
  const Icon = plugin.icon;
  const blockedByGuards = plugin.id === "shipQueue" && enabled && hostGuardsEnabled;

  const badge = !serverHasPlugins
    ? { label: gt("Server has no plugins"), variant: "outline" as const }
    : mixed
      ? { label: gt("Mixed"), variant: "warning" as const }
      : enabled
        ? { label: gt("On"), variant: "success" as const }
        : { label: gt("Off"), variant: "secondary" as const };

  const searchMeta = searchableSetting(`plugin-${plugin.id}`);
  const SettingsComponent = plugin.Settings;

  return (
    <div
      id={searchMeta.id}
      data-settings-target={searchMeta.id}
      className="rounded-lg border border-border/70 bg-card/40 p-4"
    >
      <div className="flex items-start justify-between gap-4">
        <div className="flex min-w-0 items-start gap-3">
          <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-md border border-border/60 bg-muted/40">
            <Icon className="size-4 text-foreground" />
          </div>
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-medium text-foreground">{m(plugin.label)}</h3>
              <Badge size="sm" variant={badge.variant}>
                {badge.label}
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground">{m(plugin.description)}</p>
            {blockedByGuards ? (
              <p className="text-2xs text-warning">
                <T>
                  Host guards route merges through Ship Queue. Disable Host guards first before
                  turning off Ship Queue.
                </T>
              </p>
            ) : null}
          </div>
        </div>
        <Switch
          mixed={mixed}
          checked={mixed ? false : enabled}
          disabled={!serverHasPlugins || blockedByGuards}
          onCheckedChange={(checked) => {
            const nextEnabled = Boolean(checked);
            if (plugin.id === "shipQueue" && !nextEnabled && hostGuardsEnabled) return;
            updateSettings(buildPluginEnabledPatch(plugin.id, nextEnabled));
          }}
          aria-label={m(plugin.label)}
        />
      </div>

      {serverHasPlugins && (enabled || mixed) ? (
        <div className="mt-3 border-t border-border/60 pt-2">
          <SettingsComponent />
        </div>
      ) : null}
    </div>
  );
}

export function PluginsSettingsPanel() {
  const gt = useGT();
  const { connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const loadedConnected = connectedEnvironments.filter((env) => env.serverConfig !== null);
  const serverHasPlugins = loadedConnected.some(
    (env) => env.serverConfig?.environment.capabilities.devtools === true,
  );
  const hostGuardsEnabled =
    loadedConnected.length > 0
      ? loadedConnected.some(
          (env) => env.serverConfig?.settings.plugins.hostGuards.enabled === true,
        )
      : settings.plugins.hostGuards.enabled;

  return (
    <SettingsPageContainer>
      <SettingsSection id="plugins" title={gt("Plugins")}>
        <div className="space-y-3 p-3 sm:p-4">
          <p className="text-xs text-muted-foreground">
            {gt(
              "Enable, disable, and configure MarsCode features per environment. Disabling a plugin preserves its settings so re-enabling restores them.",
            )}
          </p>
          {PLUGIN_REGISTRY.map((plugin) => (
            <PluginCard
              key={plugin.id}
              plugin={plugin}
              serverHasPlugins={serverHasPlugins}
              hostGuardsEnabled={hostGuardsEnabled}
            />
          ))}
        </div>
      </SettingsSection>
    </SettingsPageContainer>
  );
}
