import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";

import * as ProviderRegistry from "./ProviderRegistry.ts";

const DEFAULT_KEEP_ALIVE_INTERVAL = Duration.hours(4);
const KEEP_ALIVE_CYCLE_TIMEOUT = Duration.minutes(2);
const MANAGED_REFRESH_CONCURRENCY = 2;

export interface ProviderAuthKeepAliveOptions {
  readonly interval?: Duration.Input;
  readonly cycleTimeout?: Duration.Input;
}

export class ProviderAuthKeepAlive extends Context.Service<
  ProviderAuthKeepAlive,
  {
    readonly runOnce: Effect.Effect<void>;
  }
>()("t3/provider/ProviderAuthKeepAlive") {}

export const makeLayer = (options?: ProviderAuthKeepAliveOptions) =>
  Layer.effect(
    ProviderAuthKeepAlive,
    Effect.gen(function* () {
      const registry = yield* ProviderRegistry.ProviderRegistry;
      const interval = Duration.fromInputUnsafe(options?.interval ?? DEFAULT_KEEP_ALIVE_INTERVAL);
      const cycleTimeout = Duration.fromInputUnsafe(
        options?.cycleTimeout ?? KEEP_ALIVE_CYCLE_TIMEOUT,
      );

      const runOnce = Effect.fn("ProviderAuthKeepAlive.runOnce")(function* () {
        const providers = yield* registry.getProviders.pipe(Effect.orElseSucceed(() => []));
        const active = providers.filter(
          (provider) =>
            provider.enabled && provider.installed && provider.auth.status !== "unauthenticated",
        );
        if (active.length === 0) return;

        const hasUsageProbeTargets = active.some(
          (provider) => provider.auth.subscriptionSharing !== true,
        );
        const usagePhase = hasUsageProbeTargets
          ? registry.refreshUsageLimits(undefined, { fresh: false }).pipe(
              Effect.timeoutOption(cycleTimeout),
              Effect.tap((outcome) =>
                outcome._tag === "None"
                  ? Effect.logWarning("Provider auth keep-alive usage refresh timed out")
                  : Effect.void,
              ),
              Effect.catchCause((cause) =>
                Effect.logDebug("Provider auth keep-alive usage refresh failed", { cause }),
              ),
              Effect.asVoid,
            )
          : Effect.void;

        const managedOAuth = active.filter(
          (provider) =>
            provider.auth.status === "authenticated" && provider.auth.subscriptionSharing === true,
        );
        const managedPhase =
          managedOAuth.length > 0
            ? Effect.forEach(
                managedOAuth,
                (provider) =>
                  registry.refreshInstance(provider.instanceId).pipe(
                    Effect.catchCause((cause) =>
                      Effect.logDebug("Provider auth keep-alive managed refresh failed", {
                        instanceId: provider.instanceId,
                        cause,
                      }),
                    ),
                  ),
                { concurrency: MANAGED_REFRESH_CONCURRENCY, discard: true },
              ).pipe(
                Effect.timeoutOption(cycleTimeout),
                Effect.tap((outcome) =>
                  outcome._tag === "None"
                    ? Effect.logWarning("Provider auth keep-alive managed refresh timed out")
                    : Effect.void,
                ),
                Effect.asVoid,
              )
            : Effect.void;

        yield* Effect.all([usagePhase, managedPhase], { concurrency: 2, discard: true });
      });

      const boundedRun = runOnce().pipe(
        Effect.catchCause((cause) =>
          Effect.logDebug("Provider auth keep-alive cycle failed", { cause }),
        ),
      );

      yield* boundedRun.pipe(
        Effect.repeat(Schedule.spaced(interval)),
        Effect.delay(interval),
        Effect.forkScoped,
      );

      return ProviderAuthKeepAlive.of({ runOnce: boundedRun });
    }),
  );

export const layer = makeLayer();
