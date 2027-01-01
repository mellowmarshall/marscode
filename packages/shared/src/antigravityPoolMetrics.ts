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

const LONG_CADENCE_WINDOW_MINS = 24 * 60;

export interface AntigravityAccountMetrics {
  readonly provider: ServerProvider;
  readonly exhausted: boolean;
  readonly exhaustedResetAt: string | null;
  readonly minRemainingPct: number | null;
  readonly overageOnly: boolean;
  readonly weeklyResetMs: number;
  readonly sessionResetMs: number;
}

export function earliestResetIso(resets: ReadonlyArray<string | undefined>): string | null {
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

function isLongCadenceWindow(
  window: Pick<ServerProviderUsageLimits["windows"][number], "kind" | "windowDurationMins">,
): boolean {
  return (
    window.kind === "weekly" ||
    window.kind === "monthly" ||
    (window.windowDurationMins !== undefined &&
      window.windowDurationMins >= LONG_CADENCE_WINDOW_MINS)
  );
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
  let weeklyResetMs = Number.POSITIVE_INFINITY;
  let sessionResetMs = Number.POSITIVE_INFINITY;
  for (const window of pctWindows) {
    const rem = remainingPercent(window);
    if (rem < minRemainingPct) minRemainingPct = rem;
    if (window.resetsAt) {
      const resetMs = Date.parse(window.resetsAt);
      if (Number.isFinite(resetMs) && resetMs > now) {
        if (isLongCadenceWindow(window)) {
          if (resetMs < weeklyResetMs) weeklyResetMs = resetMs;
        } else if (resetMs < sessionResetMs) {
          sessionResetMs = resetMs;
        }
      }
    }
  }
  return {
    exhausted: exhaustedWindow !== undefined,
    exhaustedResetAt: exhaustedWindow?.resetsAt ?? null,
    minRemainingPct: Number.isFinite(minRemainingPct) ? minRemainingPct : null,
    overageOnly: hardActive.length === 0 && pctWindows.some((window) => window.usedPercent >= 100),
    weeklyResetMs,
    sessionResetMs,
  };
}

export function antigravityAccountWindowStats(
  provider: ServerProvider,
  model: string | null | undefined,
  now: number,
  providers: readonly ServerProvider[] = [provider],
  sources: UsageLimitSourceSnapshots = [],
  equivalenceMs = 30 * 60_000,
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
          const usable = parsed.filter((entry) => !entry.exhausted);
          const allExhausted = usable.length === 0;
          const overageOnly = usable.length > 0 && usable.every((entry) => entry.overageOnly);
          const activePool = allExhausted
            ? parsed
            : overageOnly
              ? usable
              : usable.filter((entry) => !entry.overageOnly);
          const remaining = activePool
            .map((entry) => entry.minRemainingPct)
            .filter((value): value is number => value !== null);
          const weeklyResetMs = Math.min(...activePool.map((entry) => entry.weeklyResetMs));
          const weeklyGroup = activePool.filter((entry) =>
            Number.isFinite(weeklyResetMs)
              ? Number.isFinite(entry.weeklyResetMs) &&
                entry.weeklyResetMs <= weeklyResetMs + equivalenceMs
              : !Number.isFinite(entry.weeklyResetMs),
          );
          const sessionResetMs = Math.min(...weeklyGroup.map((entry) => entry.sessionResetMs));
          return {
            provider,
            exhausted: allExhausted,
            exhaustedResetAt: allExhausted
              ? earliestResetIso(parsed.map((entry) => entry.exhaustedResetAt ?? undefined))
              : null,
            minRemainingPct: remaining.length > 0 ? Math.max(...remaining) : null,
            overageOnly,
            weeklyResetMs,
            sessionResetMs,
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
    overageOnly: false,
    weeklyResetMs: Number.POSITIVE_INFINITY,
    sessionResetMs: Number.POSITIVE_INFINITY,
  };
}
