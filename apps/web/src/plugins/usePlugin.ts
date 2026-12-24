import {
  isAnyPluginEnabled,
  isPluginEnabled,
  pluginEnabledEnvironmentIds,
} from "@t3tools/client-runtime/state/plugins";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PluginId } from "@t3tools/contracts/plugins";

import { useEnvironments } from "../state/environments";

/**
 * Returns whether `plugin` is enabled for `environmentId` (or any connected
 * environment when `environmentId` is omitted).
 */
export function useIsPluginEnabled(
  plugin: PluginId,
  environmentId?: EnvironmentId | null,
): boolean {
  const { environments } = useEnvironments();
  if (environmentId === undefined) {
    return isAnyPluginEnabled(environments, plugin);
  }
  if (environmentId === null) return false;
  const env = environments.find((candidate) => candidate.environmentId === environmentId);
  return isPluginEnabled(env?.serverConfig, plugin);
}

/**
 * Returns true only when `environmentId` has loaded serverConfig and explicitly disables `plugin`
 * (or lacks devtools support). Leaves store-backed badges/panels intact before config loads.
 */
export function useIsPluginDisabled(
  plugin: PluginId,
  environmentId: EnvironmentId | null | undefined,
): boolean {
  const { environments } = useEnvironments();
  if (!environmentId) return false;
  const env = environments.find((candidate) => candidate.environmentId === environmentId);
  if (!env?.serverConfig) return false;
  return !isPluginEnabled(env.serverConfig, plugin);
}

export function useAnyPluginEnabled(plugin: PluginId): boolean {
  const { environments } = useEnvironments();
  return isAnyPluginEnabled(environments, plugin);
}

export function usePluginEnabledEnvironmentIds(plugin: PluginId): ReadonlyArray<EnvironmentId> {
  const { environments } = useEnvironments();
  return pluginEnabledEnvironmentIds(environments, plugin);
}
