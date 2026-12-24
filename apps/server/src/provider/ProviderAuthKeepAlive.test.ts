import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { expect, it } from "@effect/vitest";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderAuthKeepAlive from "./ProviderAuthKeepAlive.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

function makeProvider(
  overrides: Partial<ServerProvider> & {
    readonly instanceId: ProviderInstanceId;
    readonly driverKind?: ProviderDriverKind;
  },
): ServerProvider {
  const driverKind = overrides.driverKind ?? ProviderDriverKind.make("codex");
  return {
    driver: driverKind,
    driverKind,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

function makeRegistryStub(
  providers: ReadonlyArray<ServerProvider>,
  overrides: Partial<ProviderRegistry.ProviderRegistry["Service"]>,
): ProviderRegistry.ProviderRegistry["Service"] {
  return ProviderRegistry.ProviderRegistry.of({
    preloadAdapter: () => Effect.void,
    getProviders: Effect.succeed(providers),
    refresh: () => Effect.succeed(providers),
    refreshInstance: () => Effect.succeed(providers),
    reloadSecretsAndRefresh: () => Effect.succeed(providers),
    rebuildMissingAndRefresh: Effect.succeed(providers),
    applySecretAndRefresh: () => Effect.succeed(providers),
    prepareUpdate: () => Effect.void,
    refreshAfterUpdate: () => Effect.succeed(providers),
    refreshWorkspaceSnapshot: () => Effect.succeed(providers),
    rescanWorkspace: () => Effect.void,
    runtimeModeLimits: () => Effect.succeed([]),
    invalidateModelCaches: () => Effect.void,
    refreshModelCatalog: Effect.void,
    refreshUsageLimits: () => Effect.void,
    getProviderMaintenanceCapabilitiesForInstance: (_instanceId, provider) =>
      Effect.succeed(
        makeManualOnlyProviderMaintenanceCapabilities({ provider, packageName: null }),
      ),
    setProviderMaintenanceActionState: () => Effect.succeed(providers),
    streamChanges: Stream.empty,
    ...overrides,
  });
}

it.effect("skips keep-alive probes when no enabled installed active providers exist", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const usageCalls = yield* Ref.make(0);
      const instanceCalls = yield* Ref.make<Array<ProviderInstanceId>>([]);
      const providers: ReadonlyArray<ServerProvider> = [
        makeProvider({
          instanceId: ProviderInstanceId.make("codex"),
          auth: { status: "unauthenticated" },
        }),
        makeProvider({
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driverKind: ProviderDriverKind.make("claudeAgent"),
          enabled: false,
        }),
        makeProvider({
          instanceId: ProviderInstanceId.make("antigravity"),
          driverKind: ProviderDriverKind.make("antigravity"),
          installed: false,
        }),
      ];

      const stub = makeRegistryStub(providers, {
        refreshUsageLimits: () => Ref.update(usageCalls, (n) => n + 1),
        refreshInstance: (instanceId) =>
          Ref.update(instanceCalls, (ids) => [...ids, instanceId]).pipe(Effect.as(providers)),
      });

      const ctx = yield* ProviderAuthKeepAlive.makeLayer({ interval: "1 hour" }).pipe(
        Layer.provide(Layer.succeed(ProviderRegistry.ProviderRegistry, stub)),
        Layer.build,
      );
      const keepAlive = Context.get(ctx, ProviderAuthKeepAlive.ProviderAuthKeepAlive);

      yield* keepAlive.runOnce;
      expect(yield* Ref.get(usageCalls)).toBe(0);
      expect(yield* Ref.get(instanceCalls)).toEqual([]);
    }),
  ),
);

it.effect("refreshes usage-backed providers and managed ChatGPT OAuth instances on schedule", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const usageFreshFlags = yield* Ref.make<Array<boolean | undefined>>([]);
      const refreshedInstances = yield* Ref.make<Array<ProviderInstanceId>>([]);
      const managedId = ProviderInstanceId.make("codex_managed");
      const providers: ReadonlyArray<ServerProvider> = [
        makeProvider({
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driverKind: ProviderDriverKind.make("claudeAgent"),
          auth: { status: "authenticated" },
        }),
        makeProvider({
          instanceId: ProviderInstanceId.make("acpRegistry_glm_agent"),
          driverKind: ProviderDriverKind.make("acpRegistry"),
          auth: { status: "unknown" },
        }),
        makeProvider({
          instanceId: managedId,
          driverKind: ProviderDriverKind.make("codex"),
          auth: { status: "authenticated", subscriptionSharing: true },
        }),
      ];

      const stub = makeRegistryStub(providers, {
        refreshUsageLimits: (_instanceId, options) =>
          Ref.update(usageFreshFlags, (flags) => [...flags, options?.fresh]),
        refreshInstance: (instanceId) =>
          Ref.update(refreshedInstances, (ids) => [...ids, instanceId]).pipe(Effect.as(providers)),
      });

      yield* ProviderAuthKeepAlive.makeLayer({ interval: "1 hour" }).pipe(
        Layer.provide(Layer.succeed(ProviderRegistry.ProviderRegistry, stub)),
        Layer.build,
      );

      expect(yield* Ref.get(usageFreshFlags)).toEqual([]);
      expect(yield* Ref.get(refreshedInstances)).toEqual([]);

      yield* TestClock.adjust("1 hour");
      expect(yield* Ref.get(usageFreshFlags)).toEqual([false]);
      expect(yield* Ref.get(refreshedInstances)).toEqual([managedId]);

      yield* TestClock.adjust("1 hour");
      expect(yield* Ref.get(usageFreshFlags)).toEqual([false, false]);
      expect(yield* Ref.get(refreshedInstances)).toEqual([managedId, managedId]);
    }),
  ),
);

it.effect("isolates refresh failures and enforces cycle timeout without stopping the loop", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const attempts = yield* Ref.make(0);
      const managedId = ProviderInstanceId.make("codex_managed");
      const managedCalls = yield* Ref.make(0);
      const providers: ReadonlyArray<ServerProvider> = [
        makeProvider({
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driverKind: ProviderDriverKind.make("claudeAgent"),
        }),
        makeProvider({
          instanceId: managedId,
          auth: { status: "authenticated", subscriptionSharing: true },
        }),
      ];

      const stub = makeRegistryStub(providers, {
        refreshUsageLimits: () =>
          Ref.updateAndGet(attempts, (n) => n + 1).pipe(
            Effect.flatMap((count) =>
              count === 1
                ? Effect.die(new Error("transient probe defect"))
                : count === 2
                  ? Effect.never
                  : Effect.void,
            ),
          ),
        refreshInstance: () => Ref.update(managedCalls, (n) => n + 1).pipe(Effect.as(providers)),
      });

      yield* ProviderAuthKeepAlive.makeLayer({
        interval: "30 minutes",
        cycleTimeout: "5 seconds",
      }).pipe(Layer.provide(Layer.succeed(ProviderRegistry.ProviderRegistry, stub)), Layer.build);

      yield* TestClock.adjust("30 minutes");
      expect(yield* Ref.get(attempts)).toBe(1);
      expect(yield* Ref.get(managedCalls)).toBe(1);

      yield* TestClock.adjust("30 minutes");
      expect(yield* Ref.get(attempts)).toBe(2);
      expect(yield* Ref.get(managedCalls)).toBe(2);
      yield* TestClock.adjust("5 seconds");

      yield* TestClock.adjust("30 minutes");
      expect(yield* Ref.get(attempts)).toBe(3);
      expect(yield* Ref.get(managedCalls)).toBe(3);
    }),
  ),
);
