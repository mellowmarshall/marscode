// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Host-owned DevTools config (~/.local/lib/marscode/host-config.json) read/write and usage-aware review model resolution.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type {
  ServerProvider,
  ServerProviderUsageLimits,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import { marscodeConfigPath } from "@t3tools/guard-protocol/config-home";
import { normalizeProviderId } from "@t3tools/playbook/modelClassify";

import {
  normalizeHostConfig,
  prepareMergedHostConfig,
  type DevtoolsHostConfig,
  type ReviewModelSpec,
} from "./DevtoolsConfigSchema.ts";

export interface ResolvedModelCandidate extends ReviewModelSpec {
  readonly isDefault: boolean;
  readonly order: number;
  readonly available: boolean;
  readonly remainingPct: number | null;
  readonly healthy: boolean;
}

export interface ResolvedRolePlan {
  readonly role: "playbook_challenge" | "ship_queue_review";
  readonly minRemainingPct: number;
  readonly selected: ResolvedModelCandidate;
  readonly fallbackUsed: boolean;
  readonly reason: string;
  readonly candidates: ReadonlyArray<ResolvedModelCandidate>;
  readonly usageRemaining: Readonly<Record<string, number | null>>;
}

export function defaultHostConfigPath(): string {
  return marscodeConfigPath("host-config.json", { homeDir: NodeOS.homedir() });
}

const hostConfigReadCache = new Map<
  string,
  { readonly mtimeMs: number; readonly size: number; readonly raw: Record<string, unknown> }
>();

function readRawHostConfigObject(configPath: string): Record<string, unknown> {
  try {
    const stat = NodeFS.statSync(configPath);
    const cached = hostConfigReadCache.get(configPath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.raw;
    }
    const raw = NodeFS.readFileSync(configPath, "utf8");
    const parsed = JSON.parse(raw);
    const obj =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    hostConfigReadCache.set(configPath, { mtimeMs: stat.mtimeMs, size: stat.size, raw: obj });
    return obj;
  } catch {
    hostConfigReadCache.delete(configPath);
    return {};
  }
}

export function readDevtoolsHostConfig(
  configPath: string = defaultHostConfigPath(),
): DevtoolsHostConfig {
  return normalizeHostConfig(readRawHostConfigObject(configPath));
}

export function writeDevtoolsHostConfig(
  patch: Record<string, unknown>,
  configPath: string = defaultHostConfigPath(),
):
  | { readonly ok: true; readonly config: DevtoolsHostConfig }
  | { readonly ok: false; readonly error: string } {
  const existing = readRawHostConfigObject(configPath);
  const prepared = prepareMergedHostConfig(existing, patch);
  if (!prepared.ok) {
    return prepared;
  }

  try {
    const dir = NodePath.dirname(configPath);
    NodeFS.mkdirSync(dir, { recursive: true, mode: 0o755 });
    const tmpPath = NodePath.join(dir, `.host-config.json.tmp.${process.pid}.${Date.now()}`);
    NodeFS.writeFileSync(tmpPath, `${JSON.stringify(prepared.toPersist, null, 2)}\n`, {
      mode: 0o600,
    });
    NodeFS.renameSync(tmpPath, configPath);
    hostConfigReadCache.delete(configPath);
    return { ok: true, config: prepared.config };
  } catch (err) {
    return {
      ok: false,
      error: `Failed to write host-config.json: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function remainingFromUsageLimits(
  limits: ServerProviderUsageLimits | undefined,
  nowMs: number,
  modelId?: string,
): number | null {
  if (
    !limits ||
    limits.unavailable ||
    !Array.isArray(limits.windows) ||
    limits.windows.length === 0
  ) {
    return null;
  }
  const activeUsed: number[] = [];
  for (const w of limits.windows) {
    if (w.resetsAt) {
      const resetMs = Date.parse(w.resetsAt);
      if (Number.isFinite(resetMs) && resetMs <= nowMs) continue;
    }
    if (modelId && Array.isArray(w.modelIds) && w.modelIds.length > 0) {
      const target = modelId.toLowerCase();
      if (!w.modelIds.some((id: string) => id.toLowerCase() === target)) continue;
    }
    if (typeof w.usedPercent === "number" && Number.isFinite(w.usedPercent)) {
      activeUsed.push(w.usedPercent);
    }
  }
  if (activeUsed.length === 0) return null;
  return Math.max(0, Math.min(100, Math.round((100 - Math.max(...activeUsed)) * 10) / 10));
}

function collectUsageRemainingMap(
  options: {
    readonly providers?: ReadonlyArray<ServerProvider> | undefined;
    readonly limitSources?: ReadonlyArray<UsageLimitSourceSnapshot> | undefined;
    readonly nowMs?: number | undefined;
  } = {},
): Record<string, number | null> {
  const nowMs = options.nowMs ?? Date.now();
  const map: Record<string, number | null> = {};

  // Live T3 Code provider usageLimits.
  for (const prov of options.providers ?? []) {
    const key = normalizeProviderId(prov.instanceId);
    const rem = remainingFromUsageLimits(prov.usageLimits, nowMs);
    if (rem !== null) {
      map[key] = rem;
    }
    if (prov.driver === "antigravity" && prov.usageLimits && !prov.usageLimits.unavailable) {
      const geminiRem = remainingFromUsageLimits(prov.usageLimits, nowMs, "gemini-4-neon");
      if (geminiRem !== null) map["antigravity:gemini"] = geminiRem;
    }
  }

  // Overlay multi-account UsageLimitSources (e.g. Claude proxy hubs): take highest remaining account per driver.
  const sourceBestByDriver = new Map<string, number>();
  for (const src of options.limitSources ?? []) {
    for (const acc of src.accounts ?? []) {
      const rem = remainingFromUsageLimits(acc.usageLimits, nowMs);
      if (rem === null) continue;
      const key = normalizeProviderId(acc.driver);
      const prev = sourceBestByDriver.get(key);
      if (prev === undefined || rem > prev) {
        sourceBestByDriver.set(key, rem);
      }
    }
  }
  for (const [key, rem] of sourceBestByDriver.entries()) {
    map[key] = rem;
  }

  return map;
}

function remainingForSpec(
  spec: ReviewModelSpec,
  usageMap: Readonly<Record<string, number | null>>,
): number | null {
  if (spec.provider === "antigravity") {
    const ml = spec.model.toLowerCase();
    if (ml.startsWith("claude") || ml.startsWith("gpt")) {
      const bucket = usageMap["antigravity:claude+gpt"];
      if (bucket !== undefined && bucket !== null) return bucket;
    }
    const gemBucket = usageMap["antigravity:gemini"];
    if (gemBucket !== undefined && gemBucket !== null) return gemBucket;
  }
  const val = usageMap[spec.provider];
  return val === undefined ? null : val;
}

export function resolveReviewRolePlan(
  role: "playbook_challenge" | "ship_queue_review",
  config: DevtoolsHostConfig,
  options: {
    readonly providers?: ReadonlyArray<ServerProvider> | undefined;
    readonly limitSources?: ReadonlyArray<UsageLimitSourceSnapshot> | undefined;
    readonly availability?: Readonly<Record<string, boolean>> | undefined;
    readonly nowMs?: number | undefined;
  } = {},
): ResolvedRolePlan {
  const roleCfg = config[role];
  const threshold = roleCfg.min_remaining_pct;
  const usageMap = collectUsageRemainingMap(options);

  const availFromProviders: Record<string, boolean> = {};
  for (const prov of options.providers ?? []) {
    availFromProviders[normalizeProviderId(prov.instanceId)] = prov.enabled;
  }
  const hasExplicitAvail =
    options.availability !== undefined ||
    (options.providers !== undefined && options.providers.length > 0);
  const isAvailable = (providerId: string): boolean => {
    if (options.availability && providerId in options.availability) {
      return Boolean(options.availability[providerId]);
    }
    if (hasExplicitAvail && providerId in availFromProviders) {
      return Boolean(availFromProviders[providerId]);
    }
    return true;
  };

  const enrich = (
    spec: ReviewModelSpec,
    isDefault: boolean,
    order: number,
  ): ResolvedModelCandidate => {
    const available = isAvailable(spec.provider);
    const remainingPct = remainingForSpec(spec, usageMap);
    const healthy = available && (remainingPct === null || remainingPct >= threshold);
    return {
      ...spec,
      isDefault,
      order,
      available,
      remainingPct,
      healthy,
    };
  };

  const defaultCand = enrich(roleCfg.default, true, 0);
  const fallbackCands = roleCfg.fallbacks.map((fb, idx) => enrich(fb, false, idx + 1));

  const rankTier = (item: ResolvedModelCandidate): readonly [number, number, number] => {
    if (!item.available) return [3, 0, item.order];
    if (item.remainingPct !== null && item.remainingPct >= threshold) {
      return [0, -item.remainingPct, item.order];
    }
    if (item.remainingPct === null) return [1, 0, item.order];
    if (item.remainingPct > 0) return [2, -item.remainingPct, item.order];
    return [3, 0, item.order];
  };

  const rankedFallbacks = [...fallbackCands].toSorted((a, b) => {
    const [ta, ra, oa] = rankTier(a);
    const [tb, rb, ob] = rankTier(b);
    if (ta !== tb) return ta - tb;
    if (ra !== rb) return ra - rb;
    return oa - ob;
  });

  let candidates: ReadonlyArray<ResolvedModelCandidate>;
  let reason: string;
  if (defaultCand.healthy) {
    candidates = [defaultCand, ...rankedFallbacks];
    reason = "default_healthy";
  } else {
    const healthyFallbacks = rankedFallbacks.filter((fb) => fb.healthy);
    if (healthyFallbacks.length > 0) {
      candidates = [...rankedFallbacks, defaultCand];
      reason = !defaultCand.available
        ? "default_unavailable"
        : `default_below_threshold(${defaultCand.remainingPct}%<${threshold}%)`;
    } else {
      // Neither default nor any fallback clears threshold: rank default alongside fallbacks by remaining %.
      const rankedAll = [defaultCand, ...fallbackCands].toSorted((a, b) => {
        const [ta, ra, oa] = rankTier(a);
        const [tb, rb, ob] = rankTier(b);
        if (ta !== tb) return ta - tb;
        if (ra !== rb) return ra - rb;
        return oa - ob;
      });
      candidates = rankedAll;
      reason = rankedAll[0]?.isDefault
        ? "no_healthier_fallback"
        : !defaultCand.available
          ? "default_unavailable"
          : `default_below_threshold(${defaultCand.remainingPct}%<${threshold}%)`;
    }
  }

  const selected = candidates[0]!;
  return {
    role,
    minRemainingPct: threshold,
    selected,
    fallbackUsed: !selected.isDefault,
    reason,
    candidates,
    usageRemaining: usageMap,
  };
}
