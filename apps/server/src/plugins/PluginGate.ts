import type { PluginId } from "@t3tools/contracts/plugins";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { jsonResponse } from "../devtools/DevtoolsHttpContext.ts";
import * as ServerSettingsSvc from "../serverSettings.ts";

export type DevtoolsRouteOwner = PluginId | "core";

export interface DevtoolsRouteOwnerEntry {
  readonly owner: DevtoolsRouteOwner;
  readonly prefix: string;
}

/**
 * Exhaustive ownership table for every route mounted under `/api/devtools/*`.
 * Routes owned by a disabled plugin return `404 { code: "plugin_disabled" }`.
 */
export const DEVTOOLS_ROUTE_OWNERS: ReadonlyArray<DevtoolsRouteOwnerEntry> = [
  { owner: "cerno", prefix: "/stats/cerno" },
  { owner: "playbook", prefix: "/playbook" },
  { owner: "playbook", prefix: "/review-stats" },
  { owner: "playbook", prefix: "/review-threads" },
  { owner: "shipQueue", prefix: "/ship-queue" },
  { owner: "shipQueue", prefix: "/reaper/worktree-sweep" },
  { owner: "shipQueue", prefix: "/reaper/worktree-sweep-dry-run" },
  { owner: "mrp", prefix: "/mrp" },
  // Grant listing and revocation also govern active 24h secret/password grants that outlive the guard broker.
  { owner: "core", prefix: "/guards/grants" },
  { owner: "hostGuards", prefix: "/guards" },
  { owner: "core", prefix: "/capabilities" },
  { owner: "core", prefix: "/config" },
  { owner: "core", prefix: "/devdeck" },
  { owner: "core", prefix: "/events" },
  { owner: "core", prefix: "/fleet" },
  { owner: "core", prefix: "/host-state" },
  { owner: "core", prefix: "/jobs" },
  { owner: "core", prefix: "/reaper" },
  { owner: "core", prefix: "/storage" },
];

function matchesRoutePrefix(subPath: string, prefix: string): boolean {
  return subPath === prefix || subPath.startsWith(`${prefix}/`);
}

export function resolveDevtoolsRouteOwner(subPath: string): DevtoolsRouteOwner | null {
  let best: DevtoolsRouteOwnerEntry | null = null;
  for (const entry of DEVTOOLS_ROUTE_OWNERS) {
    if (!matchesRoutePrefix(subPath, entry.prefix)) continue;
    if (best === null || entry.prefix.length > best.prefix.length) {
      best = entry;
    }
  }
  return best?.owner ?? null;
}

function isServerPluginEnabled(
  settings: Pick<ServerSettings, "plugins"> | undefined,
  plugin: PluginId,
): boolean {
  return settings?.plugins?.[plugin]?.enabled !== false;
}

export function disabledPluginForDevtoolsRoute(
  subPath: string,
  settings: Pick<ServerSettings, "plugins"> | undefined,
): PluginId | null {
  const owner = resolveDevtoolsRouteOwner(subPath);
  if (owner === null || owner === "core") return null;
  return isServerPluginEnabled(settings, owner) ? null : owner;
}

export function pluginDisabledResponse(plugin: PluginId) {
  return jsonResponse(
    {
      ok: false,
      code: "plugin_disabled",
      plugin,
      error: `Plugin "${plugin}" is disabled on this environment`,
    },
    404,
  );
}

/** Reads current server settings (if mounted) and returns a 404 plugin_disabled response when the route's owning plugin is off. Fails closed if settings cannot be read. */
export const checkDevtoolsPluginRoute = Effect.fn("PluginGate.checkDevtoolsPluginRoute")(function* (
  subPath: string,
) {
  const owner = resolveDevtoolsRouteOwner(subPath);
  if (owner === null || owner === "core") return null;
  const settingsOpt = yield* Effect.serviceOption(ServerSettingsSvc.ServerSettingsService);
  if (Option.isNone(settingsOpt)) return null;
  const settings = yield* settingsOpt.value.getSettings.pipe(Effect.option);
  if (Option.isNone(settings)) return pluginDisabledResponse(owner);
  const disabled = disabledPluginForDevtoolsRoute(subPath, settings.value);
  return disabled !== null ? pluginDisabledResponse(disabled) : null;
});

/** Reads live enabled flags for `hostGuards` and `shipQueue` (fails closed if settings cannot be read). */
export const readApprovalPluginFlags = Effect.fn("PluginGate.readApprovalPluginFlags")(
  function* () {
    const settingsOpt = yield* Effect.serviceOption(ServerSettingsSvc.ServerSettingsService);
    if (Option.isNone(settingsOpt)) {
      return { hostGuards: true, shipQueue: true } as const;
    }
    const settings = yield* settingsOpt.value.getSettings.pipe(Effect.option);
    if (Option.isNone(settings)) {
      return { hostGuards: false, shipQueue: false } as const;
    }
    return {
      hostGuards: isServerPluginEnabled(settings.value, "hostGuards"),
      shipQueue: isServerPluginEnabled(settings.value, "shipQueue"),
    } as const;
  },
);

/** Drops mux topics owned by disabled plugins so mixed streams stay up for remaining topics. Fails closed if settings cannot be read. */
export const filterEnabledMuxTopics = Effect.fn("PluginGate.filterEnabledMuxTopics")(function* <
  T extends string,
>(topics: ReadonlySet<T>): Effect.fn.Return<Set<T>, never, never> {
  const next = new Set(topics);
  if (!next.has("guards" as T) && !next.has("ship-queue" as T)) return next;
  const settingsOpt = yield* Effect.serviceOption(ServerSettingsSvc.ServerSettingsService);
  if (Option.isNone(settingsOpt)) return next;
  const settings = yield* settingsOpt.value.getSettings.pipe(Effect.option);
  if (Option.isNone(settings)) {
    next.delete("guards" as T);
    next.delete("ship-queue" as T);
    return next;
  }
  if (!isServerPluginEnabled(settings.value, "hostGuards")) {
    next.delete("guards" as T);
  }
  if (!isServerPluginEnabled(settings.value, "shipQueue")) {
    next.delete("ship-queue" as T);
  }
  return next;
});

/**
 * Runs `work` inside a managed child scope whenever `select(settings)` is true.
 * Transitions to false close the child scope; transitions back to true open a
 * fresh child scope. When `ServerSettingsService` is absent (minimal unit tests),
 * runs `work` once in the caller's scope.
 */
export const whileEnabled = Effect.fn("PluginGate.whileEnabled")(function* <R>(
  select: (settings: ServerSettings) => boolean,
  work: Effect.Effect<void, never, Scope.Scope | R>,
) {
  const settingsOpt = yield* Effect.serviceOption(ServerSettingsSvc.ServerSettingsService);
  if (Option.isNone(settingsOpt)) {
    yield* work;
    return;
  }
  const settingsSvc = settingsOpt.value;
  const activeScopeRef = yield* Ref.make<Scope.Closeable | null>(null);
  const currentEnabledRef = yield* Ref.make<boolean | null>(null);
  const transitionLock = yield* Semaphore.make(1);

  const applyEnabled = (next: boolean) =>
    transitionLock.withPermit(
      Effect.gen(function* () {
        const prev = yield* Ref.get(currentEnabledRef);
        if (prev === next) return;
        yield* Ref.set(currentEnabledRef, next);
        const existing = yield* Ref.get(activeScopeRef);
        if (existing !== null) {
          yield* Ref.set(activeScopeRef, null);
          yield* Scope.close(existing, Exit.void);
        }
        if (next) {
          const childScope = yield* Scope.make();
          yield* Ref.set(activeScopeRef, childScope);
          yield* work.pipe(Effect.provideService(Scope.Scope, childScope));
        }
      }),
    );

  // Subscribe before reading initial settings so no transition between read and subscribe is lost.
  const changes = yield* settingsSvc.subscribeChanges;
  const initial = yield* settingsSvc.getSettings.pipe(Effect.option);
  yield* applyEnabled(Option.isSome(initial) ? select(initial.value) : false);

  const fiber = yield* Stream.runForEach(changes, (nextSettings) =>
    applyEnabled(select(nextSettings)),
  ).pipe(Effect.forkScoped);

  yield* Effect.addFinalizer(() =>
    Fiber.interrupt(fiber).pipe(
      Effect.andThen(
        transitionLock.withPermit(
          Effect.gen(function* () {
            const existing = yield* Ref.get(activeScopeRef);
            yield* Ref.set(activeScopeRef, null);
            if (existing !== null) {
              yield* Scope.close(existing, Exit.void);
            }
          }),
        ),
      ),
    ),
  );
});

/**
 * Invokes `onChange` with the initial boolean value and every deduplicated transition.
 * When `ServerSettingsService` is absent, invokes `onChange(true)` once.
 */
export const observePluginFlag = Effect.fn("PluginGate.observePluginFlag")(function* (
  select: (settings: ServerSettings) => boolean,
  onChange: (enabled: boolean) => void,
) {
  const settingsOpt = yield* Effect.serviceOption(ServerSettingsSvc.ServerSettingsService);
  if (Option.isNone(settingsOpt)) {
    onChange(true);
    return;
  }
  const settingsSvc = settingsOpt.value;
  const changes = yield* settingsSvc.subscribeChanges;
  const initial = yield* settingsSvc.getSettings.pipe(Effect.option);
  let last = Option.isSome(initial) ? select(initial.value) : false;
  onChange(last);

  yield* Stream.runForEach(changes, (nextSettings) =>
    Effect.sync(() => {
      const next = select(nextSettings);
      if (next !== last) {
        last = next;
        onChange(next);
      }
    }),
  ).pipe(Effect.forkScoped);
});

/**
 * Runs `broker.start(platform)` while the `hostGuards` plugin is enabled, stopping on disable.
 * When `beforeStart` is provided, it completes before each `broker.start` (initial startup and
 * every re-enable) so merges that happened while the broker was stopped revoke stale grants first.
 */
export const startPluginGatedBroker = Effect.fn("PluginGate.startPluginGatedBroker")(function* (
  broker: {
    readonly start: (platform: NodeJS.Platform) => Promise<void>;
    readonly stop: () => Promise<void>;
  },
  platform: NodeJS.Platform,
  beforeStart?: () => Promise<unknown>,
) {
  yield* whileEnabled(
    (s) => s.plugins.hostGuards.enabled,
    Effect.gen(function* () {
      if (beforeStart) {
        yield* Effect.tryPromise({
          try: beforeStart,
          catch: (err) => String(err),
        }).pipe(
          Effect.catch((err) =>
            Effect.logWarning(`Devtools GuardGrantBroker pre-start reconciliation failed: ${err}`),
          ),
        );
      }
      yield* Effect.tryPromise({
        try: () => broker.start(platform),
        catch: (err) => String(err),
      }).pipe(
        Effect.catch((err) =>
          Effect.logWarning(`Devtools GuardGrantBroker failed to start: ${err}`),
        ),
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => broker.stop()));
    }),
  );
});

export interface PluginStreamAbortGate {
  readonly getSignal: () => AbortSignal;
  readonly combineSignal: (outer: AbortSignal) => AbortSignal;
  readonly isEnabled: () => boolean;
  readonly subscribeEnabled: (listener: (enabled: boolean) => void) => () => void;
}

function createStreamAbortGateHandle() {
  let controller = new AbortController();
  let enabledState = true;
  const listeners = new Set<(enabled: boolean) => void>();
  return {
    setEnabled(enabled: boolean) {
      const changed = enabledState !== enabled;
      enabledState = enabled;
      if (!enabled) {
        if (!controller.signal.aborted) controller.abort();
      } else if (controller.signal.aborted) {
        controller = new AbortController();
      }
      if (changed) {
        for (const listener of Array.from(listeners)) {
          listener(enabled);
        }
      }
    },
    abort() {
      enabledState = false;
      listeners.clear();
      if (!controller.signal.aborted) controller.abort();
    },
    gate: {
      getSignal: () => controller.signal,
      combineSignal: (outer: AbortSignal) => AbortSignal.any([outer, controller.signal]),
      isEnabled: () => enabledState,
      subscribeEnabled: (listener: (enabled: boolean) => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    } satisfies PluginStreamAbortGate,
  };
}

/**
 * Tracks a plugin's live enabled state with a per-enable AbortController so open SSE
 * streams for that plugin abort immediately when the plugin is disabled, while new
 * connections succeed after re-enabling.
 */
export const makePluginStreamAbortGate = Effect.fn("PluginGate.makePluginStreamAbortGate")(
  function* (select: (settings: ServerSettings) => boolean) {
    const handle = createStreamAbortGateHandle();
    yield* observePluginFlag(select, (enabled) => {
      handle.setEnabled(enabled);
    });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        handle.abort();
      }),
    );
    return handle.gate;
  },
);
