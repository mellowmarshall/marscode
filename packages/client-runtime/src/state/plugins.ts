import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PluginId } from "@t3tools/contracts/plugins";
import type { ServerConfig } from "@t3tools/contracts/server";

type PluginCapableServerConfig = Pick<ServerConfig, "environment" | "settings">;

export interface PluginCheckEnvironment {
  readonly environmentId: EnvironmentId;
  readonly serverConfig: PluginCapableServerConfig | null;
}

/**
 * Returns true when the environment advertises devtools support and the named
 * plugin is enabled in its server settings. Older servers without `plugins`
 * default to enabled via schema decoding.
 */
export function isPluginEnabled(
  serverConfig: PluginCapableServerConfig | null | undefined,
  id: PluginId,
): boolean {
  if (!serverConfig) return false;
  if (serverConfig.environment.capabilities.devtools !== true) return false;
  return serverConfig.settings.plugins?.[id]?.enabled !== false;
}

export function isAnyPluginEnabled(
  environments: ReadonlyArray<Pick<PluginCheckEnvironment, "serverConfig">>,
  id: PluginId,
): boolean {
  return environments.some((env) => isPluginEnabled(env.serverConfig, id));
}

export function pluginEnabledEnvironmentIds(
  environments: ReadonlyArray<PluginCheckEnvironment>,
  id: PluginId,
): ReadonlyArray<EnvironmentId> {
  return environments
    .filter((env) => isPluginEnabled(env.serverConfig, id))
    .map((env) => env.environmentId);
}
