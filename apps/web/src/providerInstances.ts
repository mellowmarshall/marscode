import * as Function from "effect/Function";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_MODEL_BY_PROVIDER } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  defaultInstanceIdForDriver,
  ProviderInstanceId,
  type ProviderDriverKind,
} from "@t3tools/contracts/providerInstance";
import type {
  ServerProvider,
  ServerProviderModel,
  ServerProviderState,
} from "@t3tools/contracts/server";
import { resolveReportedProviderEnabled, type ServerSettings } from "@t3tools/contracts/settings";
import { isAntigravityInstanceId } from "@t3tools/shared/antigravityPool";
import {
  isProviderSnapshotHealthy,
  isProviderSnapshotPickerReady,
  normalizeProviderAccentColor,
  resolveProviderInstanceDisplayName,
  resolveProviderInstanceInitials,
  shouldShowInstanceBadge,
} from "@t3tools/client-runtime/state/provider-instance-display";

export { normalizeProviderAccentColor, resolveProviderInstanceInitials, shouldShowInstanceBadge };

/** Placeholder for untargetable drafts. Never persist or dispatch it; disable send until replaced. */
export const NO_PROVIDER_MODEL_SELECTION: ModelSelection = {
  instanceId: ProviderInstanceId.make("t3code_no_provider"),
  model: "",
};

export interface ProviderInstanceEntry {
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly displayName: string;
  /** Badge letters, set where settings are applied and only for an entry that shows a badge. */
  readonly initials?: string | undefined;
  readonly accentColor?: string | undefined;
  readonly isPooledAntigravity?: boolean | undefined;
  readonly acpRegistryAgentId?: string | undefined;
  readonly acpRegistryIconUrl?: string | undefined;
  readonly continuationGroupKey?: string | undefined;
  readonly enabled: boolean;
  readonly installed: boolean;
  readonly status: ServerProviderState;
  readonly isDefault: boolean;
  readonly isAvailable: boolean;
  readonly snapshot: ServerProvider;
  readonly models: ReadonlyArray<ServerProviderModel>;
}

/** Status dots share one corner per user, so a badge on one row can't move only that row's dot. */
export function hasInstanceBadge(entries: ReadonlyArray<ProviderInstanceEntry>): boolean {
  return entries.some((entry) => shouldShowInstanceBadge(entry, entries));
}

const readinessSnapshot = ({ installed, models, snapshot, status }: ProviderInstanceEntry) => ({
  ...snapshot,
  installed,
  models,
  status,
});

/** Disabled instances may retain ready status until reconciliation. */
function isProviderInstanceHealthy(entry: ProviderInstanceEntry): boolean {
  return entry.enabled && entry.isAvailable && isProviderSnapshotHealthy(readinessSnapshot(entry));
}

export function isProviderInstancePickerReady(entry: ProviderInstanceEntry): boolean {
  return (
    entry.enabled && entry.isAvailable && isProviderSnapshotPickerReady(readinessSnapshot(entry))
  );
}

export function isProviderInstancePickerVisible(entry: ProviderInstanceEntry): boolean {
  return entry.enabled;
}

export function deriveProviderInstanceEntries(
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyArray<ProviderInstanceEntry> {
  return providers.map((snapshot) => {
    const instanceId = snapshot.instanceId;
    const driverKind = snapshot.driver;
    const defaultId = defaultInstanceIdForDriver(driverKind);
    const isDefault = instanceId === defaultId;
    return {
      instanceId,
      driverKind,
      displayName: resolveProviderInstanceDisplayName(snapshot),
      accentColor: normalizeProviderAccentColor(snapshot.accentColor),
      ...(driverKind === "acpRegistry" && snapshot.iconUrl
        ? { acpRegistryIconUrl: snapshot.iconUrl }
        : {}),
      continuationGroupKey: snapshot.continuation?.groupKey,
      enabled: snapshot.enabled,
      installed: snapshot.installed,
      status: snapshot.status,
      isDefault,
      isAvailable: snapshot.availability !== "unavailable",
      snapshot,
      models: snapshot.models,
    } satisfies ProviderInstanceEntry;
  });
}

/** Instance ids repeat across environments; lookups must stay scoped. */
export function deriveProviderEntriesByEnvironment(
  providersByEnvironment: Iterable<
    readonly [
      string,
      ReadonlyArray<ServerProvider>,
      (Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides"> &
        Partial<Pick<ServerSettings, "antigravityAccountPoolingEnabled">>)?,
    ]
  >,
): ReadonlyMap<string, ReadonlyMap<string, ProviderInstanceEntry>> {
  const byEnvironment = new Map<string, ReadonlyMap<string, ProviderInstanceEntry>>();
  for (const [environmentId, providers, settings] of providersByEnvironment) {
    const derived = deriveProviderInstanceEntries(providers);
    const branded = settings ? brandProviderInstanceEntries(derived, settings) : derived;
    const poolSidebarAntigravity =
      settings?.antigravityAccountPoolingEnabled === true &&
      branded.filter((entry) => entry.driverKind === "antigravity").length > 1;
    const entries = withInitials(
      poolSidebarAntigravity
        ? branded.map((entry) =>
            entry.driverKind === "antigravity"
              ? {
                  ...entry,
                  displayName: "Antigravity",
                  accentColor: undefined,
                  isPooledAntigravity: true,
                }
              : entry,
          )
        : branded,
    );
    byEnvironment.set(
      environmentId,
      new Map(entries.map((entry) => [entry.instanceId as string, entry] as const)),
    );
  }
  return byEnvironment;
}

function withInitials(
  entries: ReadonlyArray<ProviderInstanceEntry>,
): ReadonlyArray<ProviderInstanceEntry> {
  return entries.map((entry) =>
    !entry.isPooledAntigravity && shouldShowInstanceBadge(entry, entries)
      ? { ...entry, initials: resolveProviderInstanceInitials(entry, entries) }
      : entry.initials === undefined
        ? entry
        : { ...entry, initials: undefined },
  );
}

// The snapshot includes instances enabled by any project; machine settings alone do not.
export function brandProviderInstanceEntries(
  entries: ReadonlyArray<ProviderInstanceEntry>,
  settings: Pick<ServerSettings, "providerInstances">,
): ReadonlyArray<ProviderInstanceEntry> {
  return entries.map((entry) => applyProviderInstanceBranding(entry, settings));
}

/** projectId applies project overrides; explicit null uses machine settings. */
export function applyProviderInstanceSettings(
  entries: ReadonlyArray<ProviderInstanceEntry>,
  settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">,
  projectId: ProjectId | null,
): ReadonlyArray<ProviderInstanceEntry> {
  return withInitials(
    entries.map((entry) => {
      const enabled = resolveReportedProviderEnabled(settings, projectId, entry.snapshot);
      return applyProviderInstanceBranding(
        enabled === entry.enabled ? entry : { ...entry, enabled },
        settings,
      );
    }),
  );
}

function applyProviderInstanceBranding(
  entry: ProviderInstanceEntry,
  settings: Pick<ServerSettings, "providerInstances">,
): ProviderInstanceEntry {
  const explicitInstance = Object.hasOwn(settings.providerInstances, entry.instanceId)
    ? settings.providerInstances[entry.instanceId]
    : undefined;
  if (entry.driverKind !== "acpRegistry" || explicitInstance === undefined) return entry;
  const config =
    explicitInstance.config !== null && typeof explicitInstance.config === "object"
      ? (explicitInstance.config as Readonly<Record<string, unknown>>)
      : null;
  if (config?.source === "local") {
    return { ...entry, acpRegistryAgentId: undefined, acpRegistryIconUrl: undefined };
  }
  const agentId = config?.agentId;
  const iconUrl = config?.registryIconUrl;
  return {
    ...entry,
    ...(typeof agentId === "string" && agentId.trim()
      ? { acpRegistryAgentId: agentId.trim() }
      : {}),
    ...(typeof iconUrl === "string" && iconUrl.trim()
      ? { acpRegistryIconUrl: iconUrl.trim() }
      : {}),
  };
}

export function providerInstanceEntriesFor(
  providers: ReadonlyArray<ServerProvider>,
  settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides"> &
    Partial<Pick<ServerSettings, "antigravityAccountPoolingEnabled">>,
  projectId: ProjectId | null,
  options?: {
    readonly pinnedInstanceId?: ProviderInstanceId | null | undefined;
  },
): ReadonlyArray<ProviderInstanceEntry> {
  return Function.pipe(
    deriveProviderInstanceEntries(providers),
    (entries) => applyProviderInstanceSettings(entries, settings, projectId),
    (entries) => collapseAntigravityPoolEntries(entries, settings, options?.pinnedInstanceId),
    sortProviderInstanceEntries,
  );
}

function collapseAntigravityPoolEntries(
  entries: ReadonlyArray<ProviderInstanceEntry>,
  settings: Partial<Pick<ServerSettings, "antigravityAccountPoolingEnabled">>,
  pinnedInstanceId: ProviderInstanceId | null | undefined,
): ReadonlyArray<ProviderInstanceEntry> {
  if (settings.antigravityAccountPoolingEnabled !== true) return entries;
  const agyEntries = entries.filter((entry) => entry.driverKind === "antigravity");
  if (agyEntries.length <= 1) return entries;

  const enabledMembers = agyEntries.filter((entry) => entry.enabled);
  const poolMembers = enabledMembers.length > 0 ? enabledMembers : agyEntries;
  const pinnedMember =
    pinnedInstanceId != null
      ? poolMembers.find((entry) => entry.instanceId === pinnedInstanceId)
      : undefined;
  const canonicalMember =
    pinnedMember ?? poolMembers.find((entry) => entry.isDefault) ?? poolMembers[0]!;
  const healthyMember =
    poolMembers.find(isProviderInstanceHealthy) ??
    poolMembers.find(isProviderInstancePickerReady) ??
    poolMembers.find((entry) => entry.enabled && entry.isAvailable && entry.status !== "error") ??
    canonicalMember;

  const mergedModels: ServerProviderModel[] = [];
  const seenSlugs = new Set<string>();
  const modelOrder = [healthyMember, ...poolMembers.filter((entry) => entry !== healthyMember)];
  for (const member of modelOrder) {
    for (const model of member.models) {
      if (seenSlugs.has(model.slug)) continue;
      seenSlugs.add(model.slug);
      mergedModels.push(model);
    }
  }

  const pooledEntry: ProviderInstanceEntry = {
    ...canonicalMember,
    displayName: "Antigravity",
    initials: undefined,
    accentColor: undefined,
    isDefault: true,
    enabled: poolMembers.some((entry) => entry.enabled),
    installed: healthyMember.installed,
    status: healthyMember.status,
    isAvailable: healthyMember.isAvailable,
    models: mergedModels,
    snapshot: {
      ...healthyMember.snapshot,
      instanceId: canonicalMember.instanceId,
      displayName: "Antigravity",
      models: mergedModels,
      enabled: poolMembers.some((entry) => entry.enabled),
    },
  };

  const out: ProviderInstanceEntry[] = [];
  let inserted = false;
  for (const entry of entries) {
    if (entry.driverKind === "antigravity") {
      if (!inserted) {
        out.push(pooledEntry);
        inserted = true;
      }
      continue;
    }
    out.push(entry);
  }
  return out;
}

export function pooledAntigravityModelsFor(
  entries: ReadonlyArray<ProviderInstanceEntry>,
  settings: Partial<Pick<ServerSettings, "antigravityAccountPoolingEnabled">>,
): ReadonlyArray<ServerProviderModel> | null {
  if (settings.antigravityAccountPoolingEnabled !== true) return null;
  const members = entries.filter((entry) => entry.driverKind === "antigravity" && entry.enabled);
  if (members.length === 0) return null;
  const healthy = members.filter(
    (entry) =>
      isProviderInstanceHealthy(entry) ||
      isProviderInstancePickerReady(entry) ||
      (entry.isAvailable && entry.status !== "error"),
  );
  const ordered = [...healthy, ...members.filter((entry) => !healthy.includes(entry))];
  const merged: ServerProviderModel[] = [];
  const seen = new Set<string>();
  for (const member of ordered) {
    for (const model of member.models) {
      if (seen.has(model.slug)) continue;
      seen.add(model.slug);
      merged.push(model);
    }
  }
  return merged;
}

export function resolveEffectiveProviderInstanceEntry(
  entries: ReadonlyArray<ProviderInstanceEntry>,
  settings: Partial<Pick<ServerSettings, "antigravityAccountPoolingEnabled">>,
  instanceId: ProviderInstanceId,
): ProviderInstanceEntry | undefined {
  const direct = entries.find((candidate) => candidate.instanceId === instanceId);
  if (settings.antigravityAccountPoolingEnabled !== true) return direct;
  const isAntigravity =
    direct?.driverKind === "antigravity" ||
    (direct === undefined &&
      isAntigravityInstanceId(
        entries.map((entry) => entry.snapshot),
        instanceId,
      ));
  if (!isAntigravity) return direct;
  const pooled = collapseAntigravityPoolEntries(entries, settings, undefined).find(
    (candidate) => candidate.driverKind === "antigravity",
  );
  if (!pooled) return direct;
  return direct ? { ...pooled, instanceId: direct.instanceId } : pooled;
}

/** Picker order: each driver's default instance first, then its custom instances. */
function sortProviderInstanceEntries(
  entries: ReadonlyArray<ProviderInstanceEntry>,
): ReadonlyArray<ProviderInstanceEntry> {
  const byKind = new Map<ProviderDriverKind, ProviderInstanceEntry[]>();
  for (const entry of entries) {
    const bucket = byKind.get(entry.driverKind);
    if (bucket) {
      bucket.push(entry);
    } else {
      byKind.set(entry.driverKind, [entry]);
    }
  }
  const sorted: ProviderInstanceEntry[] = [];
  for (const bucket of byKind.values()) {
    const defaults = bucket.filter((entry) => entry.isDefault);
    const customs = bucket.filter((entry) => !entry.isDefault);
    sorted.push(...defaults, ...customs);
  }
  return sorted;
}

function getProviderInstanceEntry(
  providers: ReadonlyArray<ServerProvider>,
  instanceId: ProviderInstanceId,
): ProviderInstanceEntry | undefined {
  return deriveProviderInstanceEntries(providers).find((entry) => entry.instanceId === instanceId);
}

function defaultModelForEntry(entry: ProviderInstanceEntry): string | undefined {
  return (
    entry.models.find((model) => model.isDefault && !model.isCustom)?.slug ??
    entry.models.find((model) => !model.isCustom)?.slug ??
    entry.models[0]?.slug ??
    DEFAULT_MODEL_BY_PROVIDER[entry.driverKind]
  );
}

export function getDefaultProviderInstanceModel(
  providers: ReadonlyArray<ServerProvider>,
  instanceId: ProviderInstanceId,
): string | undefined {
  const entry = getProviderInstanceEntry(providers, instanceId);
  return entry ? defaultModelForEntry(entry) : undefined;
}

const isSelectableProviderInstanceEntry = (entry: ProviderInstanceEntry): boolean =>
  entry.enabled && entry.isAvailable;

export function resolveSelectableProviderInstanceEntry(
  entries: ReadonlyArray<ProviderInstanceEntry>,
  instanceId: ProviderInstanceId | undefined,
): ProviderInstanceEntry | undefined {
  if (instanceId !== undefined) {
    const requested = entries.find((entry) => entry.instanceId === instanceId);
    if (requested && isSelectableProviderInstanceEntry(requested)) {
      return requested;
    }
  }
  return (
    entries.find(isProviderInstanceHealthy) ??
    entries.find((entry) => isSelectableProviderInstanceEntry(entry) && entry.status !== "error")
  );
}

export function resolveSelectableProviderInstance(
  providers: ReadonlyArray<ServerProvider>,
  instanceId: ProviderInstanceId | undefined,
  settings?: Partial<Pick<ServerSettings, "antigravityAccountPoolingEnabled">>,
): ProviderInstanceId | undefined {
  const rawEntries = deriveProviderInstanceEntries(providers);
  const entries = settings
    ? collapseAntigravityPoolEntries(rawEntries, settings, undefined)
    : rawEntries;
  if (
    settings?.antigravityAccountPoolingEnabled === true &&
    instanceId !== undefined &&
    isAntigravityInstanceId(providers, instanceId)
  ) {
    const pooled = entries.find((entry) => entry.driverKind === "antigravity");
    if (pooled && isSelectableProviderInstanceEntry(pooled)) {
      return pooled.instanceId;
    }
  }
  return resolveSelectableProviderInstanceEntry(entries, instanceId)?.instanceId;
}

export function resolveDefaultProviderModelSelection(
  providers: ReadonlyArray<ServerProvider>,
  selection: ModelSelection | null | undefined,
  settings?: Partial<Pick<ServerSettings, "antigravityAccountPoolingEnabled">>,
): ModelSelection | null {
  const instanceId = resolveSelectableProviderInstance(providers, selection?.instanceId, settings);
  if (instanceId === undefined) return null;
  if (selection?.instanceId === instanceId) return selection;
  if (
    settings?.antigravityAccountPoolingEnabled === true &&
    selection &&
    isAntigravityInstanceId(providers, selection.instanceId) &&
    isAntigravityInstanceId(providers, instanceId)
  ) {
    return { ...selection, instanceId };
  }
  const entry = settings
    ? resolveEffectiveProviderInstanceEntry(
        deriveProviderInstanceEntries(providers),
        settings,
        instanceId,
      )
    : getProviderInstanceEntry(providers, instanceId);
  const model = entry ? defaultModelForEntry(entry) : undefined;
  return model ? { instanceId, model } : null;
}

export function resolveProjectDefaultProviderModelSelection(
  providers: ReadonlyArray<ServerProvider>,
  settings: ServerSettings,
  projectId: ProjectId | null,
): ModelSelection | null {
  const entries = providerInstanceEntriesFor(providers, settings, projectId);
  // Matches resolveComposerProviderSelection: the first driver group wins before any other.
  const entry =
    resolveSelectableProviderInstanceEntry(
      entries.filter((candidate) => candidate.driverKind === entries[0]?.driverKind),
      undefined,
    ) ?? resolveSelectableProviderInstanceEntry(entries, undefined);
  const model = entry ? defaultModelForEntry(entry) : undefined;
  return entry && model ? { instanceId: entry.instanceId, model } : null;
}
