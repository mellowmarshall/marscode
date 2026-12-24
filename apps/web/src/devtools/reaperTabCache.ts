/** Per-environment SWR cache and response envelope helpers for FleetReaperTab. */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ReaperRuleProposalView } from "@t3tools/contracts/reaperProposals";

import type { ReaperPolicyDocument, ReaperStatus, StorageScanPayload } from "./devtoolsReaperTypes";

export interface ExecJsonEnvelope<T> {
  readonly ok?: boolean;
  readonly exitCode?: number;
  readonly data?: T | null;
  readonly error?: string;
}

export function unwrapExecPayload<T extends object>(
  raw: unknown,
): { readonly ok: boolean; readonly data: T | null; readonly error?: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, data: null };
  }
  const obj = raw as Record<string, unknown>;
  if ("exitCode" in obj || ("ok" in obj && "data" in obj)) {
    const env = obj as ExecJsonEnvelope<T>;
    const ok = env.ok !== false;
    const inner =
      env.data && typeof env.data === "object" && !Array.isArray(env.data) ? env.data : null;
    return {
      ok,
      data: inner,
      ...(typeof env.error === "string" && env.error ? { error: env.error } : {}),
    };
  }
  return { ok: true, data: raw as T };
}

export function sanitizeReviewHost(raw: string): string {
  const cleaned = raw.trim().replace(/[^A-Za-z0-9._-]/g, "-");
  return cleaned.slice(0, 64) || "local";
}

export interface ReaperTabCacheEntry {
  scan: StorageScanPayload | null;
  reaper: ReaperStatus | null;
  policyDoc: ReaperPolicyDocument | null;
  proposals: ReadonlyArray<ReaperRuleProposalView>;
}

const cache = new Map<EnvironmentId, ReaperTabCacheEntry>();

export function readReaperTabCache(environmentId: EnvironmentId): ReaperTabCacheEntry | null {
  return cache.get(environmentId) ?? null;
}

export function patchReaperTabCache(
  environmentId: EnvironmentId,
  patch: Partial<ReaperTabCacheEntry>,
): void {
  const prev = cache.get(environmentId) ?? {
    scan: null,
    reaper: null,
    policyDoc: null,
    proposals: [],
  };
  cache.set(environmentId, { ...prev, ...patch });
}
