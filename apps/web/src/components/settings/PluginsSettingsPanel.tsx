import type { PluginId } from "@t3tools/contracts/plugins";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import { T, useGT, useMessages } from "gt-react";

import "../../devtools/devtoolsSurface.css";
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
    case "mrp":
      return { plugins: { mrp: { enabled } } };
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
    ? { label: gt`Server has no plugins`, variant: "outline" as const }
    : mixed
      ? { label: gt`Mixed`, variant: "warning" as const }
      : enabled
        ? { label: gt`On`, variant: "success" as const }
        : { label: gt`Off`, variant: "secondary" as const };

  const searchMeta = searchableSetting(`plugin-${plugin.id}`);
  const SettingsComponent = plugin.Settings;

  const active = serverHasPlugins && (enabled || mixed);

  return (
    <div
      id={searchMeta.id}
      data-settings-target={searchMeta.id}
      data-active={active}
      className={`overflow-hidden rounded-xl border shadow-xs inset-shadow-2xs inset-shadow-foreground/8 transition-colors duration-200 ${
        active
          ? mixed
            ? "border-warning/40 bg-linear-to-b from-warning/10 to-card"
            : "border-success/35 bg-linear-to-b from-success/10 to-card"
          : "border-border bg-card/75"
      }`}
    >
      <div className="flex items-start justify-between gap-4 p-4">
        <div className="flex min-w-0 items-start gap-3">
          <div
            className={`mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-lg border shadow-xs inset-shadow-2xs inset-shadow-foreground/8 transition-colors duration-200 ${
              active
                ? mixed
                  ? "border-warning/40 bg-warning/16 text-warning-foreground dark:bg-warning/20"
                  : "border-success/40 bg-success/16 text-success-foreground dark:bg-success/20"
                : "border-border bg-muted/60 text-muted-foreground dark:bg-code"
            }`}
          >
            <Icon className="size-4" />
          </div>
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-medium text-foreground">{m(plugin.label)}</h3>
              <Badge size="sm" variant={badge.variant}>
                {badge.label}
              </Badge>
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">{m(plugin.description)}</p>
            {blockedByGuards ? (
              <p className="rounded-md border border-warning/25 bg-warning-surface px-2 py-1 text-2xs text-warning-foreground">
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

      {active ? (
        <div className="border-t border-border/75 bg-muted/40 px-4 pt-2 pb-3 dark:bg-code/75">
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
    <div data-devtools-surface="" className="contents">
      <SettingsPageContainer>
        <SettingsSection id="plugins" title={gt`Plugins`}>
          <div className="space-y-3 p-3 sm:p-4">
            <p className="text-xs text-muted-foreground">
              {gt`Enable, disable, and configure MarsCode features per environment. Disabling a plugin preserves its settings so re-enabling restores them.`}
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
    </div>
  );
}
