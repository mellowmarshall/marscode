import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_MODEL_BY_PROVIDER } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { UsageLimitSourceSnapshots } from "@t3tools/contracts/providerUsageLimits";
import {
  type ServerProvider,
  type ServerProviderModel,
  isProviderAvailable,
} from "@t3tools/contracts/server";
import {
  type ServerSettings,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts/settings";

import {
  tryResolvePooledAntigravityFallback,
  tryResolvePooledAntigravityNewThread,
} from "./antigravityPoolNewThread.ts";
import { findUsageExhaustion, minimumRemainingPercent } from "./newThreadUsageLimits.ts";

export interface ResolveNewThreadModelSelectionInput {
  readonly defaultSelection: ModelSelection | null;
  readonly explicitSelection?: ModelSelection | null;
  readonly fallbackSelection: ModelSelection | null;
  readonly providers: readonly ServerProvider[];
  readonly now: number;
  readonly settings?: ServerSettings;
  readonly projectId?: ProjectId | null;
  readonly usageLimitSources?: UsageLimitSourceSnapshots;
  readonly fallbackWhenUnavailable?: boolean;
  readonly allowDefaultProviderSelection?: boolean;
  readonly nullWhenAllUnavailable?: boolean;
}

export interface NewThreadModelSelectionResult {
  readonly selection: ModelSelection | null;
  readonly fallback: {
    readonly provider: ServerProvider;
    readonly resetsAt: string | null;
  } | null;
}

interface RankedCandidate {
  readonly selection: ModelSelection;
  readonly readinessRank: number;
  readonly sameDriverHealthy: boolean;
  readonly quotaTier: number;
  readonly remainingPct: number;
  readonly catalogIndex: number;
}

function isUsableProviderForNewThread(
  provider: ServerProvider | undefined,
  settings: ServerSettings | undefined,
  projectId: ProjectId | null | undefined,
): provider is ServerProvider {
  if (!provider) return false;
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

function modelSubProviderUnavailable(provider: ServerProvider | undefined, model: string): boolean {
  const subProvider = provider?.models.find(
    (entry) => entry.slug === model || entry.aliases?.includes(model),
  )?.subProvider;
  if (!subProvider) return false;
  return Boolean(
    provider?.subProviders?.some(
      (entry) => entry.name === subProvider && entry.unavailableReason !== undefined,
    ),
  );
}

function resolveModelSlug(provider: ServerProvider, model: string): string {
  return (
    provider.models.find((entry) => entry.slug === model || entry.aliases?.includes(model))?.slug ??
    model
  );
}

function candidateModelsForProvider(
  provider: ServerProvider,
  preferredModel: string | null,
): ReadonlyArray<string> {
  if (provider.models.length === 0) return [];
  const unavailableSubProviders = new Set(
    (provider.subProviders ?? [])
      .filter((entry) => entry.unavailableReason !== undefined)
      .map((entry) => entry.name),
  );
  const usable = provider.models.filter(
    (entry) => !entry.subProvider || !unavailableSubProviders.has(entry.subProvider),
  );
  if (usable.length === 0) return [];

  const ordered: string[] = [];
  const seen = new Set<string>();
  const pushSlug = (slug: string | undefined) => {
    if (!slug || seen.has(slug)) return;
    seen.add(slug);
    ordered.push(slug);
  };

  const builtInDefault = DEFAULT_MODEL_BY_PROVIDER[provider.driver];
  const groups: ReadonlyArray<(entry: ServerProviderModel) => boolean> = [
    (entry) =>
      preferredModel !== null &&
      (entry.slug === preferredModel || Boolean(entry.aliases?.includes(preferredModel))),
    (entry) => !entry.isLegacy && Boolean(entry.isDefault) && !entry.isCustom,
    (entry) => !entry.isLegacy && Boolean(entry.isDefault),
    (entry) =>
      builtInDefault !== undefined &&
      (entry.slug === builtInDefault || Boolean(entry.aliases?.includes(builtInDefault))),
    (entry) => !entry.isLegacy && !entry.isCustom,
    (entry) => !entry.isLegacy,
    (entry) => Boolean(entry.isLegacy) && Boolean(entry.isDefault),
    (entry) => Boolean(entry.isLegacy),
  ];
  for (const matches of groups) {
    for (const entry of usable) {
      if (matches(entry)) pushSlug(entry.slug);
    }
  }
  return ordered;
}

function compareCandidates(a: RankedCandidate, b: RankedCandidate): number {
  if (a.readinessRank !== b.readinessRank) return a.readinessRank - b.readinessRank;
  if (a.sameDriverHealthy !== b.sameDriverHealthy) return a.sameDriverHealthy ? -1 : 1;
  if (a.quotaTier !== b.quotaTier) return a.quotaTier - b.quotaTier;
  if (a.quotaTier !== 1 && a.remainingPct !== b.remainingPct) {
    return b.remainingPct - a.remainingPct;
  }
  return a.catalogIndex - b.catalogIndex;
}

function pickBestCandidate(
  input: ResolveNewThreadModelSelectionInput,
  defaultProvider: ServerProvider | undefined,
  excludedSelection: ModelSelection | null,
  includeRejectedInstance: boolean,
): ModelSelection | null {
  const sources = input.usageLimitSources ?? [];
  const excludedSlug =
    excludedSelection &&
    defaultProvider &&
    excludedSelection.instanceId === defaultProvider.instanceId
      ? resolveModelSlug(defaultProvider, excludedSelection.model)
      : excludedSelection?.model;
  const fallbackProvider = input.fallbackSelection
    ? input.providers.find((entry) => entry.instanceId === input.fallbackSelection?.instanceId)
    : undefined;
  const fallbackExcludedSlug =
    input.fallbackSelection && fallbackProvider
      ? resolveModelSlug(fallbackProvider, input.fallbackSelection.model)
      : input.fallbackSelection?.model;

  const candidates: RankedCandidate[] = [];
  for (const [catalogIndex, provider] of input.providers.entries()) {
    const isRejectedInstance =
      excludedSelection !== null && provider.instanceId === excludedSelection.instanceId;
    if (isRejectedInstance && !includeRejectedInstance) continue;
    if (!isRejectedInstance && includeRejectedInstance) continue;
    if (!isUsableProviderForNewThread(provider, input.settings, input.projectId)) continue;

    const sameDriverAsDefault =
      defaultProvider !== undefined && provider.driver === defaultProvider.driver;
    const preferredModel =
      sameDriverAsDefault && excludedSelection ? excludedSelection.model : null;
    const candidateModels = candidateModelsForProvider(provider, preferredModel);
    for (const model of candidateModels) {
      if (isRejectedInstance && (model === excludedSelection?.model || model === excludedSlug)) {
        continue;
      }
      if (
        input.fallbackSelection &&
        provider.instanceId === input.fallbackSelection.instanceId &&
        (model === input.fallbackSelection.model || model === fallbackExcludedSlug)
      ) {
        continue;
      }
      if (findUsageExhaustion(provider, model, input.providers, sources, input.now)) {
        continue;
      }
      const remainingPct = minimumRemainingPercent(
        provider,
        model,
        input.providers,
        sources,
        input.now,
      );
      const readinessRank =
        provider.status === "ready" && provider.auth.status === "authenticated"
          ? 0
          : provider.status === "ready"
            ? 1
            : 2;
      const quotaTier = remainingPct === null ? 1 : remainingPct >= 10 ? 0 : 2;
      const preserveOptions =
        sameDriverAsDefault &&
        excludedSelection?.options !== undefined &&
        (model === excludedSelection.model || model === excludedSlug);
      candidates.push({
        selection: {
          instanceId: provider.instanceId,
          model,
          ...(preserveOptions && excludedSelection?.options
            ? { options: excludedSelection.options }
            : {}),
        },
        readinessRank,
        sameDriverHealthy: sameDriverAsDefault && (remainingPct === null || remainingPct >= 10),
        quotaTier,
        remainingPct: remainingPct ?? -1,
        catalogIndex,
      });
      break;
    }
  }
  candidates.sort(compareCandidates);
  return candidates[0]?.selection ?? null;
}

function selectFallbackCandidate(
  input: ResolveNewThreadModelSelectionInput,
  defaultProvider: ServerProvider | undefined,
  excludedSelection: ModelSelection | null,
): ModelSelection | null {
  const sources = input.usageLimitSources ?? [];
  if (input.fallbackSelection) {
    const pooledFallback = tryResolvePooledAntigravityFallback({
      fallbackSelection: input.fallbackSelection,
      excludedSelection,
      providers: input.providers,
      now: input.now,
      settings: input.settings,
      projectId: input.projectId,
      sources,
    });
    if (pooledFallback !== undefined) {
      if (pooledFallback !== null) return pooledFallback;
    } else {
      const fallbackProvider = input.providers.find(
        (entry) => entry.instanceId === input.fallbackSelection?.instanceId,
      );
      const sameAsExcluded =
        excludedSelection !== null &&
        fallbackProvider !== undefined &&
        input.fallbackSelection.instanceId === excludedSelection.instanceId &&
        resolveModelSlug(fallbackProvider, input.fallbackSelection.model) ===
          resolveModelSlug(fallbackProvider, excludedSelection.model);
      if (
        !sameAsExcluded &&
        !modelSubProviderUnavailable(fallbackProvider, input.fallbackSelection.model) &&
        isUsableProviderForNewThread(fallbackProvider, input.settings, input.projectId) &&
        !findUsageExhaustion(
          fallbackProvider,
          input.fallbackSelection.model,
          input.providers,
          sources,
          input.now,
        )
      ) {
        return input.fallbackSelection;
      }
    }
  }
  return (
    pickBestCandidate(input, defaultProvider, excludedSelection, false) ??
    pickBestCandidate(input, defaultProvider, excludedSelection, true)
  );
}

export function resolveNewThreadModelSelection(
  input: ResolveNewThreadModelSelectionInput,
): NewThreadModelSelectionResult {
  const selection = input.explicitSelection ?? input.defaultSelection;
  const unchanged: NewThreadModelSelectionResult = { selection, fallback: null };
  if (input.explicitSelection) return unchanged;
  if (input.providers.length === 0) return unchanged;

  const sources = input.usageLimitSources ?? [];
  if (!selection) {
    if (!input.allowDefaultProviderSelection) return unchanged;
    const candidate = selectFallbackCandidate(input, undefined, null);
    return candidate ? { selection: candidate, fallback: null } : unchanged;
  }

  const pooledResult = tryResolvePooledAntigravityNewThread({
    selection,
    providers: input.providers,
    now: input.now,
    settings: input.settings,
    projectId: input.projectId,
    sources,
    fallbackWhenUnavailable: input.fallbackWhenUnavailable,
    nullWhenAllUnavailable: input.nullWhenAllUnavailable,
    selectFallback: (poolProvider, excluded) =>
      selectFallbackCandidate(input, poolProvider, excluded),
  });
  if (pooledResult !== null) return pooledResult;
  const provider = input.providers.find((entry) => entry.instanceId === selection.instanceId);
  const projectEnabled =
    !provider ||
    !input.settings ||
    resolveProjectProviderInstanceEnabled(
      input.settings,
      input.projectId ?? null,
      provider.instanceId,
    );
  const canReportUsageExhaustion =
    Boolean(
      provider?.enabled && provider.installed && provider.auth.status !== "unauthenticated",
    ) && projectEnabled;
  const exhausted = canReportUsageExhaustion
    ? findUsageExhaustion(provider, selection.model, input.providers, sources, input.now)
    : null;
  if (exhausted && provider) {
    const candidate = selectFallbackCandidate(input, provider, selection);
    if (candidate) {
      return {
        selection: candidate,
        fallback: { provider, resetsAt: exhausted.resetsAt },
      };
    }
    return input.nullWhenAllUnavailable ? { selection: null, fallback: null } : unchanged;
  }

  if (isUsableProviderForNewThread(provider, input.settings, input.projectId)) {
    return unchanged;
  }
  if (!input.fallbackWhenUnavailable) {
    return unchanged;
  }

  const candidate = selectFallbackCandidate(input, provider, selection);
  if (candidate) {
    return { selection: candidate, fallback: null };
  }
  return input.nullWhenAllUnavailable ? { selection: null, fallback: null } : unchanged;
}
