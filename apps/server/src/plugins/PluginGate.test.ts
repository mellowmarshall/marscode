import {
  DEFAULT_SERVER_SETTINGS,
  ServerSettingsError,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "@effect/vitest";

import * as ServerSettingsSvc from "../serverSettings.ts";
import {
  checkDevtoolsPluginRoute,
  DEVTOOLS_ROUTE_OWNERS,
  disabledPluginForDevtoolsRoute,
  filterEnabledMuxTopics,
  makePluginStreamAbortGate,
  observePluginFlag,
  resolveDevtoolsRouteOwner,
  startPluginGatedBroker,
  whileEnabled,
} from "./PluginGate.ts";

const ALL_KNOWN_DEVTOOLS_ROUTES = [
  "/capabilities",
  "/config",
  "/config/fleet",
  "/config/resolved",
  "/devdeck/events",
  "/devdeck/snapshot",
  "/events",
  "/fleet/self",
  "/guards/audit",
  "/guards/exceptions",
  "/guards/grants",
  "/guards/grants/g-1/revoke",
  "/guards/modal-stats",
  "/host-state",
  "/host-state/sync",
  "/jobs",
  "/jobs/events",
  "/jobs/cerno:1/cancel",
  "/jobs/cerno:1",
  "/mrp/events",
  "/mrp/runs",
  "/mrp/runs/run-abc/metrics",
  "/playbook/challenge",
  "/playbook/declaration",
  "/playbook/run",
  "/reaper/cargo-dry-run",
  "/reaper/policy",
  "/reaper/proposals",
  "/reaper/proposals/decide",
  "/reaper/run",
  "/reaper/status",
  "/reaper/worktree-sweep",
  "/reaper/worktree-sweep-dry-run",
  "/review-stats",
  "/review-threads/verify",
  "/ship-queue/events",
  "/ship-queue/jobs/42/cancel",
  "/ship-queue/status",
  "/stats/cerno",
  "/storage/manifest",
  "/storage/review",
  "/storage/scan",
  "/storage/scan/refresh",
] as const;

function makeMockSettingsService(initial: ServerSettings) {
  return Effect.gen(function* () {
    const ref = yield* Ref.make(initial);
    const pubsub = yield* PubSub.unbounded<ServerSettings>();
    const svc: Pick<
      ServerSettingsSvc.ServerSettingsService["Service"],
      "getSettings" | "subscribeChanges"
    > = {
      getSettings: Ref.get(ref),
      subscribeChanges: Effect.map(PubSub.subscribe(pubsub), Stream.fromSubscription),
    };
    const update = (next: ServerSettings) =>
      Ref.set(ref, next).pipe(Effect.andThen(PubSub.publish(pubsub, next)));
    return {
      service: svc as ServerSettingsSvc.ServerSettingsService["Service"],
      update,
    };
  });
}

describe("PluginGate", () => {
  it("covers every mounted /api/devtools/* route in DEVTOOLS_ROUTE_OWNERS", () => {
    expect(DEVTOOLS_ROUTE_OWNERS.length).toBeGreaterThan(0);
    for (const route of ALL_KNOWN_DEVTOOLS_ROUTES) {
      expect(resolveDevtoolsRouteOwner(route), `unowned route: ${route}`).not.toBeNull();
    }
    expect(resolveDevtoolsRouteOwner("/stats/cerno")).toBe("cerno");
    expect(resolveDevtoolsRouteOwner("/playbook/run")).toBe("playbook");
    expect(resolveDevtoolsRouteOwner("/review-stats")).toBe("playbook");
    expect(resolveDevtoolsRouteOwner("/review-threads/verify")).toBe("playbook");
    expect(resolveDevtoolsRouteOwner("/ship-queue/status")).toBe("shipQueue");
    expect(resolveDevtoolsRouteOwner("/reaper/worktree-sweep")).toBe("shipQueue");
    expect(resolveDevtoolsRouteOwner("/reaper/worktree-sweep-dry-run")).toBe("shipQueue");
    expect(resolveDevtoolsRouteOwner("/mrp/runs/run-abc/metrics")).toBe("mrp");
    expect(resolveDevtoolsRouteOwner("/mrp/events")).toBe("mrp");
    expect(resolveDevtoolsRouteOwner("/guards/audit")).toBe("hostGuards");
    expect(resolveDevtoolsRouteOwner("/guards/grants")).toBe("core");
    expect(resolveDevtoolsRouteOwner("/guards/grants/g-1/revoke")).toBe("core");
    expect(resolveDevtoolsRouteOwner("/capabilities")).toBe("core");
    expect(resolveDevtoolsRouteOwner("/unknown-path")).toBeNull();
  });

  it("reports disabled plugin owners and leaves core routes accessible", () => {
    const disabledSettings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      plugins: {
        ...DEFAULT_SERVER_SETTINGS.plugins,
        cerno: { ...DEFAULT_SERVER_SETTINGS.plugins.cerno, enabled: false },
        playbook: { enabled: false },
        shipQueue: { enabled: false },
        hostGuards: { enabled: false },
        mrp: { ...DEFAULT_SERVER_SETTINGS.plugins.mrp, enabled: false },
      },
    };
    expect(disabledPluginForDevtoolsRoute("/stats/cerno", disabledSettings)).toBe("cerno");
    expect(disabledPluginForDevtoolsRoute("/mrp/runs", disabledSettings)).toBe("mrp");
    expect(disabledPluginForDevtoolsRoute("/review-stats", disabledSettings)).toBe("playbook");
    expect(disabledPluginForDevtoolsRoute("/ship-queue/status", disabledSettings)).toBe(
      "shipQueue",
    );
    expect(disabledPluginForDevtoolsRoute("/guards/audit", disabledSettings)).toBe("hostGuards");
    expect(disabledPluginForDevtoolsRoute("/guards/grants", disabledSettings)).toBeNull();
    expect(
      disabledPluginForDevtoolsRoute("/guards/grants/g-1/revoke", disabledSettings),
    ).toBeNull();
    expect(disabledPluginForDevtoolsRoute("/capabilities", disabledSettings)).toBeNull();
    expect(disabledPluginForDevtoolsRoute("/jobs", disabledSettings)).toBeNull();
    expect(disabledPluginForDevtoolsRoute("/stats/cerno", DEFAULT_SERVER_SETTINGS)).toBeNull();
  });

  it.effect("starts, stops, and restarts scoped work on settings transitions", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<string>();
      const mock = yield* makeMockSettingsService(DEFAULT_SERVER_SETTINGS);
      const parentScope = yield* Scope.make();

      yield* whileEnabled(
        (s) => s.plugins.cerno.enabled,
        Effect.gen(function* () {
          yield* Queue.offer(events, "start");
          yield* Effect.addFinalizer(() => Queue.offer(events, "stop").pipe(Effect.asVoid));
        }),
      ).pipe(
        Effect.provideService(ServerSettingsSvc.ServerSettingsService, mock.service),
        Effect.provideService(Scope.Scope, parentScope),
      );

      expect(yield* Queue.take(events)).toBe("start");

      // Redundant true update before disable is consumed in FIFO order without restarting.
      yield* mock.update(DEFAULT_SERVER_SETTINGS);

      // Disabling stops the child scope.
      yield* mock.update({
        ...DEFAULT_SERVER_SETTINGS,
        plugins: {
          ...DEFAULT_SERVER_SETTINGS.plugins,
          cerno: { ...DEFAULT_SERVER_SETTINGS.plugins.cerno, enabled: false },
        },
      });
      expect(yield* Queue.take(events)).toBe("stop");

      // Re-enabling starts a fresh child scope.
      yield* mock.update(DEFAULT_SERVER_SETTINGS);
      expect(yield* Queue.take(events)).toBe("start");

      // Closing the parent scope cleans up the active child scope.
      yield* Scope.close(parentScope, Exit.void);
      expect(yield* Queue.take(events)).toBe("stop");
    }),
  );

  it.effect("deduplicates transitions in observePluginFlag", () =>
    Effect.gen(function* () {
      const seen = yield* Queue.unbounded<boolean>();
      const mock = yield* makeMockSettingsService(DEFAULT_SERVER_SETTINGS);
      const scope = yield* Scope.make();

      yield* observePluginFlag(
        (s) => s.plugins.shipQueue.enabled,
        (enabled) => {
          Queue.offerUnsafe(seen, enabled);
        },
      ).pipe(
        Effect.provideService(ServerSettingsSvc.ServerSettingsService, mock.service),
        Effect.provideService(Scope.Scope, scope),
      );

      expect(yield* Queue.take(seen)).toBe(true);

      yield* mock.update(DEFAULT_SERVER_SETTINGS);
      yield* mock.update({
        ...DEFAULT_SERVER_SETTINGS,
        plugins: { ...DEFAULT_SERVER_SETTINGS.plugins, shipQueue: { enabled: false } },
      });
      expect(yield* Queue.take(seen)).toBe(false);

      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect("filters disabled guards and ship-queue mux topics while preserving core topics", () =>
    Effect.gen(function* () {
      const mock = yield* makeMockSettingsService({
        ...DEFAULT_SERVER_SETTINGS,
        plugins: {
          ...DEFAULT_SERVER_SETTINGS.plugins,
          hostGuards: { enabled: false },
          shipQueue: { enabled: false },
        },
      });
      const filtered = yield* filterEnabledMuxTopics(
        new Set(["devdeck", "jobs", "grants", "guards", "ship-queue"]),
      ).pipe(Effect.provideService(ServerSettingsSvc.ServerSettingsService, mock.service));
      expect([...filtered]).toEqual(["devdeck", "jobs", "grants"]);
    }),
  );

  it.effect(
    "fails closed across route gates, mux topics, and lifecycle hooks when settings read fails",
    () =>
      Effect.gen(function* () {
        const failingService = {
          getSettings: Effect.fail(
            new ServerSettingsError({ settingsPath: "<test>", operation: "read-file" }),
          ),
          subscribeChanges: Effect.succeed(Stream.empty),
        } as unknown as typeof ServerSettingsSvc.ServerSettingsService.Service;

        const blocked = yield* checkDevtoolsPluginRoute("/ship-queue/status").pipe(
          Effect.provideService(ServerSettingsSvc.ServerSettingsService, failingService),
        );
        expect(blocked?.status).toBe(404);

        const topics = yield* filterEnabledMuxTopics(
          new Set(["devdeck", "jobs", "grants", "guards", "ship-queue"]),
        ).pipe(Effect.provideService(ServerSettingsSvc.ServerSettingsService, failingService));
        expect([...topics]).toEqual(["devdeck", "jobs", "grants"]);

        const scope = yield* Scope.make();
        const started: string[] = [];
        yield* whileEnabled(
          (s) => s.plugins.hostGuards.enabled,
          Effect.sync(() => {
            started.push("started");
          }),
        ).pipe(
          Effect.provideService(ServerSettingsSvc.ServerSettingsService, failingService),
          Effect.provideService(Scope.Scope, scope),
        );
        expect(started).toEqual([]);
        yield* Scope.close(scope, Exit.void);
      }),
  );

  it.effect("aborts live plugin stream signals on disable and resets on re-enable", () => {
    const outer = new AbortController();
    return Effect.gen(function* () {
      const mock = yield* makeMockSettingsService(DEFAULT_SERVER_SETTINGS);
      const scope = yield* Scope.make();
      const gate = yield* makePluginStreamAbortGate((s) => s.plugins.shipQueue.enabled).pipe(
        Effect.provideService(ServerSettingsSvc.ServerSettingsService, mock.service),
        Effect.provideService(Scope.Scope, scope),
      );
      const firstCombined = gate.combineSignal(outer.signal);
      expect(firstCombined.aborted).toBe(false);
      expect(gate.isEnabled()).toBe(true);
      const states: Array<boolean> = [];
      const unsub = gate.subscribeEnabled((enabled) => {
        states.push(enabled);
      });

      yield* mock.update({
        ...DEFAULT_SERVER_SETTINGS,
        plugins: {
          ...DEFAULT_SERVER_SETTINGS.plugins,
          hostGuards: { enabled: false },
          shipQueue: { enabled: false },
        },
      });
      yield* Effect.callback<void>((resume) => {
        if (firstCombined.aborted) {
          resume(Effect.void);
          return;
        }
        const onAbort = () => resume(Effect.void);
        firstCombined.addEventListener("abort", onAbort, { once: true });
        return Effect.sync(() => firstCombined.removeEventListener("abort", onAbort));
      });
      expect(firstCombined.aborted).toBe(true);
      expect(outer.signal.aborted).toBe(false);
      expect(gate.isEnabled()).toBe(false);

      yield* mock.update(DEFAULT_SERVER_SETTINGS);
      yield* Effect.promise(() =>
        expect.poll(() => gate.combineSignal(outer.signal).aborted).toBe(false),
      );
      expect(gate.isEnabled()).toBe(true);
      expect(states).toEqual([false, true]);
      unsub();

      yield* Scope.close(scope, Exit.void);
    });
  });

  it.effect("reconciles merged grants before starting the broker on startup and on re-enable", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<string>();
      const mock = yield* makeMockSettingsService(DEFAULT_SERVER_SETTINGS);
      const scope = yield* Scope.make();
      const broker = {
        start: async () => {
          Queue.offerUnsafe(events, "start");
        },
        stop: async () => {
          Queue.offerUnsafe(events, "stop");
        },
      };

      yield* startPluginGatedBroker(broker, "linux", async () => {
        Queue.offerUnsafe(events, "reconcile");
      }).pipe(
        Effect.provideService(ServerSettingsSvc.ServerSettingsService, mock.service),
        Effect.provideService(Scope.Scope, scope),
      );
      expect(yield* Queue.take(events)).toBe("reconcile");
      expect(yield* Queue.take(events)).toBe("start");

      yield* mock.update({
        ...DEFAULT_SERVER_SETTINGS,
        plugins: {
          ...DEFAULT_SERVER_SETTINGS.plugins,
          hostGuards: { enabled: false },
        },
      });
      expect(yield* Queue.take(events)).toBe("stop");

      yield* mock.update(DEFAULT_SERVER_SETTINGS);
      expect(yield* Queue.take(events)).toBe("reconcile");
      expect(yield* Queue.take(events)).toBe("start");

      yield* Scope.close(scope, Exit.void);
    }),
  );
});
