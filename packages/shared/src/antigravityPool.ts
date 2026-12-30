import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  defaultInstanceIdForDriver,
} from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageLimits,
  UsageLimitSourceAccount,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts/providerUsageLimits";
import { type ServerProvider, isProviderAvailable } from "@t3tools/contracts/server";
import {
  type ServerSettings,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts/settings";

import {
  applicableUsageLimitsWindows,
  exhaustedUsageLimitsWindow,
  hubRoutes,
  instanceHubs,
  matchingUsageSourceAccounts,
  remainingPercent,
} from "./usageLimits.ts";

const ANTIGRAVITY_DRIVER_KIND = ProviderDriverKind.make("antigravity");
const ANTIGRAVITY_DEFAULT_INSTANCE_ID = defaultInstanceIdForDriver(ANTIGRAVITY_DRIVER_KIND);
export const ANTIGRAVITY_POOL_RESET_EQUIVALENCE_MS = 30 * 60_000;
const ANTIGRAVITY_POOL_LOW_HEADROOM_PCT = 10;
const ANTIGRAVITY_POOL_ACTIVE_LOAD_WEIGHT = 15;

export interface AntigravityAccountLoadSnapshot {
  readonly activeCount: number;
  readonly lastAssignedAtMs: number;
}

export interface AntigravityAccountMetrics {
  readonly provider: ServerProvider;
  readonly exhausted: boolean;
  readonly exhaustedResetAt: string | null;
  readonly minRemainingPct: number | null;
  readonly soonestResetMs: number;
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

function earliestResetIso(resets: ReadonlyArray<string | undefined>): string | null {
  let best: { readonly ms: number; readonly iso: string } | null = null;
  for (const raw of resets) {
    if (!raw) continue;
    const ms = Date.parse(raw);
    if (!Number.isFinite(ms)) continue;
    if (!best || ms < best.ms) best = { ms, iso: raw };
  }
  return best?.iso ?? null;
}

function newestMatchingAccount(
  provider: ServerProvider,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
): UsageLimitSourceAccount | null {
  const matched = matchingUsageSourceAccounts(provider, providers, sources).filter(
    (account) => !account.usageLimits.unavailable && account.usageLimits.windows.length > 0,
  );
  if (matched.length === 0) return null;
  return matched.reduce((best, current) =>
    Date.parse(current.usageLimits.checkedAt) > Date.parse(best.usageLimits.checkedAt)
      ? current
      : best,
  );
}

function defaultAntigravityModelForMetrics(provider: ServerProvider): string {
  return (
    provider.models.find(
      (entry) => entry.isDefault && !entry.isCustom && /^gemini/i.test(entry.slug),
    )?.slug ??
    provider.models.find((entry) => /^gemini/i.test(entry.slug))?.slug ??
    "gemini-4-neon"
  );
}

function isThirdPartyAntigravityWindow(
  window: Pick<ServerProviderUsageLimits["windows"][number], "id" | "label">,
): boolean {
  const id = window.id.toLowerCase();
  if (id.startsWith("3p-") || id.startsWith("claude-") || id.startsWith("gpt-")) {
    return true;
  }
  return /\bclaude\s*[+&]\s*gpt\b/i.test(window.label);
}

function metricsFromLimits(
  limits: ServerProviderUsageLimits | undefined,
  provider: ServerProvider,
  model: string | null | undefined,
  now: number,
): Omit<AntigravityAccountMetrics, "provider"> | null {
  if (!limits || limits.unavailable || limits.windows.length === 0) return null;
  const explicitModel = model?.trim() ? model.trim() : null;
  const effectiveModel = explicitModel ?? defaultAntigravityModelForMetrics(provider);
  let active = applicableUsageLimitsWindows(
    limits,
    provider.driver,
    now,
    effectiveModel,
    provider.models,
  );
  let exhaustedWindow = exhaustedUsageLimitsWindow(
    limits,
    provider.driver,
    now,
    effectiveModel,
    provider.models,
  );
  if (active.length === 0 && explicitModel === null) {
    active = applicableUsageLimitsWindows(
      limits,
      provider.driver,
      now,
      null,
      provider.models,
    ).filter((window) => !isThirdPartyAntigravityWindow(window));
    exhaustedWindow = active.find(
      (window) => window.overageAllowed !== true && (window.usedPercent ?? 0) >= 100,
    );
  }
  if (active.length === 0) return null;
  const hardActive = active.filter((window) => window.overageAllowed !== true);
  const pctWindows = hardActive.length > 0 ? hardActive : active;
  let minRemainingPct = Number.POSITIVE_INFINITY;
  let soonestResetMs = Number.POSITIVE_INFINITY;
  for (const window of pctWindows) {
    const rem = remainingPercent(window);
    if (rem < minRemainingPct) minRemainingPct = rem;
    if (window.resetsAt) {
      const resetMs = Date.parse(window.resetsAt);
      if (Number.isFinite(resetMs) && resetMs > now && resetMs < soonestResetMs) {
        soonestResetMs = resetMs;
      }
    }
  }
  return {
    exhausted: exhaustedWindow !== undefined,
    exhaustedResetAt: exhaustedWindow?.resetsAt ?? null,
    minRemainingPct: Number.isFinite(minRemainingPct) ? minRemainingPct : null,
    soonestResetMs,
  };
}

function antigravityAccountWindowStats(
  provider: ServerProvider,
  model: string | null | undefined,
  now: number,
  providers: readonly ServerProvider[] = [provider],
  sources: UsageLimitSourceSnapshots = [],
): AntigravityAccountMetrics {
  const direct = metricsFromLimits(provider.usageLimits, provider, model, now);
  if (direct) return { provider, ...direct };

  if (sources.length > 0) {
    const hubs = instanceHubs(provider, sources).filter((source) => !source.error);
    if (hubs.length > 0) {
      const routes = hubRoutes(hubs, provider.driver, model ?? null);
      const hubAccounts = hubs.flatMap((source) => source.accounts.filter(routes));
      if (hubAccounts.length > 0) {
        const parsed = hubAccounts
          .map((account) => metricsFromLimits(account.usageLimits, provider, model, now))
          .filter((entry): entry is Omit<AntigravityAccountMetrics, "provider"> => entry !== null);
        if (parsed.length > 0) {
          const allExhausted = parsed.every((entry) => entry.exhausted);
          const remaining = parsed
            .map((entry) => entry.minRemainingPct)
            .filter((value): value is number => value !== null);
          const soonestResetMs = Math.min(...parsed.map((entry) => entry.soonestResetMs));
          return {
            provider,
            exhausted: allExhausted,
            exhaustedResetAt: allExhausted
              ? earliestResetIso(parsed.map((entry) => entry.exhaustedResetAt ?? undefined))
              : null,
            minRemainingPct: remaining.length > 0 ? Math.max(...remaining) : null,
            soonestResetMs,
          };
        }
      }
    }
    const matched = newestMatchingAccount(provider, providers, sources);
    if (matched) {
      const matchedMetrics = metricsFromLimits(matched.usageLimits, provider, model, now);
      if (matchedMetrics) return { provider, ...matchedMetrics };
    }
  }

  return {
    provider,
    exhausted: false,
    exhaustedResetAt: null,
    minRemainingPct: null,
    soonestResetMs: Number.POSITIVE_INFINITY,
  };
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
  if (left.soonestResetMs !== right.soonestResetMs) {
    return left.soonestResetMs - right.soonestResetMs;
  }
  return left.provider.instanceId.localeCompare(right.provider.instanceId);
}

function orderTierByResetThenLoad(
  items: ReadonlyArray<RankedAntigravityPoolAccount>,
  equivalenceMs: number,
): ReadonlyArray<RankedAntigravityPoolAccount> {
  const remaining = [...items];
  const ordered: RankedAntigravityPoolAccount[] = [];
  while (remaining.length > 0) {
    let minResetMs = Number.POSITIVE_INFINITY;
    for (const candidate of remaining) {
      if (candidate.soonestResetMs < minResetMs) minResetMs = candidate.soonestResetMs;
    }
    const equivalentGroup = remaining.filter((candidate) =>
      Number.isFinite(minResetMs)
        ? Number.isFinite(candidate.soonestResetMs) &&
          candidate.soonestResetMs <= minResetMs + equivalenceMs
        : !Number.isFinite(candidate.soonestResetMs),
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
  const equivalenceMs = input.resetEquivalenceMs ?? ANTIGRAVITY_POOL_RESET_EQUIVALENCE_MS;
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
    );
    if (metrics.exhausted) continue;

    const healthTier: 0 | 1 | 2 =
      metrics.minRemainingPct === null ? 1 : metrics.minRemainingPct >= lowHeadroomPct ? 0 : 2;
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
