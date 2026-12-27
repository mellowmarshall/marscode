import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { UsageLimitSourceSnapshots } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";

import {
  antigravityPoolCanonicalInstanceId,
  antigravityPoolHealthForModel,
  isAntigravityAccountPoolingEnabled,
  isAntigravityInstanceId,
} from "./antigravityPool.ts";

export function tryResolvePooledAntigravityNewThread(input: {
  readonly selection: ModelSelection;
  readonly providers: readonly ServerProvider[];
  readonly now: number;
  readonly settings: ServerSettings | undefined;
  readonly projectId: ProjectId | null | undefined;
  readonly sources: UsageLimitSourceSnapshots;
  readonly fallbackWhenUnavailable: boolean | undefined;
  readonly nullWhenAllUnavailable: boolean | undefined;
  readonly selectFallback: (
    provider: ServerProvider | undefined,
    excluded: ModelSelection,
  ) => ModelSelection | null;
}): {
  readonly selection: ModelSelection | null;
  readonly fallback: {
    readonly provider: ServerProvider;
    readonly resetsAt: string | null;
  } | null;
} | null {
  if (
    !isAntigravityAccountPoolingEnabled(input.settings) ||
    !isAntigravityInstanceId(input.providers, input.selection.instanceId)
  ) {
    return null;
  }
  const unchanged = { selection: input.selection, fallback: null };
  const poolHealth = antigravityPoolHealthForModel({
    providers: input.providers,
    now: input.now,
    model: input.selection.model,
    settings: input.settings,
    projectId: input.projectId,
    usageLimitSources: input.sources,
  });
  if (poolHealth.eligibleMembers.length > 0) {
    const canonicalId = antigravityPoolCanonicalInstanceId(
      input.providers,
      input.settings,
      input.projectId,
    );
    const normalized =
      input.selection.instanceId === canonicalId
        ? input.selection
        : { ...input.selection, instanceId: canonicalId };
    return { selection: normalized, fallback: null };
  }
  const poolProvider =
    input.providers.find((entry) => entry.instanceId === input.selection.instanceId) ??
    poolHealth.usableMembers[0] ??
    poolHealth.members[0];
  if (poolHealth.allExhausted && poolProvider) {
    const candidate = input.selectFallback(poolProvider, input.selection);
    return candidate
      ? {
          selection: candidate,
          fallback: { provider: poolProvider, resetsAt: poolHealth.earliestResetAt },
        }
      : input.nullWhenAllUnavailable
        ? { selection: null, fallback: null }
        : unchanged;
  }
  if (!input.fallbackWhenUnavailable) return unchanged;
  const candidate = input.selectFallback(poolProvider, input.selection);
  return candidate
    ? { selection: candidate, fallback: null }
    : input.nullWhenAllUnavailable
      ? { selection: null, fallback: null }
      : unchanged;
}
