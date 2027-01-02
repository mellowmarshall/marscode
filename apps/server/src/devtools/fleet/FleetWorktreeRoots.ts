// oxlint-disable effecttsgo/node-builtin-import -- Lexical path parsing/joining for async symlink-safe .git root inspection.
/**
 * Async, symlink-safe repository root probing for the native fleet worktrees panel.
 *
 * Refuses non-system symlinks before traversing into potentially slow network mounts, caps
 * concurrency below Node's default libuv threadpool size, and quarantines timed-out roots
 * behind bounded caches.
 */
import * as NodePath from "node:path";

import { isNetworkPath } from "@t3tools/shared/path";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import {
  createRootProbeIo,
  defaultRootFsOps,
  MAX_GIT_POINTER_BYTES,
  setBoundedMapEntry,
  type ActivePathRef,
  type LstatOutcome,
  type OpOutcome,
  type RootFsOps,
  type RootProbeSweep,
} from "./FleetWorktreeRootFs.ts";

const ROOT_PROBE_CONCURRENCY = 2;
const ROOT_PROBE_TIMEOUT_MS = 1_500;
const ROOT_PROBE_CACHE_TTL_MS = 45_000;
const SLOW_ROOT_COOLDOWN_MS = 5 * 60_000;
const MAX_ANCESTOR_DEPTH = 32;
const MAX_CACHE_ENTRIES = 4_000;

const DARWIN_SYSTEM_SYMLINKS: Readonly<Record<string, ReadonlySet<string>>> = {
  "/var": new Set(["private/var", "/private/var"]),
  "/tmp": new Set(["private/tmp", "/private/tmp"]),
  "/etc": new Set(["private/etc", "/private/etc"]),
};

export interface FleetWorktreeRootProberOptions {
  readonly fs?: RootFsOps | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly concurrency?: number | undefined;
  readonly probeTimeoutMs?: number | undefined;
  readonly cacheTtlMs?: number | undefined;
  readonly slowCooldownMs?: number | undefined;
  readonly maxCacheEntries?: number | undefined;
  readonly jitter?: (() => number) | undefined;
}

interface CachedRootProbe {
  readonly commonDir: string | null;
  readonly hasWorktrees: boolean;
  readonly expiresAt: number;
}

function hasDotDotSegment(rawPath: string): boolean {
  return rawPath.split(/[\\/]+/).includes("..");
}

/**
 * Rejects network paths and any `..` segment that would lexically cancel a prior path
 * component (which could hide a symlink before the OS resolves `..`). Leading `..` in a
 * relative pointer (e.g. `commondir` `../..`) is safe because the base is already symlink-free.
 */
function hasUnsafePointerTarget(rawTarget: string): boolean {
  if (!rawTarget || isNetworkPath(rawTarget) || /^[a-zA-Z]:(?![\\/])/.test(rawTarget)) return true;
  const segments = rawTarget.split(/[\\/]+/).filter((part) => part.length > 0);
  if (NodePath.isAbsolute(rawTarget)) {
    return segments.includes("..");
  }
  let descended = false;
  for (const segment of segments) {
    if (segment === ".") continue;
    if (segment === "..") {
      if (descended) return true;
      continue;
    }
    descended = true;
  }
  return false;
}

export interface FleetWorktreeRootProber {
  readonly startSweep: (nowMs: number) => RootProbeSweep;
  readonly filterCandidateRoots: (
    projectRoots: ReadonlyArray<string>,
    sweep: RootProbeSweep,
  ) => Effect.Effect<ReadonlyArray<string>>;
  readonly verifyDirectory: (
    rawPath: string,
    sweep: RootProbeSweep,
  ) => Effect.Effect<string | null>;
}

export function createFleetWorktreeRootProber(
  options: FleetWorktreeRootProberOptions = {},
): FleetWorktreeRootProber {
  const platform = options.platform ?? "linux";
  const concurrency = Math.max(1, options.concurrency ?? ROOT_PROBE_CONCURRENCY);
  const probeTimeoutMs = Math.max(1, options.probeTimeoutMs ?? ROOT_PROBE_TIMEOUT_MS);
  const slowOpThresholdMs = Math.max(1, Math.floor(probeTimeoutMs / 2));
  const cacheTtlMs = Math.max(0, options.cacheTtlMs ?? ROOT_PROBE_CACHE_TTL_MS);
  const slowCooldownMs = Math.max(0, options.slowCooldownMs ?? SLOW_ROOT_COOLDOWN_MS);
  const maxCacheEntries = Math.max(1, options.maxCacheEntries ?? MAX_CACHE_ENTRIES);

  const io = createRootProbeIo({
    fs: options.fs ?? defaultRootFsOps,
    maxConcurrentOsCalls: concurrency,
    slowCooldownMs,
    maxCacheEntries,
    jitter: options.jitter ?? Math.random,
  });

  const rootProbeCache = new Map<string, CachedRootProbe>();
  const probeSemaphore = Semaphore.makeUnsafe(concurrency);

  const verifyNonSymlinkDir = Effect.fnUntraced(function* (
    dirPath: string,
    sweep: RootProbeSweep,
    activePath: ActivePathRef,
  ) {
    const res = yield* io.lstat(dirPath, sweep, activePath);
    if (res.kind !== "ok") return res;
    return res.value.ok && !res.value.stat.isSymbolicLink() && res.value.stat.isDirectory()
      ? ({ kind: "ok", value: dirPath } satisfies OpOutcome<string>)
      : ({ kind: "failed" } satisfies OpOutcome<string>);
  });

  /**
   * Walks every path component from filesystem root to `rawPath` using `lstat`, refusing any
   * non-system symlink before descending into it. Returns the canonical directory path or null.
   */
  const resolveSafeDirectoryInner = Effect.fnUntraced(function* (
    rawPath: string,
    sweep: RootProbeSweep,
    activePath: ActivePathRef,
  ) {
    if (
      !rawPath ||
      isNetworkPath(rawPath) ||
      !NodePath.isAbsolute(rawPath) ||
      hasDotDotSegment(rawPath)
    ) {
      return { kind: "failed" } satisfies OpOutcome<string>;
    }

    const normalized = NodePath.resolve(rawPath);
    const parsed = NodePath.parse(normalized);
    const root = parsed.root;
    const segments = normalized
      .slice(root.length)
      .split(/[\\/]+/)
      .filter((part) => part.length > 0);

    if (segments.length === 0) {
      return yield* verifyNonSymlinkDir(root, sweep, activePath);
    }

    let cursor = root;
    for (const segment of segments) {
      const candidate = NodePath.join(cursor, segment);
      const res = yield* io.lstat(candidate, sweep, activePath);
      if (res.kind !== "ok") return res;
      if (!res.value.ok) return { kind: "failed" } satisfies OpOutcome<string>;
      const st = res.value.stat;

      if (st.isSymbolicLink()) {
        const allowedTargets =
          platform === "darwin" ? DARWIN_SYSTEM_SYMLINKS[candidate] : undefined;
        if (!allowedTargets) {
          return { kind: "failed" } satisfies OpOutcome<string>;
        }
        const targetRes = yield* io.readlink(candidate, sweep, activePath);
        if (targetRes.kind !== "ok") return targetRes;
        if (!allowedTargets.has(targetRes.value)) {
          return { kind: "failed" } satisfies OpOutcome<string>;
        }
        const privateParent = yield* verifyNonSymlinkDir("/private", sweep, activePath);
        if (privateParent.kind !== "ok") return privateParent;
        const mappedTarget = `/private${candidate}`;
        const privateTarget = yield* verifyNonSymlinkDir(mappedTarget, sweep, activePath);
        if (privateTarget.kind !== "ok") return privateTarget;
        cursor = mappedTarget;
        continue;
      }

      if (!st.isDirectory()) {
        return { kind: "failed" } satisfies OpOutcome<string>;
      }
      cursor = candidate;
    }

    return { kind: "ok", value: cursor } satisfies OpOutcome<string>;
  });

  const resolveCommonGitDirInner = Effect.fnUntraced(function* (
    startDir: string,
    sweep: RootProbeSweep,
    activePath: ActivePathRef,
  ) {
    const safeStart = yield* resolveSafeDirectoryInner(startDir, sweep, activePath);
    if (safeStart.kind !== "ok") return safeStart;

    let cursor = safeStart.value;
    for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth += 1) {
      const dotGit = NodePath.join(cursor, ".git");
      const dotGitStat = yield* io.lstat(dotGit, sweep, activePath);
      if (dotGitStat.kind === "quarantined" || dotGitStat.kind === "shed") return dotGitStat;

      if (dotGitStat.kind === "ok" && dotGitStat.value.ok) {
        const st = dotGitStat.value.stat;
        if (st.isSymbolicLink()) return { kind: "failed" } satisfies OpOutcome<string>;
        if (st.isDirectory()) return { kind: "ok", value: dotGit } satisfies OpOutcome<string>;
        if (st.isFile()) {
          if (st.size > MAX_GIT_POINTER_BYTES) {
            return { kind: "failed" } satisfies OpOutcome<string>;
          }
          const dotGitContent = yield* io.readFile(dotGit, sweep, activePath);
          if (dotGitContent.kind !== "ok") return dotGitContent;
          const match = /^gitdir:\s*(.+)$/m.exec(dotGitContent.value.trim());
          const rawGitDir = match?.[1]?.trim() ?? "";
          if (hasUnsafePointerTarget(rawGitDir)) {
            return { kind: "failed" } satisfies OpOutcome<string>;
          }
          const safeGitDir = yield* resolveSafeDirectoryInner(
            NodePath.resolve(cursor, rawGitDir),
            sweep,
            activePath,
          );
          if (safeGitDir.kind !== "ok") return safeGitDir;

          const commonFile = NodePath.join(safeGitDir.value, "commondir");
          const commonStat = yield* io.lstat(commonFile, sweep, activePath);
          if (commonStat.kind === "quarantined" || commonStat.kind === "shed") return commonStat;
          if (commonStat.kind === "ok" && !commonStat.value.ok) {
            if (commonStat.value.code === "ENOENT" || commonStat.value.code === "ENOTDIR") {
              return { kind: "ok", value: safeGitDir.value } satisfies OpOutcome<string>;
            }
            return { kind: "failed" } satisfies OpOutcome<string>;
          }
          if (commonStat.kind === "ok" && commonStat.value.ok) {
            const cst = commonStat.value.stat;
            if (cst.isSymbolicLink() || !cst.isFile() || cst.size > MAX_GIT_POINTER_BYTES) {
              return { kind: "failed" } satisfies OpOutcome<string>;
            }
            const relCommonRes = yield* io.readFile(commonFile, sweep, activePath);
            if (relCommonRes.kind !== "ok") return relCommonRes;
            const relCommon = relCommonRes.value.trim();
            if (!relCommon) {
              return { kind: "ok", value: safeGitDir.value } satisfies OpOutcome<string>;
            }
            if (hasUnsafePointerTarget(relCommon)) {
              return { kind: "failed" } satisfies OpOutcome<string>;
            }
            return yield* resolveSafeDirectoryInner(
              NodePath.resolve(safeGitDir.value, relCommon),
              sweep,
              activePath,
            );
          }
        }
        return { kind: "failed" } satisfies OpOutcome<string>;
      }

      const parent = NodePath.dirname(cursor);
      if (parent === cursor) return { kind: "failed" } satisfies OpOutcome<string>;
      cursor = parent;
    }

    return { kind: "failed" } satisfies OpOutcome<string>;
  });

  const recordTimeout = Effect.fnUntraced(function* (
    root: string,
    sweep: RootProbeSweep,
    activePath: ActivePathRef,
  ) {
    // If no OS call started yet, the fiber timed out waiting for bulkhead capacity; do not poison.
    if (activePath.current === null || activePath.startedAtMs === null) return;
    io.markRootSlow(root, sweep.nowMs);
    const elapsedMs = (yield* Clock.currentTimeMillis) - activePath.startedAtMs;
    if (elapsedMs >= slowOpThresholdMs) {
      io.markPathSlow(activePath.current, sweep.nowMs);
    }
  });

  const probeRoot = Effect.fn("FleetWorktreeRoots.probeRoot")(function* (
    root: string,
    sweep: RootProbeSweep,
  ) {
    if (io.isRootOnCooldown(root, sweep.nowMs)) {
      return { root, commonDir: null as string | null };
    }
    const cached = rootProbeCache.get(root);
    if (cached !== undefined && cached.expiresAt > sweep.nowMs) {
      return { root, commonDir: cached.hasWorktrees ? cached.commonDir : null };
    }

    const activePath: ActivePathRef = { current: null, startedAtMs: null };
    const probeEffect = Effect.gen(function* () {
      const commonRes = yield* resolveCommonGitDirInner(root, sweep, activePath);
      if (commonRes.kind === "quarantined" || commonRes.kind === "shed") return "skipped" as const;
      if (commonRes.kind === "failed") {
        return { commonDir: null, hasWorktrees: false } as const;
      }
      const worktreesDir = NodePath.join(commonRes.value, "worktrees");
      const wtStat = yield* io.lstat(worktreesDir, sweep, activePath);
      if (wtStat.kind === "quarantined" || wtStat.kind === "shed") return "skipped" as const;
      const hasWorktrees =
        wtStat.kind === "ok" &&
        wtStat.value.ok &&
        !wtStat.value.stat.isSymbolicLink() &&
        wtStat.value.stat.isDirectory();
      return { commonDir: commonRes.value, hasWorktrees } as const;
    });

    const maybeOutcome = yield* probeSemaphore.withPermits(1)(
      probeEffect.pipe(Effect.timeoutOption(Duration.millis(probeTimeoutMs))),
    );
    if (Option.isNone(maybeOutcome)) {
      yield* recordTimeout(root, sweep, activePath);
      return { root, commonDir: null as string | null };
    }
    if (maybeOutcome.value === "skipped") {
      return { root, commonDir: null as string | null };
    }

    const { commonDir, hasWorktrees } = maybeOutcome.value;
    setBoundedMapEntry(
      rootProbeCache,
      root,
      { commonDir, hasWorktrees, expiresAt: sweep.nowMs + io.withJitter(cacheTtlMs) },
      maxCacheEntries,
    );
    return { root, commonDir: hasWorktrees ? commonDir : null };
  });

  const filterCandidateRoots = Effect.fn("FleetWorktreeRoots.filterCandidateRoots")(function* (
    projectRoots: ReadonlyArray<string>,
    sweep: RootProbeSweep,
  ) {
    const uniqueInputs = [...new Set(projectRoots)];
    const probed = yield* Effect.forEach(uniqueInputs, (root) => probeRoot(root, sweep), {
      concurrency,
    });

    const seenCommonDirs = new Set<string>();
    const out: string[] = [];
    for (const item of probed) {
      if (item.commonDir === null || seenCommonDirs.has(item.commonDir)) continue;
      seenCommonDirs.add(item.commonDir);
      out.push(item.root);
    }
    return out as ReadonlyArray<string>;
  });

  const verifyDirectory = Effect.fn("FleetWorktreeRoots.verifyDirectory")(function* (
    rawPath: string,
    sweep: RootProbeSweep,
  ) {
    if (io.isRootOnCooldown(rawPath, sweep.nowMs)) return null;
    const activePath: ActivePathRef = { current: null, startedAtMs: null };
    const maybeOutcome = yield* probeSemaphore.withPermits(1)(
      resolveSafeDirectoryInner(rawPath, sweep, activePath).pipe(
        Effect.timeoutOption(Duration.millis(probeTimeoutMs)),
      ),
    );
    if (Option.isNone(maybeOutcome)) {
      yield* recordTimeout(rawPath, sweep, activePath);
      return null;
    }
    return maybeOutcome.value.kind === "ok" ? maybeOutcome.value.value : null;
  });

  return {
    startSweep: (nowMs: number): RootProbeSweep => ({
      nowMs,
      lstatCache: new Map<string, LstatOutcome>(),
    }),
    filterCandidateRoots,
    verifyDirectory,
  };
}
