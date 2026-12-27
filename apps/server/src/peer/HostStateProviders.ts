import type { HostStateProviderEntry } from "@t3tools/contracts/hostState";
import {
  type ProviderDriverKind,
  type ProviderInstanceConfig,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import { resolveProviderInstanceEnabled, type ServerSettings } from "@t3tools/contracts/settings";

import { BUILT_IN_DRIVERS } from "../provider/builtInDrivers.ts";

export const MAX_SYNC_PROVIDERS = 64;
const DEV_REPLAY_INSTANCE_ID = ProviderInstanceId.make("devReplay");

const REGISTERED_DRIVERS: ReadonlySet<ProviderDriverKind> = new Set(
  BUILT_IN_DRIVERS.map((driver) => driver.driverKind),
);

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function trimOptionalString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= maxLength ? trimmed : undefined;
}

function sanitizePortableConfig(
  driver: ProviderDriverKind,
  rawConfig: unknown,
): Record<string, unknown> | null | undefined {
  if (driver === "acpRegistry") {
    const config = asRecord(rawConfig);
    if (config === null) return null;
    const source = config["source"];
    if (source !== undefined && source !== "registry") return null;
    const agentId = trimOptionalString(config["agentId"], 128);
    if (agentId === undefined) return null;
    const authMethodId = trimOptionalString(config["authMethodId"], 128);
    return {
      source: "registry",
      agentId,
      ...(authMethodId === undefined ? {} : { authMethodId }),
    };
  }
  return undefined;
}

export function collectSyncableProviders(
  settings: Pick<ServerSettings, "providerInstances">,
  allowedDrivers: ReadonlySet<ProviderDriverKind> = REGISTERED_DRIVERS,
): ReadonlyArray<HostStateProviderEntry> {
  const entries: Array<HostStateProviderEntry> = [];
  const sortedIds = Object.keys(settings.providerInstances).toSorted();
  for (const rawId of sortedIds) {
    if (entries.length >= MAX_SYNC_PROVIDERS) break;
    const instanceId = rawId as ProviderInstanceId;
    if (instanceId === DEV_REPLAY_INSTANCE_ID) continue;
    const instance = settings.providerInstances[instanceId];
    if (instance === undefined) continue;
    if (!allowedDrivers.has(instance.driver)) continue;
    if (!resolveProviderInstanceEnabled(instance)) continue;
    const config = sanitizePortableConfig(instance.driver, instance.config);
    if (config === null) continue;
    const displayName = trimOptionalString(instance.displayName, 160);
    const accentColor = trimOptionalString(instance.accentColor, 64);
    entries.push({
      instanceId,
      driver: instance.driver,
      ...(displayName === undefined ? {} : { displayName }),
      ...(accentColor === undefined ? {} : { accentColor }),
      ...(config === undefined ? {} : { config }),
    });
  }
  return entries;
}

export function sanitizeIncomingProviderEntry(
  entry: HostStateProviderEntry,
  allowedDrivers: ReadonlySet<ProviderDriverKind> = REGISTERED_DRIVERS,
): ProviderInstanceConfig | null {
  if (entry.instanceId === DEV_REPLAY_INSTANCE_ID) return null;
  if (!allowedDrivers.has(entry.driver)) return null;
  const config = sanitizePortableConfig(entry.driver, entry.config);
  if (config === null) return null;
  const displayName = trimOptionalString(entry.displayName, 160);
  const accentColor = trimOptionalString(entry.accentColor, 64);
  return {
    driver: entry.driver,
    enabled: true,
    ...(displayName === undefined ? {} : { displayName }),
    ...(accentColor === undefined ? {} : { accentColor }),
    ...(config === undefined ? {} : { config }),
  };
}

export function mergePortableProviderMetadata(
  existing: ProviderInstanceConfig,
  incoming: ProviderInstanceConfig,
): ProviderInstanceConfig | null {
  if (existing.driver !== incoming.driver) return null;
  const existingConfig = asRecord(existing.config);
  const incomingConfig = asRecord(incoming.config);
  const nextConfig =
    incomingConfig === null ? existing.config : { ...existingConfig, ...incomingConfig };
  const nextDisplayName = incoming.displayName ?? existing.displayName;
  const nextAccentColor = incoming.accentColor ?? existing.accentColor;
  const nextEnabled = incoming.enabled ?? existing.enabled;

  const changed =
    existing.displayName !== nextDisplayName ||
    existing.accentColor !== nextAccentColor ||
    resolveProviderInstanceEnabled(existing) !==
      resolveProviderInstanceEnabled({
        driver: existing.driver,
        ...(nextEnabled === undefined ? {} : { enabled: nextEnabled }),
      }) ||
    JSON.stringify(existing.config ?? null) !== JSON.stringify(nextConfig ?? null);
  if (!changed) return null;

  return {
    ...existing,
    ...(nextEnabled === undefined ? {} : { enabled: nextEnabled }),
    ...(nextDisplayName === undefined ? {} : { displayName: nextDisplayName }),
    ...(nextAccentColor === undefined ? {} : { accentColor: nextAccentColor }),
    ...(nextConfig === undefined ? {} : { config: nextConfig }),
  };
}
