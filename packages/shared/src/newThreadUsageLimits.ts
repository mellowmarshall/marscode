import type {
  ServerProviderUsageLimits,
  UsageLimitSourceAccount,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";

import {
  applicableUsageLimitsWindows,
  exhaustedUsageLimitsWindow,
  hubRoutes,
  instanceHubs,
  matchingUsageSourceAccounts,
  remainingPercent,
} from "./usageLimits.ts";

function earliestResetAt(resets: ReadonlyArray<string | undefined>): string | null {
  let best: { ms: number; iso: string } | null = null;
  for (const raw of resets) {
    if (!raw) continue;
    const ms = Date.parse(raw);
    if (!Number.isFinite(ms)) continue;
    if (!best || ms < best.ms) best = { ms, iso: raw };
  }
  return best?.iso ?? null;
}

function routedHubAccounts(
  provider: ServerProvider,
  model: string,
  sources: UsageLimitSourceSnapshots,
): { readonly hasHub: boolean; readonly accounts: ReadonlyArray<UsageLimitSourceAccount> } {
  const hubs = instanceHubs(provider, sources).filter((source) => !source.error);
  if (hubs.length === 0) return { hasHub: false, accounts: [] };
  const routes = hubRoutes(hubs, provider.driver, model);
  return {
    hasHub: true,
    accounts: hubs.flatMap((source) => source.accounts.filter(routes)),
  };
}

function hasUsableDirectLimits(provider: ServerProvider): provider is ServerProvider & {
  readonly usageLimits: ServerProviderUsageLimits;
} {
  return Boolean(
    provider.usageLimits &&
    !provider.usageLimits.unavailable &&
    provider.usageLimits.windows.length > 0,
  );
}

function newestMatchingSourceAccount(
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

export function findUsageExhaustion(
  provider: ServerProvider | undefined,
  model: string,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
): { readonly resetsAt: string | null } | null {
  if (!provider) return null;
  const direct = exhaustedUsageLimitsWindow(
    provider.usageLimits,
    provider.driver,
    now,
    model,
    provider.models,
  );
  if (direct) return { resetsAt: direct.resetsAt ?? null };
  if (sources.length === 0) return null;

  const { hasHub, accounts: hubAccounts } = routedHubAccounts(provider, model, sources);
  if (hasHub && hubAccounts.length > 0) {
    const resets: Array<string | undefined> = [];
    for (const account of hubAccounts) {
      if (account.usageLimits.unavailable) return null;
      const exhausted = exhaustedUsageLimitsWindow(
        account.usageLimits,
        account.driver,
        now,
        model,
        account.driver === provider.driver ? provider.models : [],
      );
      if (!exhausted) return null;
      resets.push(exhausted.resetsAt);
    }
    return { resetsAt: earliestResetAt(resets) };
  }

  if (hasUsableDirectLimits(provider)) return null;
  const newest = newestMatchingSourceAccount(provider, providers, sources);
  if (!newest) return null;
  const matchedExhausted = exhaustedUsageLimitsWindow(
    newest.usageLimits,
    newest.driver,
    now,
    model,
    provider.models,
  );
  return matchedExhausted ? { resetsAt: matchedExhausted.resetsAt ?? null } : null;
}

function limitsRemainingPercent(
  usageLimits: ServerProviderUsageLimits | undefined,
  driver: ServerProvider["driver"],
  now: number,
  model: string,
  models: ServerProvider["models"],
): number | null {
  if (!usageLimits || usageLimits.unavailable || usageLimits.windows.length === 0) {
    return null;
  }
  const active = applicableUsageLimitsWindows(usageLimits, driver, now, model, models);
  if (active.length === 0) return null;
  if (driver === "cursor") {
    const api = active.find((window) => window.id === "apiPercentUsed");
    const auto = active.find((window) => window.id === "autoPercentUsed");
    if (/^(auto|default|grok|composer)/.test(model)) {
      const candidates = [api, auto].filter(
        (window): window is NonNullable<typeof window> => window !== undefined,
      );
      return candidates.length > 0 ? Math.max(...candidates.map(remainingPercent)) : null;
    }
    return api ? remainingPercent(api) : null;
  }
  return Math.min(...active.map(remainingPercent));
}

export function minimumRemainingPercent(
  provider: ServerProvider,
  model: string,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
): number | null {
  const directRemaining = limitsRemainingPercent(
    provider.usageLimits,
    provider.driver,
    now,
    model,
    provider.models,
  );
  if (directRemaining !== null) return directRemaining;
  if (sources.length === 0) return null;

  const { hasHub, accounts: hubAccounts } = routedHubAccounts(provider, model, sources);
  if (hasHub && hubAccounts.length > 0) {
    const remaining = hubAccounts
      .map((account) =>
        limitsRemainingPercent(
          account.usageLimits,
          account.driver,
          now,
          model,
          account.driver === provider.driver ? provider.models : [],
        ),
      )
      .filter((value): value is number => value !== null);
    return remaining.length > 0 ? Math.max(...remaining) : null;
  }

  const newest = newestMatchingSourceAccount(provider, providers, sources);
  return newest
    ? limitsRemainingPercent(newest.usageLimits, newest.driver, now, model, provider.models)
    : null;
}
