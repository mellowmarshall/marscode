import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshot,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { normalizeProviderId } from "@t3tools/playbook/modelClassify";
import {
  antigravityWindowLimitsModel,
  applicableUsageLimitsWindows,
  CLAUDE_SCOPED_WINDOW_PREFIX,
  collectLimitAccounts,
  collectLimitPools,
  hubRoutes,
  instanceHubs,
  matchingUsageSourceAccounts,
  planCapacity,
  remainingPercent,
  type LimitPool,
  type LimitPoolWindow,
} from "@t3tools/shared/usageLimits";

import type { ReviewModelSpec } from "./DevtoolsConfigSchema.ts";

const REVIEW_POOL_ENVIRONMENT = EnvironmentId.make("review-model-routing");
const MAX_HUB_READING_LENT_AGE_MS = 30 * 60_000;

interface ReviewUsageInput {
  readonly providers?: ReadonlyArray<ServerProvider> | undefined;
  readonly limitSources?: ReadonlyArray<UsageLimitSourceSnapshot> | undefined;
  readonly nowMs: number;
}

function inferDriverFromProviderId(providerId: string): ServerProvider["driver"] | null {
  const normalized = normalizeProviderId(providerId);
  if (!normalized) return null;
  if (normalized === "antigravity" || normalized.startsWith("antigravity_")) {
    return ProviderDriverKind.make("antigravity");
  }
  if (normalized === "claudeAgent" || normalized.startsWith("claudeAgent_")) {
    return ProviderDriverKind.make("claudeAgent");
  }
  if (normalized === "codex" || normalized.startsWith("codex_")) {
    return ProviderDriverKind.make("codex");
  }
  if (normalized === "grok" || normalized.startsWith("grok_")) {
    return ProviderDriverKind.make("grok");
  }
  if (normalized === "cursor" || normalized.startsWith("cursor_")) {
    return ProviderDriverKind.make("cursor");
  }
  if (normalized === "opencode" || normalized.startsWith("opencode_")) {
    return ProviderDriverKind.make("opencode");
  }
  return ProviderDriverKind.make(normalized);
}

function defaultModelForProvider(provider: ServerProvider): string | undefined {
  const listed =
    provider.models.find((entry) => !entry.isLegacy && entry.isDefault)?.slug ??
    provider.models.find((entry) => entry.isDefault)?.slug ??
    provider.models[0]?.slug;
  if (listed) return listed;
  if (provider.driver === "antigravity") return "gemini-4-neon";
  return undefined;
}

function filterReviewWindows(
  limits: ServerProviderUsageLimits | undefined,
  driver: ServerProvider["driver"],
  nowMs: number,
  model?: string,
  models: ServerProvider["models"] = [],
  preserveExpiredAsFresh = false,
): readonly ServerProviderUsageWindow[] {
  if (
    !limits ||
    limits.unavailable ||
    !Array.isArray(limits.windows) ||
    limits.windows.length === 0
  ) {
    return [];
  }
  const checkedMs = Date.parse(limits.checkedAt);
  const readingRecentlyPolled =
    Number.isFinite(checkedMs) && nowMs - checkedMs <= MAX_HUB_READING_LENT_AGE_MS;
  const normalizedLimits: ServerProviderUsageLimits = preserveExpiredAsFresh
    ? {
        ...limits,
        windows: limits.windows.map((window) => {
          if (!window.resetsAt) return window;
          const resetMs = Date.parse(window.resetsAt);
          if (!Number.isFinite(resetMs) || resetMs > nowMs) return window;
          const polledAfterReset = Number.isFinite(checkedMs) && checkedMs >= resetMs;
          if (!polledAfterReset && !readingRecentlyPolled) return window;
          const { resetsAt: _expired, ...rest } = window;
          return { ...rest, usedPercent: 0 };
        }),
      }
    : limits;
  let active = applicableUsageLimitsWindows(normalizedLimits, driver, nowMs, model, models).filter(
    (window) => typeof window.usedPercent === "number" && Number.isFinite(window.usedPercent),
  );
  if (driver === "antigravity" && model === undefined) {
    active = active.filter((window) => antigravityWindowLimitsModel(window, "gemini-4-neon"));
  }
  if (driver === "claudeAgent") {
    if (model === undefined) {
      active = active.filter((window) => !window.id.startsWith(CLAUDE_SCOPED_WINDOW_PREFIX));
    }
    const hasPlanWindows = active.some(
      (window) => window.kind === "session" || window.kind === "weekly",
    );
    if (hasPlanWindows) {
      active = active.filter(
        (window) => window.id !== "monthly_spend" && window.kind !== "monthly",
      );
    }
  }
  if (driver === "codex" && model === undefined) {
    const hasPlanWindows = active.some(
      (window) => window.id === "primary" || window.id === "secondary",
    );
    if (hasPlanWindows) {
      active = active.filter((window) => window.id !== "individual");
    }
  }
  return active;
}

function remainingFromSingleLimits(
  limits: ServerProviderUsageLimits | undefined,
  driver: ServerProvider["driver"],
  nowMs: number,
  model?: string,
  models: ServerProvider["models"] = [],
): number | null {
  const windows = filterReviewWindows(limits, driver, nowMs, model, models);
  if (windows.length === 0) return null;
  if (driver === "cursor" && model !== undefined) {
    const api = windows.find((window) => window.id === "apiPercentUsed");
    const auto = windows.find((window) => window.id === "autoPercentUsed");
    if (/^(auto|default|grok|composer)/.test(model)) {
      const candidates = [api, auto].filter(
        (window): window is NonNullable<typeof window> => window !== undefined,
      );
      return candidates.length > 0 ? Math.max(...candidates.map(remainingPercent)) : null;
    }
    return api ? remainingPercent(api) : null;
  }
  return Math.min(...windows.map(remainingPercent));
}

function effectivePoolWindowRemaining(pool: LimitPool, window: LimitPoolWindow): number {
  const isPartialClaudeScoped =
    pool.driver === "claudeAgent" &&
    window.id.startsWith(CLAUDE_SCOPED_WINDOW_PREFIX) &&
    window.members.length < pool.accounts.length;
  const isPartialSession =
    window.kind === "session" && window.members.length < pool.accounts.length;
  if (isPartialClaudeScoped || isPartialSession) {
    const capacities = pool.accounts.map((account) => planCapacity(account, window.kind));
    const weights = capacities.every((cap) => cap !== undefined)
      ? capacities
      : pool.accounts.map(() => 1);
    const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
    if (totalWeight <= 0) return window.remainingPercent;
    const weightedUsed = window.columns.reduce((sum, col, idx) => {
      const weight = weights[idx] ?? 1;
      if (col.window !== null) {
        return sum + Math.max(0, Math.min(100, col.window.usedPercent)) * weight;
      }
      if (isPartialSession) {
        const weeklyBlocked = col.account.limits.windows.some(
          (w) =>
            w.usedPercent >= 100 &&
            (col.account.driver === "claudeAgent"
              ? w.id === "seven_day"
              : col.account.driver === "codex" && w.kind === "weekly"),
        );
        return sum + (weeklyBlocked ? 100 : 0) * weight;
      }
      const fallbackWeekly = col.account.limits.windows.find((w) => w.id === "seven_day");
      const fallbackUsed = fallbackWeekly
        ? Math.max(0, Math.min(100, fallbackWeekly.usedPercent))
        : 0;
      return sum + fallbackUsed * weight;
    }, 0);
    return Math.round(100 - Math.max(0, Math.min(100, weightedUsed / totalWeight)));
  }
  return window.remainingPercent;
}

function remainingFromPooledHub(
  hubs: UsageLimitSourceSnapshots,
  driver: ServerProvider["driver"],
  providers: ReadonlyArray<ServerProvider>,
  nowMs: number,
  model?: string,
  models: ServerProvider["models"] = [],
): number | null {
  const routes = hubRoutes(hubs, driver, model ?? null);
  const routedHubs: UsageLimitSourceSnapshot[] = [];
  const readableAccounts: Array<UsageLimitSourceSnapshot["accounts"][number]> = [];

  for (const source of hubs) {
    const sourceCheckedMs = Date.parse(source.checkedAt);
    const accounts = source.accounts.flatMap((account) => {
      if (!routes(account)) return [];
      const accountCheckedMs = Date.parse(account.usageLimits.checkedAt);
      if (
        Number.isFinite(sourceCheckedMs) &&
        Number.isFinite(accountCheckedMs) &&
        sourceCheckedMs - accountCheckedMs > MAX_HUB_READING_LENT_AGE_MS
      ) {
        return [];
      }
      const windows = filterReviewWindows(
        account.usageLimits,
        account.driver,
        nowMs,
        model,
        account.driver === driver ? models : [],
        true,
      );
      if (windows.length === 0) return [];
      const filteredAccount = {
        ...account,
        usageLimits: {
          ...account.usageLimits,
          windows: [...windows],
        },
      };
      readableAccounts.push(filteredAccount);
      return [filteredAccount];
    });
    if (accounts.length > 0) {
      routedHubs.push({ ...source, accounts });
    }
  }

  if (readableAccounts.length === 0) return null;

  const signedIn = providers.flatMap((provider) => {
    const matchesHub = readableAccounts.some(
      (account) =>
        account.driver === provider.driver &&
        account.workspaceId === provider.auth.workspaceId &&
        account.email !== undefined &&
        account.email.toLowerCase() === provider.auth.email?.toLowerCase(),
    );
    if (!matchesHub) return [];
    const windows = filterReviewWindows(
      provider.usageLimits,
      provider.driver,
      nowMs,
      model,
      provider.models,
      true,
    );
    if (windows.length === 0 || !provider.usageLimits) return [];
    return [
      {
        ...provider,
        usageLimits: {
          ...provider.usageLimits,
          windows: [...windows],
        },
      },
    ];
  });

  const presentations = new Map([
    [
      REVIEW_POOL_ENVIRONMENT,
      {
        entry: { target: { label: "" } },
        serverConfig: { providers: signedIn, usageLimitSources: routedHubs },
      },
    ],
  ]);

  const pools = collectLimitPools(collectLimitAccounts(presentations), nowMs);
  const windowRemainings = pools.flatMap((pool) =>
    pool.windows.map((window) => effectivePoolWindowRemaining(pool, window)),
  );
  if (windowRemainings.length === 0) return null;
  return Math.min(...windowRemainings);
}

export function resolveSpecRemainingPct(
  spec: { readonly provider: string; readonly model?: string | undefined },
  options: ReviewUsageInput,
): number | null {
  const { nowMs } = options;
  const providers = options.providers ?? [];
  const limitSources = options.limitSources ?? [];
  const healthySources = limitSources.filter((source) => !source.error);
  const providerKey = normalizeProviderId(spec.provider);
  const model = spec.model?.trim() || undefined;
  const matchedProvider = providers.find(
    (provider) => normalizeProviderId(provider.instanceId) === providerKey,
  );

  if (matchedProvider) {
    const directHubs = instanceHubs(matchedProvider, limitSources).filter(
      (source) => !source.error,
    );
    if (directHubs.length > 0) {
      const pooled = remainingFromPooledHub(
        directHubs,
        matchedProvider.driver,
        providers,
        nowMs,
        model,
        matchedProvider.models,
      );
      if (pooled !== null) return pooled;
    }

    const direct = remainingFromSingleLimits(
      matchedProvider.usageLimits,
      matchedProvider.driver,
      nowMs,
      model,
      matchedProvider.models,
    );
    if (direct !== null) return direct;

    const matchedAccounts = matchingUsageSourceAccounts(
      matchedProvider,
      providers,
      limitSources,
    ).filter(
      (account) => !account.usageLimits.unavailable && account.usageLimits.windows.length > 0,
    );
    if (matchedAccounts.length > 0) {
      const newest = matchedAccounts.reduce((best, current) =>
        Date.parse(current.usageLimits.checkedAt) > Date.parse(best.usageLimits.checkedAt)
          ? current
          : best,
      );
      const matchedRem = remainingFromSingleLimits(
        newest.usageLimits,
        newest.driver,
        nowMs,
        model,
        matchedProvider.models,
      );
      if (matchedRem !== null) return matchedRem;
    }

    if (matchedProvider.auth.type === "customEndpoint" && healthySources.length > 0) {
      return remainingFromPooledHub(
        healthySources,
        matchedProvider.driver,
        providers,
        nowMs,
        model,
        matchedProvider.models,
      );
    }
    return null;
  }

  if (healthySources.length > 0) {
    const inferredDriver = inferDriverFromProviderId(providerKey);
    if (inferredDriver) {
      return remainingFromPooledHub(healthySources, inferredDriver, providers, nowMs, model);
    }
  }
  return null;
}

export function buildUsageRemainingSummary(
  specs: ReadonlyArray<ReviewModelSpec>,
  specRemaining: ReadonlyMap<ReviewModelSpec, number | null>,
  options: ReviewUsageInput,
): Record<string, number | null> {
  const { nowMs } = options;
  const providers = options.providers ?? [];
  const limitSources = options.limitSources ?? [];
  const healthySources = limitSources.filter((source) => !source.error);
  const ownedProviderKeys = new Set(
    providers.map((provider) => normalizeProviderId(provider.instanceId)),
  );
  const map: Record<string, number | null> = {};

  for (const provider of providers) {
    const key = normalizeProviderId(provider.instanceId);
    const defaultModel = defaultModelForProvider(provider);
    const rem = resolveSpecRemainingPct(
      { provider: key, model: defaultModel },
      { providers, limitSources, nowMs },
    );
    if (rem !== null) {
      map[key] = rem;
    }
  }

  const seenHubDrivers = new Set<string>();
  for (const source of healthySources) {
    for (const account of source.accounts) {
      const key = normalizeProviderId(account.driver);
      if (key in map || ownedProviderKeys.has(key) || seenHubDrivers.has(key)) continue;
      seenHubDrivers.add(key);
      const rem = remainingFromPooledHub(healthySources, account.driver, providers, nowMs);
      if (rem !== null) {
        map[key] = rem;
      }
    }
  }

  for (const spec of specs) {
    const key = normalizeProviderId(spec.provider);
    const rem = specRemaining.get(spec);
    if (key && rem !== undefined && rem !== null) {
      map[key] = rem;
    }
  }

  return map;
}
