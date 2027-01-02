// oxlint-disable effecttsgo/node-builtin-import -- Async fs/promises lstat and O_NOFOLLOW open are required to inspect filesystem roots without blocking the event loop or following symlinks.
/**
 * Async filesystem boundary with OS-level bulkhead, single-flight deduplication,
 * and bounded slow-path cooldowns for fleet worktree root probing.
 */
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

export const MAX_GIT_POINTER_BYTES = 64 * 1024;
const TTL_JITTER_RATIO = 0.1;

const POINTER_OPEN_FLAGS =
  NodeFS.constants.O_RDONLY |
  (NodeFS.constants.O_NOFOLLOW ?? 0) |
  (NodeFS.constants.O_NONBLOCK ?? 0);

export interface RootStatInfo {
  readonly isDirectory: () => boolean;
  readonly isFile: () => boolean;
  readonly isSymbolicLink: () => boolean;
  readonly size: number;
}

export interface RootFsOps {
  readonly lstat: (path: string) => Promise<RootStatInfo>;
  readonly readlink: (path: string) => Promise<string>;
  readonly readFile: (path: string) => Promise<string>;
}

export type LstatOutcome =
  | { readonly ok: true; readonly stat: RootStatInfo }
  | { readonly ok: false; readonly code: string | undefined };

export type OpOutcome<A> =
  | { readonly kind: "ok"; readonly value: A }
  | { readonly kind: "failed" }
  | { readonly kind: "quarantined" }
  | { readonly kind: "shed" };

export interface ActivePathRef {
  current: string | null;
  startedAtMs: number | null;
}

export interface RootProbeSweep {
  readonly nowMs: number;
  readonly lstatCache: Map<string, LstatOutcome>;
}

export function setBoundedMapEntry<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxEntries: number,
): void {
  if (map.size >= maxEntries && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function errnoCode(err: unknown): string | undefined {
  return err && typeof err === "object" && "code" in err && typeof err.code === "string"
    ? err.code
    : undefined;
}

async function readBoundedRegularFileAsync(path: string, maxBytes: number): Promise<string> {
  const handle = await NodeFSP.open(path, POINTER_OPEN_FLAGS);
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size > maxBytes) {
      throw new Error("not a bounded regular file");
    }
    const buf = Buffer.alloc(maxBytes + 1);
    let total = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buf, total, buf.length - total, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new Error("file exceeded byte limit");
      }
    }
    return buf.toString("utf8", 0, total);
  } finally {
    await handle.close();
  }
}

export const defaultRootFsOps: RootFsOps = {
  lstat: (path) => NodeFSP.lstat(path),
  readlink: (path) => NodeFSP.readlink(path),
  readFile: (path) => readBoundedRegularFileAsync(path, MAX_GIT_POINTER_BYTES),
};

export function createRootProbeIo(options: {
  readonly fs: RootFsOps;
  readonly maxConcurrentOsCalls: number;
  readonly slowCooldownMs: number;
  readonly maxCacheEntries: number;
  readonly jitter: () => number;
}) {
  const { fs: fsOps, maxConcurrentOsCalls, slowCooldownMs, maxCacheEntries, jitter } = options;
  const slowRootCooldownUntil = new Map<string, number>();
  const slowPathCooldownUntil = new Map<string, number>();

  const lstatInFlight = new Map<string, Promise<LstatOutcome>>();
  const readlinkInFlight = new Map<string, Promise<string | null>>();
  const readFileInFlight = new Map<string, Promise<string | null>>();
  const abandonedOsPromises = new Set<Promise<unknown>>();

  let activeOsCalls = 0;
  const slotWaiters: Array<() => void> = [];

  const notifySlotWaiters = (): void => {
    const waiters = slotWaiters.splice(0, slotWaiters.length);
    for (const wake of waiters) {
      wake();
    }
  };

  // Pure parking primitive: mutates no slot state so interruption cannot leak `activeOsCalls`.
  const waitForSlotChange = (): Effect.Effect<void> =>
    Effect.callback<void>((resume) => {
      const wake = () => {
        resume(Effect.void);
      };
      slotWaiters.push(wake);
      return Effect.sync(() => {
        const idx = slotWaiters.indexOf(wake);
        if (idx !== -1) slotWaiters.splice(idx, 1);
      });
    });

  const withJitter = (baseMs: number): number => {
    if (baseMs <= 0) return 0;
    const raw = jitter();
    const clamped = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0;
    return Math.round(baseMs * (1 + clamped * TTL_JITTER_RATIO));
  };

  const isOnCooldown = (map: Map<string, number>, key: string, nowMs: number): boolean => {
    const until = map.get(key);
    if (until === undefined) return false;
    if (until > nowMs) return true;
    map.delete(key);
    return false;
  };

  const markPathSlow = (path: string, nowMs: number): void => {
    setBoundedMapEntry(
      slowPathCooldownUntil,
      path,
      nowMs + withJitter(slowCooldownMs),
      maxCacheEntries,
    );
  };

  const markRootSlow = (root: string, nowMs: number): void => {
    setBoundedMapEntry(
      slowRootCooldownUntil,
      root,
      nowMs + withJitter(slowCooldownMs),
      maxCacheEntries,
    );
  };

  const startTrackedPromise = <A>(
    inFlight: Map<string, Promise<A>>,
    targetPath: string,
    start: () => Promise<A>,
  ): Promise<A> => {
    activeOsCalls += 1;
    let created: Promise<A>;
    try {
      created = start();
    } catch (err) {
      activeOsCalls = Math.max(0, activeOsCalls - 1);
      notifySlotWaiters();
      throw err;
    }
    inFlight.set(targetPath, created);
    void created.finally(() => {
      abandonedOsPromises.delete(created);
      if (inFlight.get(targetPath) === created) {
        inFlight.delete(targetPath);
      }
      activeOsCalls = Math.max(0, activeOsCalls - 1);
      notifySlotWaiters();
    });
    return created;
  };

  const runTracked = Effect.fnUntraced(function* <A>(
    inFlight: Map<string, Promise<A>>,
    targetPath: string,
    sweep: RootProbeSweep,
    activePath: ActivePathRef,
    start: () => Promise<A>,
  ) {
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        let pending: Promise<A>;
        for (;;) {
          if (isOnCooldown(slowPathCooldownUntil, targetPath, sweep.nowMs)) {
            return { kind: "quarantined" } satisfies OpOutcome<A>;
          }
          const existing = inFlight.get(targetPath);
          if (existing) {
            if (abandonedOsPromises.has(existing)) {
              return { kind: "quarantined" } satisfies OpOutcome<A>;
            }
            pending = existing;
            break;
          }
          if (abandonedOsPromises.size >= maxConcurrentOsCalls) {
            return { kind: "shed" } satisfies OpOutcome<A>;
          }
          if (activeOsCalls < maxConcurrentOsCalls) {
            pending = startTrackedPromise(inFlight, targetPath, start);
            break;
          }
          yield* restore(waitForSlotChange());
        }

        const startedAtMs = yield* Clock.currentTimeMillis;
        activePath.current = targetPath;
        activePath.startedAtMs = startedAtMs;
        const value = yield* restore(Effect.promise(() => pending)).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              if (inFlight.get(targetPath) === pending) {
                abandonedOsPromises.add(pending);
                if (abandonedOsPromises.size >= maxConcurrentOsCalls) {
                  notifySlotWaiters();
                }
              }
            }),
          ),
        );
        activePath.current = null;
        activePath.startedAtMs = null;
        return { kind: "ok", value } satisfies OpOutcome<A>;
      }),
    );
  });

  // Hot-path single-flight lstat helper (traced by parent FleetWorktreeRoots.probeRoot span).
  const lstat = Effect.fnUntraced(function* (
    targetPath: string,
    sweep: RootProbeSweep,
    activePath: ActivePathRef,
  ) {
    const cached = sweep.lstatCache.get(targetPath);
    if (cached !== undefined) {
      return { kind: "ok", value: cached } satisfies OpOutcome<LstatOutcome>;
    }
    const res = yield* runTracked(lstatInFlight, targetPath, sweep, activePath, () =>
      fsOps.lstat(targetPath).then(
        (stat): LstatOutcome => ({ ok: true, stat }),
        (err): LstatOutcome => ({ ok: false, code: errnoCode(err) }),
      ),
    );
    if (res.kind === "ok") {
      sweep.lstatCache.set(targetPath, res.value);
    }
    return res;
  });

  // Hot-path single-flight string reader for readlink and pointer file reads.
  const readText = Effect.fnUntraced(function* (
    inFlight: Map<string, Promise<string | null>>,
    targetPath: string,
    sweep: RootProbeSweep,
    activePath: ActivePathRef,
    read: () => Promise<string>,
  ) {
    const res = yield* runTracked(inFlight, targetPath, sweep, activePath, () =>
      read().catch(() => null),
    );
    if (res.kind !== "ok") return res;
    return res.value === null
      ? ({ kind: "failed" } satisfies OpOutcome<string>)
      : ({ kind: "ok", value: res.value } satisfies OpOutcome<string>);
  });

  return {
    withJitter,
    isRootOnCooldown: (root: string, nowMs: number) =>
      isOnCooldown(slowRootCooldownUntil, root, nowMs),
    markRootSlow,
    markPathSlow,
    lstat,
    readlink: (targetPath: string, sweep: RootProbeSweep, activePath: ActivePathRef) =>
      readText(readlinkInFlight, targetPath, sweep, activePath, () => fsOps.readlink(targetPath)),
    readFile: (targetPath: string, sweep: RootProbeSweep, activePath: ActivePathRef) =>
      readText(readFileInFlight, targetPath, sweep, activePath, () => fsOps.readFile(targetPath)),
  };
}
