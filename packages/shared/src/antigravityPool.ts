import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  defaultInstanceIdForDriver,
} from "@t3tools/contracts/providerInstance";
import type { UsageLimitSourceSnapshots } from "@t3tools/contracts/providerUsageLimits";
import { type ServerProvider, isProviderAvailable } from "@t3tools/contracts/server";
import {
  type ServerSettings,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts/settings";

import {
  type AntigravityAccountMetrics,
  antigravityAccountWindowStats,
  earliestResetIso,
} from "./antigravityPoolMetrics.ts";

const ANTIGRAVITY_DRIVER_KIND = ProviderDriverKind.make("antigravity");
const ANTIGRAVITY_DEFAULT_INSTANCE_ID = defaultInstanceIdForDriver(ANTIGRAVITY_DRIVER_KIND);
export const ANTIGRAVITY_POOL_RESET_EQUIVALENCE_MS = 30 * 60_000;
const ANTIGRAVITY_POOL_LOW_HEADROOM_PCT = 0;
const ANTIGRAVITY_POOL_ACTIVE_LOAD_WEIGHT = 15;

export interface AntigravityAccountLoadSnapshot {
  readonly activeCount: number;
  readonly lastAssignedAtMs: number;
}

export interface RankedAntigravityPoolAccount extends AntigravityAccountMetrics {
  readonly healthTier: 0 | 1 | 2;
  readonly activeLoad: number;
  readonly lastAssignedAtMs: number;
  readonly effectiveScore: number;
}

export interface RankAntigravityPoolAccountsInput {
  readonly providers: readonly ServerProvider[];
  readonly now: number;
  readonly model?: string | null | undefined;
  readonly settings?:
    | Pick<
        ServerSettings,
        "providerInstances" | "projectSettingsOverrides" | "antigravityAccountPoolingEnabled"
      >
    | undefined;
  readonly projectId?: ProjectId | null | undefined;
  readonly usageLimitSources?: UsageLimitSourceSnapshots | undefined;
  readonly excludeInstanceIds?: ReadonlySet<string> | undefined;
  readonly cooldownUntilByInstance?: Readonly<Record<string, number>> | undefined;
  readonly loadByInstance?: Readonly<Record<string, AntigravityAccountLoadSnapshot>> | undefined;
  readonly lowHeadroomPct?: number | undefined;
  readonly resetEquivalenceMs?: number | undefined;
  readonly requireAdvertisedModel?: boolean | undefined;
}

export interface AntigravityPoolHealthSummary {
  readonly members: ReadonlyArray<ServerProvider>;
  readonly usableMembers: ReadonlyArray<ServerProvider>;
  readonly eligibleMembers: ReadonlyArray<ServerProvider>;
  readonly allExhausted: boolean;
  readonly earliestResetAt: string | null;
  readonly bestRemainingPct: number | null;
}

export function isAntigravityAccountPoolingEnabled(
  settings: Pick<ServerSettings, "antigravityAccountPoolingEnabled"> | null | undefined,
): boolean {
  return settings?.antigravityAccountPoolingEnabled === true;
}

export function isAntigravityInstanceId(
  providers: readonly Pick<ServerProvider, "instanceId" | "driver">[],
  instanceId: string | null | undefined,
): boolean {
  if (!instanceId) return false;
  const matched = providers.find((provider) => provider.instanceId === instanceId);
  if (matched) return matched.driver === ANTIGRAVITY_DRIVER_KIND;
  const lower = instanceId.trim().toLowerCase();
  return (
    lower === "antigravity" ||
    lower === "agy" ||
    lower.startsWith("antigravity_") ||
    lower.startsWith("antigravity-")
  );
}

export function antigravityPoolMembers(
  providers: readonly ServerProvider[],
  settings?: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">,
  projectId?: ProjectId | null,
): ReadonlyArray<ServerProvider> {
  const members = providers.filter((provider) => {
    if (provider.driver !== ANTIGRAVITY_DRIVER_KIND) return false;
    if (!provider.enabled) return false;
    if (
      settings &&
      !resolveProjectProviderInstanceEnabled(settings, projectId ?? null, provider.instanceId)
    ) {
      return false;
    }
    return true;
  });
  return [...members].sort((left, right) => {
    const leftDefault = left.instanceId === ANTIGRAVITY_DEFAULT_INSTANCE_ID ? 0 : 1;
    const rightDefault = right.instanceId === ANTIGRAVITY_DEFAULT_INSTANCE_ID ? 0 : 1;
    if (leftDefault !== rightDefault) return leftDefault - rightDefault;
    return left.instanceId.localeCompare(right.instanceId);
  });
}

export function antigravityPoolCanonicalInstanceId(
  providers: readonly ServerProvider[],
  settings?: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">,
  projectId?: ProjectId | null,
): ProviderInstanceId {
  const members = antigravityPoolMembers(providers, settings, projectId);
  const defaultMember = members.find(
    (member) => member.instanceId === ANTIGRAVITY_DEFAULT_INSTANCE_ID,
  );
  return defaultMember?.instanceId ?? members[0]?.instanceId ?? ANTIGRAVITY_DEFAULT_INSTANCE_ID;
}

function isUsableAntigravityProvider(
  provider: ServerProvider,
  settings?: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">,
  projectId?: ProjectId | null,
): boolean {
  if (provider.driver !== ANTIGRAVITY_DRIVER_KIND) return false;
  if (!provider.enabled || !provider.installed) return false;
  if (provider.auth.status === "unauthenticated") return false;
  if (provider.status === "error" || provider.status === "disabled") return false;
  if (!isProviderAvailable(provider)) return false;
  if (
    settings &&
    !resolveProjectProviderInstanceEnabled(settings, projectId ?? null, provider.instanceId)
  ) {
    return false;
  }
  return true;
}

function providerSupportsModel(
  provider: ServerProvider,
  model: string | null | undefined,
): boolean {
  if (!model || provider.models.length === 0) return true;
  return provider.models.some(
    (entry) => entry.slug === model || Boolean(entry.aliases?.includes(model)),
  );
}

function normalizeEquivalenceMs(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return ANTIGRAVITY_POOL_RESET_EQUIVALENCE_MS;
  return Math.max(0, raw);
}

function isResetTimestampSooner(
  candidateMs: number,
  currentMs: number,
  equivalenceMs: number,
): boolean {
  if (!Number.isFinite(candidateMs)) return false;
  if (!Number.isFinite(currentMs)) return true;
  return candidateMs + equivalenceMs < currentMs;
}

export function isAntigravityPoolResetMateriallySooner(
  candidate: Pick<AntigravityAccountMetrics, "weeklyResetMs" | "sessionResetMs">,
  current: Pick<AntigravityAccountMetrics, "weeklyResetMs" | "sessionResetMs">,
  equivalenceMs = ANTIGRAVITY_POOL_RESET_EQUIVALENCE_MS,
): boolean {
  const bandMs = normalizeEquivalenceMs(equivalenceMs);
  if (isResetTimestampSooner(candidate.weeklyResetMs, current.weeklyResetMs, bandMs)) {
    return true;
  }
  if (isResetTimestampSooner(current.weeklyResetMs, candidate.weeklyResetMs, bandMs)) {
    return false;
  }
  return isResetTimestampSooner(candidate.sessionResetMs, current.sessionResetMs, bandMs);
}

function compareWithinEquivalentResetGroup(
  left: RankedAntigravityPoolAccount,
  right: RankedAntigravityPoolAccount,
): number {
  if (left.effectiveScore !== right.effectiveScore) {
    return right.effectiveScore - left.effectiveScore;
  }
  if (left.activeLoad !== right.activeLoad) {
    return left.activeLoad - right.activeLoad;
  }
  if (left.lastAssignedAtMs !== right.lastAssignedAtMs) {
    return left.lastAssignedAtMs - right.lastAssignedAtMs;
  }
  const leftRem = left.minRemainingPct ?? -1;
  const rightRem = right.minRemainingPct ?? -1;
  if (leftRem !== rightRem) return rightRem - leftRem;
  if (left.weeklyResetMs !== right.weeklyResetMs) {
    return left.weeklyResetMs - right.weeklyResetMs;
  }
  if (left.sessionResetMs !== right.sessionResetMs) {
    return left.sessionResetMs - right.sessionResetMs;
  }
  return left.provider.instanceId.localeCompare(right.provider.instanceId);
}

function filterSoonestResetGroup(
  items: ReadonlyArray<RankedAntigravityPoolAccount>,
  pickResetMs: (candidate: RankedAntigravityPoolAccount) => number,
  equivalenceMs: number,
): RankedAntigravityPoolAccount[] {
  let minResetMs = Number.POSITIVE_INFINITY;
  for (const candidate of items) {
    const resetMs = pickResetMs(candidate);
    if (resetMs < minResetMs) minResetMs = resetMs;
  }
  return items.filter((candidate) => {
    const resetMs = pickResetMs(candidate);
    return Number.isFinite(minResetMs)
      ? Number.isFinite(resetMs) && resetMs <= minResetMs + equivalenceMs
      : !Number.isFinite(resetMs);
  });
}

function orderTierByResetThenLoad(
  items: ReadonlyArray<RankedAntigravityPoolAccount>,
  equivalenceMs: number,
): ReadonlyArray<RankedAntigravityPoolAccount> {
  const remaining = [...items];
  const ordered: RankedAntigravityPoolAccount[] = [];
  while (remaining.length > 0) {
    const weeklyGroup = filterSoonestResetGroup(
      remaining,
      (candidate) => candidate.weeklyResetMs,
      equivalenceMs,
    );
    const equivalentGroup = filterSoonestResetGroup(
      weeklyGroup,
      (candidate) => candidate.sessionResetMs,
      equivalenceMs,
    );
    equivalentGroup.sort(compareWithinEquivalentResetGroup);
    const chosen = equivalentGroup[0]!;
    ordered.push(chosen);
    const idx = remaining.indexOf(chosen);
    if (idx >= 0) remaining.splice(idx, 1);
  }
  return ordered;
}

export function rankAntigravityPoolAccounts(
  input: RankAntigravityPoolAccountsInput,
): ReadonlyArray<RankedAntigravityPoolAccount> {
  const lowHeadroomPct = input.lowHeadroomPct ?? ANTIGRAVITY_POOL_LOW_HEADROOM_PCT;
  const equivalenceMs = normalizeEquivalenceMs(input.resetEquivalenceMs);
  const sources = input.usageLimitSources ?? [];
  const requireModel = input.requireAdvertisedModel !== false;
  const candidates: RankedAntigravityPoolAccount[] = [];

  for (const provider of input.providers) {
    if (!isUsableAntigravityProvider(provider, input.settings, input.projectId)) continue;
    if (input.excludeInstanceIds?.has(provider.instanceId)) continue;
    const cooldownUntil = input.cooldownUntilByInstance?.[provider.instanceId];
    if (cooldownUntil !== undefined && cooldownUntil > input.now) continue;
    if (requireModel && !providerSupportsModel(provider, input.model)) continue;

    const metrics = antigravityAccountWindowStats(
      provider,
      input.model,
      input.now,
      input.providers,
      sources,
      equivalenceMs,
    );
    if (metrics.exhausted) continue;

    const healthTier: 0 | 1 | 2 =
      metrics.minRemainingPct === null
        ? 1
        : lowHeadroomPct > 0
          ? metrics.minRemainingPct >= lowHeadroomPct
            ? 0
            : 2
          : metrics.overageOnly
            ? 2
            : 0;
    const load = input.loadByInstance?.[provider.instanceId];
    const activeLoad = Math.max(0, load?.activeCount ?? 0);
    const lastAssignedAtMs = load?.lastAssignedAtMs ?? 0;
    const baseRemaining = metrics.minRemainingPct ?? 50;
    candidates.push({
      ...metrics,
      healthTier,
      activeLoad,
      lastAssignedAtMs,
      effectiveScore: baseRemaining - activeLoad * ANTIGRAVITY_POOL_ACTIVE_LOAD_WEIGHT,
    });
  }

  const tier0 = orderTierByResetThenLoad(
    candidates.filter((candidate) => candidate.healthTier === 0),
    equivalenceMs,
  );
  const tier1 = orderTierByResetThenLoad(
    candidates.filter((candidate) => candidate.healthTier === 1),
    equivalenceMs,
  );
  const tier2 = orderTierByResetThenLoad(
    candidates.filter((candidate) => candidate.healthTier === 2),
    equivalenceMs,
  );
  return [...tier0, ...tier1, ...tier2];
}

export function antigravityPoolHealthForModel(input: {
  readonly providers: readonly ServerProvider[];
  readonly now: number;
  readonly model?: string | null | undefined;
  readonly settings?:
    | Pick<
        ServerSettings,
        "providerInstances" | "projectSettingsOverrides" | "antigravityAccountPoolingEnabled"
      >
    | undefined;
  readonly projectId?: ProjectId | null | undefined;
  readonly usageLimitSources?: UsageLimitSourceSnapshots | undefined;
}): AntigravityPoolHealthSummary {
  const members = antigravityPoolMembers(input.providers, input.settings, input.projectId);
  const usableMembers = members.filter((provider) =>
    isUsableAntigravityProvider(provider, input.settings, input.projectId),
  );
  const eligibleMembers: ServerProvider[] = [];
  const exhaustedResets: Array<string | undefined> = [];
  let bestRemainingPct: number | null = null;
  let sawExhausted = false;

  for (const provider of usableMembers) {
    if (!providerSupportsModel(provider, input.model)) continue;
    const metrics = antigravityAccountWindowStats(
      provider,
      input.model,
      input.now,
      input.providers,
      input.usageLimitSources ?? [],
    );
    if (metrics.exhausted) {
      sawExhausted = true;
      exhaustedResets.push(metrics.exhaustedResetAt ?? undefined);
      continue;
    }
    eligibleMembers.push(provider);
    if (metrics.minRemainingPct !== null) {
      bestRemainingPct =
        bestRemainingPct === null
          ? metrics.minRemainingPct
          : Math.max(bestRemainingPct, metrics.minRemainingPct);
    }
  }

  return {
    members,
    usableMembers,
    eligibleMembers,
    allExhausted: eligibleMembers.length === 0 && sawExhausted,
    earliestResetAt: earliestResetIso(exhaustedResets),
    bestRemainingPct,
  };
}
