import { type EnvironmentId, type VcsStatusResult, WS_METHODS } from "@t3tools/contracts";
import { applyGitStatusStreamEvent } from "@t3tools/shared/git";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type * as Persistence from "../platform/persistence.ts";
import { subscribe, type EnvironmentRpcInput } from "../rpc/client.ts";
import { invalidateCachedVcsRefs } from "./vcsRefInvalidation.ts";
import { createEnvironmentSubscriptionAtomFamily } from "./runtime.ts";

// A background fetch moves refs without any client command, so lists already open reload on it.
const reloadRefsWhenRevisionMoves =
  (cwd: string) =>
  <E, R>(statuses: Stream.Stream<VcsStatusResult, E, R>) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const registry = yield* AtomRegistry.AtomRegistry;
        const { environmentId } = (yield* EnvironmentSupervisor.EnvironmentSupervisor).target;
        let started = false;
        let seen: number | undefined;
        return statuses.pipe(
          Stream.tap((status) => {
            const previous = seen;
            seen = status.refsRevision ?? previous;
            // A status cached before any poll has no revision, so the first one can follow a fetch.
            const moved = started && seen !== previous;
            started = true;
            return moved ? invalidateCachedVcsRefs(registry, { environmentId, cwd }) : Effect.void;
          }),
        );
      }),
    );

type StatusMode = "local:slim" | "full:slim" | "local:files" | "full:files";

const encodeStatusMode = (includeRemote: boolean, includeFiles: boolean): StatusMode =>
  `${includeRemote ? "full" : "local"}:${includeFiles ? "files" : "slim"}`;

const decodeStatusMode = (mode: StatusMode) => ({
  includeRemote: mode.startsWith("full:"),
  includeFiles: mode.endsWith(":files"),
});

const statusKey = (environmentId: EnvironmentId, cwd: string) =>
  JSON.stringify([environmentId, cwd]);

type StatusModeState = {
  readers: number;
  remote: number;
  files: number;
  reconcileScheduled: boolean;
  readonly desiredMode: SubscriptionRef.SubscriptionRef<StatusMode>;
};

export function createSharedVcsStatusAtom<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
  idleTtlMs: number,
) {
  const statusModes = new WeakMap<AtomRegistry.AtomRegistry, Map<string, StatusModeState>>();
  const statusModeFor = (registry: AtomRegistry.AtomRegistry, key: string): StatusModeState => {
    let byKey = statusModes.get(registry);
    if (byKey === undefined) {
      byKey = new Map();
      statusModes.set(registry, byKey);
    }
    let state = byKey.get(key);
    if (state === undefined) {
      state = {
        readers: 0,
        remote: 0,
        files: 0,
        reconcileScheduled: false,
        desiredMode: Effect.runSync(SubscriptionRef.make<StatusMode>("local:slim")),
      };
      byKey.set(key, state);
    }
    return state;
  };
  const reconcileStatusMode = (state: StatusModeState) => {
    // Keep the idle stream's current mode once all readers unmount so idle TTL never opens a new stream.
    if (state.readers === 0) return;
    Effect.runSync(
      SubscriptionRef.set(state.desiredMode, encodeStatusMode(state.remote > 0, state.files > 0)),
    );
  };
  const adjustStatusReader = (
    registry: AtomRegistry.AtomRegistry,
    key: string,
    mode: StatusMode,
    delta: 1 | -1,
  ) => {
    const state = statusModeFor(registry, key);
    const { includeRemote, includeFiles } = decodeStatusMode(mode);
    state.readers = Math.max(0, state.readers + delta);
    if (includeRemote) state.remote = Math.max(0, state.remote + delta);
    if (includeFiles) state.files = Math.max(0, state.files + delta);
    if (delta === 1) {
      const currentMode = Effect.runSync(SubscriptionRef.get(state.desiredMode));
      const current = decodeStatusMode(currentMode);
      const upgraded = encodeStatusMode(
        current.includeRemote || state.remote > 0,
        current.includeFiles || state.files > 0,
      );
      const exact = encodeStatusMode(state.remote > 0, state.files > 0);
      if (upgraded !== currentMode) {
        Effect.runSync(SubscriptionRef.set(state.desiredMode, upgraded));
      }
      if (upgraded === exact) return;
    }
    if (state.reconcileScheduled) return;
    state.reconcileScheduled = true;
    // Defer downgrade/cleanup reconciliation so simultaneous unmounts see all counts at zero.
    registry.schedulerAsync.makeDispatcher().scheduleTask(() => {
      state.reconcileScheduled = false;
      reconcileStatusMode(state);
    }, 0);
  };

  // One shared stream per checkout; switching remote/files modes cancels the outgoing feed immediately while keeping the last value.
  const statusStream = createEnvironmentSubscriptionAtomFamily(runtime, {
    label: "environment-data:vcs:status",
    idleTtlMs,
    subscribe: ({ cwd }: { readonly cwd: string }) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const registry = yield* AtomRegistry.AtomRegistry;
          const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
          const key = statusKey(supervisor.target.environmentId, cwd);
          const state = statusModeFor(registry, key);
          return SubscriptionRef.changes(state.desiredMode).pipe(
            Stream.changes,
            Stream.switchMap((mode) => {
              const { includeRemote, includeFiles } = decodeStatusMode(mode);
              return subscribe(WS_METHODS.subscribeVcsStatus, {
                cwd,
                ...(includeRemote ? {} : { includeRemote: false }),
                omitWorkingTreeFiles: !includeFiles,
              });
            }),
            Stream.mapAccum(
              () => null as VcsStatusResult | null,
              (current, event) => {
                const next = applyGitStatusStreamEvent(current, event);
                return [next, [next]] as const;
              },
            ),
            reloadRefsWhenRevisionMoves(cwd),
            Stream.ensuring(
              Effect.sync(() => {
                if (state.readers === 0) {
                  statusModes.get(registry)?.delete(key);
                }
              }),
            ),
          );
        }),
      ),
  });

  const statusPresence = Atom.family((presenceKey: string) => {
    const [mode, key] = JSON.parse(presenceKey) as [StatusMode, string];
    return Atom.make((get) => {
      adjustStatusReader(get.registry, key, mode, 1);
      get.addFinalizer(() => adjustStatusReader(get.registry, key, mode, -1));
      return true;
    }).pipe(Atom.withLabel(`environment-data:vcs:status-presence:${presenceKey}`));
  });

  const statusReader = Atom.family((presenceKey: string) => {
    const [, key] = JSON.parse(presenceKey) as [StatusMode, string];
    const [environmentId, cwd] = JSON.parse(key) as [EnvironmentId, string];
    const stream = statusStream({ environmentId, input: { cwd } });
    return Atom.transform(
      stream,
      (get) => {
        get(statusPresence(presenceKey));
        return get(stream);
      },
      { initialValueTarget: stream },
    ).pipe(Atom.withLabel(`environment-data:vcs:status:${presenceKey}`));
  });

  return (target: {
    readonly environmentId: EnvironmentId;
    readonly input: EnvironmentRpcInput<typeof WS_METHODS.subscribeVcsStatus>;
  }) => {
    const key = statusKey(target.environmentId, target.input.cwd);
    const mode = encodeStatusMode(
      target.input.includeRemote !== false,
      target.input.omitWorkingTreeFiles === false,
    );
    return statusReader(JSON.stringify([mode, key]));
  };
}
