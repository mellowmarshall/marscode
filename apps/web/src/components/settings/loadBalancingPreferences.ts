import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

export type LoadPreference = 100 | 50 | 25 | 0;

export function loadPreferenceForWeight(weight: number | undefined): LoadPreference {
  if (weight === undefined || weight === 50) return 50;
  if (weight === 0) return 0;
  return weight < 50 ? 25 : 100;
}

export interface LoadBalancingHostCandidate {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly serverConfig: { readonly environment: { readonly label: string } } | null;
}

/**
 * Merges environment-keyed weights onto known host labels while preserving previously saved keys
 * for offline or not-yet-hydrated environments (preventing stale overwrites and multi-tab loops).
 */
export function mergeLoadBalancingHostWeights(
  existing: Readonly<Record<string, number>>,
  environments: ReadonlyArray<LoadBalancingHostCandidate>,
  weights: Readonly<Record<string, number>>,
  capabilityHostOf?: (environmentId: EnvironmentId) => string | undefined,
): Record<string, number> {
  const out: Record<string, number> = { ...existing };
  for (const environment of environments) {
    const weight = loadPreferenceForWeight(weights[environment.environmentId]);
    const names = [
      environment.label,
      environment.serverConfig?.environment.label,
      capabilityHostOf?.(environment.environmentId),
    ];
    for (const raw of names) {
      const trimmed = raw?.trim();
      if (trimmed) out[trimmed] = weight;
    }
  }
  return out;
}

export function sameHostWeights(
  a: Readonly<Record<string, number>>,
  b: Readonly<Record<string, number>>,
): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((key) => Object.hasOwn(b, key) && a[key] === b[key]);
}
