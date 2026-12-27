import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  ANTIGRAVITY_POOL_RESET_EQUIVALENCE_MS,
  type AntigravityAccountLoadSnapshot,
  type RankedAntigravityPoolAccount,
  isAntigravityAccountPoolingEnabled,
  isAntigravityInstanceId,
  rankAntigravityPoolAccounts,
} from "@t3tools/shared/antigravityPool";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

const RECENT_ASSIGNMENT_WINDOW_MS = 2 * 60_000;
const MAX_RECENT_ASSIGNMENTS_PER_INSTANCE = 32;
const ROUTING_CACHE_TTL_MS = 5 * 60_000;
const MAX_ROUTING_CACHE_ENTRIES = 256;
const DEFAULT_QUOTA_COOLDOWN_MS = 15 * 60_000;
const MAX_QUOTA_COOLDOWN_MS = 7 * 24 * 60 * 60_000;
const MAX_COOLDOWN_ENTRIES = 64;
const MAX_TRACKED_INSTANCES = 64;
const MAX_ACTIVE_RUN_ENTRIES = 512;

export interface SelectAntigravityPoolAccountInput {
  readonly model?: string | null | undefined;
  readonly projectId?: ProjectId | null | undefined;
  readonly routingKey?: string | undefined;
  readonly excludeInstanceIds?: ReadonlySet<string> | undefined;
  readonly recordAssignment?: boolean | undefined;
  readonly requireAdvertisedModel?: boolean | undefined;
  readonly lowHeadroomPct?: number | undefined;
}

export interface ResolveStickyAntigravityAccountInput {
  readonly currentInstanceId: ProviderInstanceId;
  readonly model?: string | null | undefined;
  readonly projectId?: ProjectId | null | undefined;
  readonly routingKey?: string | undefined;
  readonly excludeInstanceIds?: ReadonlySet<string> | undefined;
  readonly recordAssignment?: boolean | undefined;
  readonly requireAdvertisedModel?: boolean | undefined;
  readonly lowHeadroomPct?: number | undefined;
  readonly hasActiveRun?: boolean | undefined;
}

function shouldSwitchStickyAntigravityAccount(
  current: RankedAntigravityPoolAccount,
  best: RankedAntigravityPoolAccount,
  equivalenceMs = ANTIGRAVITY_POOL_RESET_EQUIVALENCE_MS,
): boolean {
  if (best.provider.instanceId === current.provider.instanceId) return false;
  if (best.healthTier < current.healthTier) return true;
  if (best.healthTier > current.healthTier) return false;
  if (!Number.isFinite(best.soonestResetMs)) return false;
  if (!Number.isFinite(current.soonestResetMs)) return true;
  return best.soonestResetMs + equivalenceMs < current.soonestResetMs;
}

export interface AntigravityPoolRouterShape {
  readonly isPoolingEnabled: Effect.Effect<boolean>;
  readonly rankAccounts: (
    input?: Omit<SelectAntigravityPoolAccountInput, "routingKey" | "recordAssignment">,
  ) => Effect.Effect<ReadonlyArray<RankedAntigravityPoolAccount>>;
  readonly selectAccount: (
    input?: SelectAntigravityPoolAccountInput,
  ) => Effect.Effect<ProviderInstanceId | null>;
  readonly resolveStickyAccount: (
    input: ResolveStickyAntigravityAccountInput,
  ) => Effect.Effect<ProviderInstanceId>;
  readonly routeModelSelection: (input: {
    readonly modelSelection: ModelSelection;
    readonly projectId?: ProjectId | null | undefined;
    readonly routingKey?: string | undefined;
    readonly excludeInstanceIds?: ReadonlySet<string> | undefined;
    readonly recordAssignment?: boolean | undefined;
    readonly requireAdvertisedModel?: boolean | undefined;
  }) => Effect.Effect<ModelSelection>;
  readonly recordQuotaFailure: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly resetAt?: string | null | undefined;
  }) => Effect.Effect<void>;
  readonly nextCooldownExpiryMs: Effect.Effect<number | null>;
  readonly recordRunStarted: (
    instanceId: ProviderInstanceId,
    runId?: string,
  ) => Effect.Effect<void>;
  readonly recordRunEnded: (instanceId: ProviderInstanceId, runId?: string) => Effect.Effect<void>;
}

export class AntigravityPoolRouter extends Context.Service<
  AntigravityPoolRouter,
  AntigravityPoolRouterShape
>()("t3/provider/AntigravityPoolRouter") {}

interface CachedRoute {
  readonly instanceId: ProviderInstanceId;
  readonly expiresAtMs: number;
}

const make = Effect.gen(function* () {
  const settingsOpt = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const registryOpt = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const limitSourcesOpt = yield* Effect.serviceOption(UsageLimitSources.UsageLimitSources);

  const activeRunsByInstance = new Map<string, number>();
  const activeRunInstanceById = new Map<string, ProviderInstanceId>();
  const recentAssignmentsByInstance = new Map<string, number[]>();
  const lastAssignedAtByInstance = new Map<string, number>();
  const cooldownUntilByInstance = new Map<string, number>();
  const routingCache = new Map<string, CachedRoute>();

  const pruneState = (now: number, knownProviderIds?: ReadonlySet<string>) => {
    for (const [instanceId, timestamps] of recentAssignmentsByInstance) {
      if (knownProviderIds && knownProviderIds.size > 0 && !knownProviderIds.has(instanceId)) {
        recentAssignmentsByInstance.delete(instanceId);
        continue;
      }
      const kept = timestamps.filter((at) => now - at <= RECENT_ASSIGNMENT_WINDOW_MS);
      if (kept.length === 0) recentAssignmentsByInstance.delete(instanceId);
      else recentAssignmentsByInstance.set(instanceId, kept);
    }
    if (knownProviderIds && knownProviderIds.size > 0) {
      for (const instanceId of lastAssignedAtByInstance.keys()) {
        if (!knownProviderIds.has(instanceId)) lastAssignedAtByInstance.delete(instanceId);
      }
    }
    for (const [instanceId, until] of cooldownUntilByInstance) {
      if (
        until <= now ||
        (knownProviderIds && knownProviderIds.size > 0 && !knownProviderIds.has(instanceId))
      ) {
        cooldownUntilByInstance.delete(instanceId);
      }
    }
    for (const [key, entry] of routingCache) {
      if (entry.expiresAtMs <= now) routingCache.delete(key);
    }
  };

  const buildLoadSnapshot = (
    now: number,
    knownProviderIds: ReadonlySet<string>,
  ): Record<string, AntigravityAccountLoadSnapshot> => {
    pruneState(now, knownProviderIds);
    const out: Record<string, AntigravityAccountLoadSnapshot> = {};
    for (const id of knownProviderIds) {
      const active = activeRunsByInstance.get(id) ?? 0;
      const recent = recentAssignmentsByInstance.get(id)?.length ?? 0;
      const lastAssignedAtMs = lastAssignedAtByInstance.get(id) ?? 0;
      if (active > 0 || recent > 0 || lastAssignedAtMs > 0) {
        out[id] = {
          activeCount: Math.max(active, recent),
          lastAssignedAtMs,
        };
      }
    }
    return out;
  };

  const buildCooldownRecord = (now: number): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const [id, until] of cooldownUntilByInstance) {
      if (until > now) out[id] = until;
    }
    return out;
  };

  const loadSnapshot = Effect.gen(function* () {
    const settings = Option.isSome(settingsOpt)
      ? yield* settingsOpt.value.getSettings.pipe(Effect.orElseSucceed(() => undefined))
      : undefined;
    const providers = Option.isSome(registryOpt)
      ? yield* registryOpt.value.getProviders.pipe(Effect.orElseSucceed(() => []))
      : [];
    const limitSources = Option.isSome(limitSourcesOpt)
      ? yield* limitSourcesOpt.value.current.pipe(Effect.orElseSucceed(() => []))
      : [];
    const now = yield* Clock.currentTimeMillis;
    return { settings, providers, limitSources, now };
  });

  const isPoolingEnabled: AntigravityPoolRouterShape["isPoolingEnabled"] = Effect.gen(function* () {
    if (Option.isNone(settingsOpt)) return false;
    const settings = yield* settingsOpt.value.getSettings.pipe(Effect.orElseSucceed(() => null));
    return isAntigravityAccountPoolingEnabled(settings);
  });

  const rankAccounts: AntigravityPoolRouterShape["rankAccounts"] = Effect.fn(
    "AntigravityPoolRouter.rankAccounts",
  )(function* (input = {}) {
    const { settings, providers, limitSources, now } = yield* loadSnapshot;
    const knownProviderIds = new Set<string>(providers.map((provider) => provider.instanceId));
    const loadByInstance = buildLoadSnapshot(now, knownProviderIds);
    const cooldowns = buildCooldownRecord(now);
    return rankAntigravityPoolAccounts({
      providers,
      now,
      model: input.model,
      ...(settings ? { settings } : {}),
      projectId: input.projectId,
      usageLimitSources: limitSources,
      excludeInstanceIds: input.excludeInstanceIds,
      cooldownUntilByInstance: cooldowns,
      loadByInstance,
      lowHeadroomPct: input.lowHeadroomPct,
      requireAdvertisedModel: input.requireAdvertisedModel,
    });
  });

  const rememberRoute = (routingKey: string, instanceId: ProviderInstanceId, now: number) => {
    if (routingCache.size >= MAX_ROUTING_CACHE_ENTRIES && !routingCache.has(routingKey)) {
      const oldestKey = routingCache.keys().next().value;
      if (oldestKey !== undefined) routingCache.delete(oldestKey);
    }
    routingCache.set(routingKey, { instanceId, expiresAtMs: now + ROUTING_CACHE_TTL_MS });
  };

  const noteAssignment = (instanceId: ProviderInstanceId, now: number) => {
    lastAssignedAtByInstance.delete(instanceId);
    if (lastAssignedAtByInstance.size >= MAX_TRACKED_INSTANCES) {
      const oldest = lastAssignedAtByInstance.keys().next().value;
      if (oldest !== undefined) lastAssignedAtByInstance.delete(oldest);
    }
    lastAssignedAtByInstance.set(instanceId, now);
    const existing = recentAssignmentsByInstance.get(instanceId) ?? [];
    if (
      recentAssignmentsByInstance.size >= MAX_TRACKED_INSTANCES &&
      !recentAssignmentsByInstance.has(instanceId)
    ) {
      const oldest = recentAssignmentsByInstance.keys().next().value;
      if (oldest !== undefined) recentAssignmentsByInstance.delete(oldest);
    }
    const next = [...existing.filter((at) => now - at <= RECENT_ASSIGNMENT_WINDOW_MS), now].slice(
      -MAX_RECENT_ASSIGNMENTS_PER_INSTANCE,
    );
    recentAssignmentsByInstance.set(instanceId, next);
  };

  const selectAccount: AntigravityPoolRouterShape["selectAccount"] = Effect.fn(
    "AntigravityPoolRouter.selectAccount",
  )(function* (input = {}) {
    const { settings, providers, limitSources, now } = yield* loadSnapshot;
    const knownProviderIds = new Set<string>(providers.map((provider) => provider.instanceId));
    const loadByInstance = buildLoadSnapshot(now, knownProviderIds);
    const cooldowns = buildCooldownRecord(now);
    const ranked = rankAntigravityPoolAccounts({
      providers,
      now,
      model: input.model,
      ...(settings ? { settings } : {}),
      projectId: input.projectId,
      usageLimitSources: limitSources,
      excludeInstanceIds: input.excludeInstanceIds,
      cooldownUntilByInstance: cooldowns,
      loadByInstance,
      lowHeadroomPct: input.lowHeadroomPct,
      requireAdvertisedModel: input.requireAdvertisedModel,
    });

    if (input.routingKey) {
      const cached = routingCache.get(input.routingKey);
      if (
        cached &&
        cached.expiresAtMs > now &&
        ranked.some((candidate) => candidate.provider.instanceId === cached.instanceId)
      ) {
        return cached.instanceId;
      }
    }

    const chosen = ranked[0]?.provider.instanceId ?? null;
    if (chosen === null) return null;
    if (input.recordAssignment !== false) {
      noteAssignment(chosen, now);
    }
    if (input.routingKey) {
      rememberRoute(input.routingKey, chosen, now);
    }
    return chosen;
  });

  const resolveStickyAccount: AntigravityPoolRouterShape["resolveStickyAccount"] = Effect.fn(
    "AntigravityPoolRouter.resolveStickyAccount",
  )(function* (input) {
    const { settings, providers, limitSources, now } = yield* loadSnapshot;
    if (!isAntigravityAccountPoolingEnabled(settings)) return input.currentInstanceId;
    if (!isAntigravityInstanceId(providers, input.currentInstanceId)) {
      return input.currentInstanceId;
    }
    const knownProviderIds = new Set<string>(providers.map((provider) => provider.instanceId));
    const loadByInstance = buildLoadSnapshot(now, knownProviderIds);
    const cooldowns = buildCooldownRecord(now);
    const ranked = rankAntigravityPoolAccounts({
      providers,
      now,
      model: input.model,
      ...(settings ? { settings } : {}),
      projectId: input.projectId,
      usageLimitSources: limitSources,
      excludeInstanceIds: input.excludeInstanceIds,
      cooldownUntilByInstance: cooldowns,
      loadByInstance,
      lowHeadroomPct: input.lowHeadroomPct,
      requireAdvertisedModel: input.requireAdvertisedModel,
    });
    if (input.routingKey) {
      const cached = routingCache.get(input.routingKey);
      if (
        cached &&
        cached.expiresAtMs > now &&
        ranked.some((candidate) => candidate.provider.instanceId === cached.instanceId)
      ) {
        return cached.instanceId;
      }
    }
    const current = ranked.find(
      (candidate) => candidate.provider.instanceId === input.currentInstanceId,
    );
    const best = ranked[0] ?? null;
    if (best === null) return input.currentInstanceId;
    const chosen =
      current === undefined ||
      (!input.hasActiveRun && shouldSwitchStickyAntigravityAccount(current, best))
        ? best.provider.instanceId
        : input.currentInstanceId;
    if (chosen !== input.currentInstanceId && input.recordAssignment !== false) {
      noteAssignment(chosen, now);
    }
    if (input.routingKey) {
      rememberRoute(input.routingKey, chosen, now);
    }
    return chosen;
  });

  const routeModelSelection: AntigravityPoolRouterShape["routeModelSelection"] = Effect.fn(
    "AntigravityPoolRouter.routeModelSelection",
  )(function* (input) {
    const { settings, providers } = yield* loadSnapshot;
    if (!isAntigravityAccountPoolingEnabled(settings)) return input.modelSelection;
    if (!isAntigravityInstanceId(providers, input.modelSelection.instanceId)) {
      return input.modelSelection;
    }
    const chosen = yield* selectAccount({
      model: input.modelSelection.model,
      projectId: input.projectId,
      routingKey: input.routingKey,
      excludeInstanceIds: input.excludeInstanceIds,
      recordAssignment: input.recordAssignment,
      requireAdvertisedModel: input.requireAdvertisedModel,
    });
    if (chosen === null || chosen === input.modelSelection.instanceId) {
      return input.modelSelection;
    }
    return { ...input.modelSelection, instanceId: chosen };
  });

  const recordQuotaFailure: AntigravityPoolRouterShape["recordQuotaFailure"] = Effect.fn(
    "AntigravityPoolRouter.recordQuotaFailure",
  )(function* (input) {
    const now = yield* Clock.currentTimeMillis;
    const parsedReset = input.resetAt ? Date.parse(input.resetAt) : Number.NaN;
    const until =
      Number.isFinite(parsedReset) && parsedReset > now
        ? Math.min(parsedReset, now + MAX_QUOTA_COOLDOWN_MS)
        : now + DEFAULT_QUOTA_COOLDOWN_MS;
    const previous = cooldownUntilByInstance.get(input.instanceId) ?? 0;
    if (
      cooldownUntilByInstance.size >= MAX_COOLDOWN_ENTRIES &&
      !cooldownUntilByInstance.has(input.instanceId)
    ) {
      const oldestKey = cooldownUntilByInstance.keys().next().value;
      if (oldestKey !== undefined) cooldownUntilByInstance.delete(oldestKey);
    }
    cooldownUntilByInstance.set(input.instanceId, Math.max(previous, until));
  });

  const nextCooldownExpiryMs: AntigravityPoolRouterShape["nextCooldownExpiryMs"] = Effect.gen(
    function* () {
      const now = yield* Clock.currentTimeMillis;
      pruneState(now);
      let earliest = Number.POSITIVE_INFINITY;
      for (const until of cooldownUntilByInstance.values()) {
        if (until > now && until < earliest) earliest = until;
      }
      return Number.isFinite(earliest) ? earliest : null;
    },
  );

  const incrementActiveCount = (instanceId: string) => {
    activeRunsByInstance.set(instanceId, (activeRunsByInstance.get(instanceId) ?? 0) + 1);
  };

  const decrementActiveCount = (instanceId: string) => {
    const next = (activeRunsByInstance.get(instanceId) ?? 0) - 1;
    if (next <= 0) activeRunsByInstance.delete(instanceId);
    else activeRunsByInstance.set(instanceId, next);
  };

  const recordRunStarted: AntigravityPoolRouterShape["recordRunStarted"] = (instanceId, runId) =>
    Effect.sync(() => {
      if (runId !== undefined) {
        const previous = activeRunInstanceById.get(runId);
        if (previous === instanceId) return;
        if (previous !== undefined) {
          decrementActiveCount(previous);
        } else if (activeRunInstanceById.size >= MAX_ACTIVE_RUN_ENTRIES) {
          const oldest = activeRunInstanceById.entries().next().value;
          if (oldest !== undefined) {
            activeRunInstanceById.delete(oldest[0]);
            decrementActiveCount(oldest[1]);
          }
        }
        activeRunInstanceById.set(runId, instanceId);
      }
      incrementActiveCount(instanceId);
    });

  const recordRunEnded: AntigravityPoolRouterShape["recordRunEnded"] = (instanceId, runId) =>
    Effect.sync(() => {
      if (runId !== undefined) {
        const recorded = activeRunInstanceById.get(runId);
        if (recorded === undefined) return;
        activeRunInstanceById.delete(runId);
        decrementActiveCount(recorded);
        return;
      }
      decrementActiveCount(instanceId);
    });

  return AntigravityPoolRouter.of({
    isPoolingEnabled,
    rankAccounts,
    selectAccount,
    resolveStickyAccount,
    routeModelSelection,
    recordQuotaFailure,
    nextCooldownExpiryMs,
    recordRunStarted,
    recordRunEnded,
  });
});

export const layer = Layer.effect(AntigravityPoolRouter, make);
