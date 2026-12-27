// oxlint-disable effecttsgo/node-builtin-import -- Native host reaper: in-process scan snapshots, sweeps, Cargo and Docker steps.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../../config.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ReaperPolicy from "../ReaperPolicy.ts";
import * as ReaperPolicyStore from "../ReaperPolicyStore.ts";
import { makeGitTracksFiles } from "../ReaperRulePathChecks.ts";
import * as StorageManifest from "../StorageManifest.ts";
import { cleanupOrphanWorktreeCargoTargets } from "../../vcs/CargoWorktreeOverlay.ts";
import { defaultCargoRoots, reapCargo } from "./ReaperCargo.ts";
import {
  anyCargoRootUnderPressure,
  isPressureCargoCooldownElapsed,
} from "./ReaperCargoPressure.ts";
import { readReaperCargoRootsSync } from "./ReaperCargoPolicy.ts";
import { isCheckoutDeleted, isPidDead, reapDocker } from "./ReaperDocker.ts";
import { readReaperDockerRulesSync } from "./ReaperDockerPolicy.ts";
import { sweepHost, TMP_MAX_AGE_HOURS } from "./ReaperHostSweep.ts";
import { findOrphans, signalVerified, type OrphanTarget } from "./ReaperOrphans.ts";
import { manifestHistoryRoots, PathGuard } from "./ReaperPathGuard.ts";
import { scanProcessPaths, scanProcessPathsCached } from "./ReaperProcPaths.ts";
import { collectHostScan } from "./ReaperScanSnapshot.ts";
import { sweepTmpRoots, tmpCandidateRoots, type SweepContext } from "./ReaperTempSweep.ts";
import type {
  ReaperCargoResult,
  ReaperHostScan,
  ReaperRunSummary,
  ReaperStatus,
  ReaperWorktreeSweepResult,
} from "./ReaperTypes.ts";
import {
  emptyWorktreeSweepSummary,
  readLastWorktreeSweep,
  runReaperWorktreeSweep,
} from "./ReaperWorktreeSweep.ts";

const HOUR_MS = 3_600_000;
const SCAN_INTERVAL_MS = 15 * 60_000;
const RUN_INTERVAL_MS = 4 * HOUR_MS;
const CARGO_INTERVAL_MS = 24 * HOUR_MS;
const PRESSURE_CARGO_COOLDOWN_MS = HOUR_MS;
const STATUS_CACHE_TTL_MS = 15_000;

export class ReaperService extends Context.Service<
  ReaperService,
  {
    /** Read-only: what the next pass would protect, signal and remove. */
    readonly status: Effect.Effect<ReaperStatus>;
    readonly cargo: (dryRun: boolean) => Effect.Effect<ReaperCargoResult>;
    readonly worktreeSweep: (dryRun: boolean) => Effect.Effect<ReaperWorktreeSweepResult>;
    /** One pass now; `cargoOnly` runs just the Cargo step without its daily gate. */
    readonly run: (options: {
      readonly cargoOnly: boolean;
    }) => Effect.Effect<ReaperRunSummary | ReaperCargoResult>;
    readonly refreshScan: Effect.Effect<ReaperHostScan>;
    readonly latestScan: Effect.Effect<ReaperHostScan | null>;
  }
>()("t3/devtools/reaper/ReaperService") {}

async function stampAge(stampPath: string, nowMs: number) {
  const st = await NodeFSP.lstat(stampPath).catch(() => null);
  if (st === null || !st.isFile()) return { text: null, ageS: null, mtimeMs: null };
  const text = (await NodeFSP.readFile(stampPath, "utf8").catch(() => "")).slice(0, 128).trim();
  return {
    text: text || null,
    ageS: Math.max(0, Math.round((nowMs - st.mtimeMs) / 100) / 10),
    mtimeMs: st.mtimeMs,
  };
}

async function writeStamp(stampPath: string, iso: string): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(stampPath), { recursive: true });
  await NodeFSP.writeFile(stampPath, `${iso}\n`, "utf8");
}

const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const homeDir = yield* HostProcess.HomeDirectory;
  const env = yield* HostProcess.Environment;
  const host = (yield* HostProcess.Hostname).split(".")[0] ?? "localhost";
  const config = yield* ServerConfig.ServerConfig;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const scheduler = yield* Scheduler.Scheduler;
  const uid = typeof process.getuid === "function" ? process.getuid() : -1;
  const supported = (platform === "linux" || platform === "darwin") && uid >= 0;
  const stampDir = NodePath.join(config.stateDir, "reaper");
  const cargoStamp = NodePath.join(stampDir, "cargo-last-run");
  const runStamp = NodePath.join(stampDir, "last-run");
  const worktreeSweepStamp = NodePath.join(stampDir, "worktree-sweep-last.json");
  const latest = yield* Ref.make<ReaperHostScan | null>(null);
  const lastScanAt = yield* Ref.make(0);
  const lastPressureCargoAttemptAt = yield* Ref.make<number | null>(null);
  const permit = yield* Semaphore.make(1);
  const tracksFiles = yield* makeGitTracksFiles();
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const log = (message: string) => void runFork(Effect.logInfo(`[reaper] ${message}`));
  let cachedStatus: { readonly atMs: number; readonly value: ReaperStatus } | null = null;
  let inFlightStatus: Promise<ReaperStatus> | null = null;
  let statusGen = 0;
  let lastScanPolicySig = "";

  const currentPolicySig = (): string => {
    try {
      const st = NodeFS.statSync(ReaperPolicy.defaultReaperPolicyPath(), { throwIfNoEntry: false });
      return st ? `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}` : "missing";
    } catch {
      return "unreadable";
    }
  };

  const invalidateStatusCache = () => {
    statusGen += 1;
    cachedStatus = null;
    inFlightStatus = null;
  };

  const context = Effect.gen(function* () {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.orElseSucceed(() => ({ providerInstances: {} })),
    );
    const manifest = StorageManifest.buildStorageManifestFromSettings(config, settings);
    const historyRoots = yield* Effect.promise(() => manifestHistoryRoots(manifest));
    const nowMs = yield* Clock.currentTimeMillis;
    return { manifest, historyRoots, nowMs, iso: DateTime.formatIso(DateTime.makeUnsafe(nowMs)) };
  });

  const liveScan = Effect.promise(() => scanProcessPaths({ uid, platform }));

  const refreshScan = Effect.gen(function* () {
    const ctx = yield* context;
    const policySig = currentPolicySig();
    const policy = ReaperPolicyStore.readReaperPolicySync(ctx.historyRoots);
    const scan = yield* Effect.promise(() =>
      collectHostScan({ platform, host, scannedAt: ctx.iso, manifest: ctx.manifest, policy }),
    );
    yield* Ref.set(latest, scan);
    yield* Ref.set(lastScanAt, ctx.nowMs);
    lastScanPolicySig = policySig;
    invalidateStatusCache();
    return scan;
  });

  const isCargoUnderPressure = Effect.promise(async () => {
    const roots = await defaultCargoRoots(homeDir, env, readReaperCargoRootsSync());
    return anyCargoRootUnderPressure(roots);
  });

  const cargo = Effect.fn("ReaperService.cargoStep")(function* (dryRun: boolean) {
    const ctx = yield* context;
    const roots = yield* Effect.promise(() =>
      defaultCargoRoots(homeDir, env, readReaperCargoRootsSync()),
    );
    const result = yield* Effect.promise(() =>
      reapCargo({ roots, uid, platform, homeDir, env, nowMs: ctx.nowMs, dryRun, log }),
    );
    if (!dryRun) {
      yield* Effect.sync(() => {
        try {
          cleanupOrphanWorktreeCargoTargets({ platform, env });
        } catch {
          // Non-fatal orphan Cargo target sweep; retried on the next Reaper pass.
        }
      });
    }
    // A blind or failed scan removed nothing, so the daily gate stays open for the next pass.
    if (!dryRun && result.aborted_reason === null) {
      yield* Effect.promise(() => writeStamp(cargoStamp, ctx.iso));
      invalidateStatusCache();
    }
    return result;
  });

  const terminateOrphans = Effect.gen(function* () {
    const targets = yield* Effect.promise(() => findOrphans(platform));
    const signalled: OrphanTarget[] = [];
    for (const target of targets) {
      if (yield* Effect.promise(() => signalVerified(target, "SIGTERM", platform))) {
        log(
          `Sent SIGTERM to orphan PID ${target.pid} (${Math.round(target.ageS / 60)}m): ${target.cmd}`,
        );
        signalled.push(target);
      }
    }
    if (signalled.length === 0) return 0;
    yield* Effect.sleep("3 seconds");
    for (const target of signalled) {
      if (yield* Effect.promise(() => signalVerified(target, "SIGKILL", platform))) {
        log(`Sent SIGKILL to orphan PID ${target.pid}`);
      }
    }
    return signalled.length;
  });

  const worktreeSweep = Effect.fn("ReaperService.worktreeSweepStep")(function* (dryRun: boolean) {
    const ctx = yield* context;
    const result = yield* Effect.promise(() =>
      runReaperWorktreeSweep({
        env,
        homeDir,
        nowIso: ctx.iso,
        dryRun,
        stampPath: worktreeSweepStamp,
      }),
    );
    if (!dryRun) invalidateStatusCache();
    return result;
  });

  const fullPass = Effect.gen(function* () {
    const orphans = yield* terminateOrphans;
    const ctx = yield* context;
    const scan = yield* liveScan;
    const policy = ReaperPolicyStore.readReaperPolicySync(ctx.historyRoots);
    const summary = yield* Effect.promise(async () => {
      const swept = await sweepHost({
        scan,
        historyRoots: ctx.historyRoots,
        manifest: ctx.manifest,
        policyRules: policy.rules,
        tracksFiles,
        tmpRoots: await tmpCandidateRoots(platform, env),
        devRoots: ["/data/Dev", NodePath.join(homeDir, "Dev-data")],
        uid,
        nowMs: ctx.nowMs,
        homeDir,
        log,
      });
      const selfPidNs = await NodeFSP.readlink("/proc/self/ns/pid").catch(() => "");
      const docker = await reapDocker(
        {
          nowMs: ctx.nowMs,
          selfHost: host,
          selfPidNs,
          pidDead: isPidDead,
          checkoutDeleted: isCheckoutDeleted,
          rules: readReaperDockerRulesSync(),
        },
        { dryRun: false, log },
      ).catch(() => ({ containers: 0, networks: 0 }));
      return { swept, docker };
    });
    const cargoAge = yield* Effect.promise(() => stampAge(cargoStamp, ctx.nowMs));
    const cargoAgeMs =
      cargoAge.mtimeMs === null ? Number.POSITIVE_INFINITY : ctx.nowMs - cargoAge.mtimeMs;
    const lastAttemptMs = yield* Ref.get(lastPressureCargoAttemptAt);
    const pressureDue =
      cargoAgeMs < CARGO_INTERVAL_MS &&
      isPressureCargoCooldownElapsed({
        nowMs: ctx.nowMs,
        lastAttemptMs,
        lastSuccessMs: cargoAge.mtimeMs,
        cooldownMs: PRESSURE_CARGO_COOLDOWN_MS,
      }) &&
      (yield* isCargoUnderPressure);
    if (pressureDue) {
      yield* Ref.set(lastPressureCargoAttemptAt, ctx.nowMs);
    }
    const cargoResult = cargoAgeMs >= CARGO_INTERVAL_MS || pressureDue ? yield* cargo(false) : null;
    if (cargoResult === null) {
      yield* Effect.sync(() => {
        try {
          cleanupOrphanWorktreeCargoTargets({ platform, env });
        } catch {
          // Non-fatal orphan Cargo target sweep; retried on the next Reaper pass.
        }
      });
    }
    const pluginSettings = yield* settingsService.getSettings.pipe(
      Effect.orElseSucceed(() => null),
    );
    const worktreeSweepResult =
      pluginSettings?.plugins.shipQueue.enabled !== true ? null : yield* worktreeSweep(false);
    yield* Effect.promise(() => writeStamp(runStamp, ctx.iso));
    yield* refreshScan;
    return {
      orphans_terminated: orphans,
      sweeps_refused: summary.swept.refused,
      tmp: summary.swept.tmp,
      exhaust_removed: summary.swept.exhaust,
      ephemeral_removed: summary.swept.ephemeral,
      approved_removed: summary.swept.approved,
      docker: summary.docker,
      cargo: cargoResult,
      worktree_sweep: worktreeSweepResult,
    } satisfies ReaperRunSummary;
  });

  const computeStatus = async (ctx: {
    readonly manifest: StorageManifest.StorageManifest;
    readonly historyRoots: ReadonlyArray<string>;
    readonly nowMs: number;
  }): Promise<ReaperStatus> => {
    const [scan, orphans, tmpRoots, stamp, worktrees, worktreeSweepSummary] = await Promise.all([
      scanProcessPathsCached({ uid, platform }),
      findOrphans(platform),
      tmpCandidateRoots(platform, env),
      stampAge(cargoStamp, ctx.nowMs),
      NodeFSP.readdir(ctx.manifest.worktreesDir).catch(() => [] as string[]),
      readLastWorktreeSweep(worktreeSweepStamp, ctx.nowMs),
    ]);
    const guard = new PathGuard([...(scan?.paths ?? []), ...ctx.historyRoots]);
    const livePaths = scan?.paths.size ?? 0;
    const sweep: SweepContext = { uid, nowMs: ctx.nowMs, guard, dryRun: true, log };
    const tmp = await sweepTmpRoots(tmpRoots, sweep, TMP_MAX_AGE_HOURS);
    return {
      protected: {
        sessions: ctx.historyRoots.length,
        worktrees: worktrees.length,
        paths: livePaths,
      },
      orphan_candidates: orphans.map((o) => ({ pid: o.pid, cmd: o.cmd, age_s: o.ageS })),
      stale_tmp: {
        max_age_hours: TMP_MAX_AGE_HOURS,
        roots: tmp.roots,
        dirs: tmp.dirs,
        files: tmp.files,
        skipped_active: tmp.skippedActive,
      },
      cargo_last_run: { stamp_path: cargoStamp, last_run: stamp.text, age_s: stamp.ageS },
      worktree_sweep: worktreeSweepSummary,
    };
  };

  const refreshStatusInFlight = (ctx: {
    readonly manifest: StorageManifest.StorageManifest;
    readonly historyRoots: ReadonlyArray<string>;
    readonly nowMs: number;
  }): Promise<ReaperStatus> => {
    if (inFlightStatus !== null) return inFlightStatus;
    const gen = statusGen;
    const promise = computeStatus(ctx)
      .then((value) => {
        if (statusGen === gen) {
          cachedStatus = { atMs: ctx.nowMs, value };
        }
        return value;
      })
      .finally(() => {
        if (inFlightStatus === promise) inFlightStatus = null;
      });
    inFlightStatus = promise;
    return promise;
  };

  const status = Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    if (cachedStatus !== null && nowMs - cachedStatus.atMs < STATUS_CACHE_TTL_MS) {
      return cachedStatus.value;
    }
    const ctx = yield* context;
    return yield* Effect.promise(() => refreshStatusInFlight(ctx));
  });

  const exclusive = <A>(effect: Effect.Effect<A>) => permit.withPermits(1)(effect);
  const unsupportedCargo: ReaperCargoResult = {
    dry_run: true,
    build_dirs: 0,
    removed: 0,
    removed_bytes: 0,
    incremental: 0,
    incremental_bytes: 0,
    skipped_in_use: 0,
    aborted_reason: `the reaper does not run on ${platform}`,
    items: [],
  };

  const unsupportedStatus: ReaperStatus = {
    protected: { sessions: 0, worktrees: 0, paths: 0 },
    orphan_candidates: [],
    stale_tmp: {
      max_age_hours: TMP_MAX_AGE_HOURS,
      roots: [],
      dirs: 0,
      files: 0,
      skipped_active: 0,
    },
    cargo_last_run: { stamp_path: cargoStamp, last_run: null, age_s: null },
    worktree_sweep: emptyWorktreeSweepSummary(),
  };

  const dueWork = Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    if (nowMs - (yield* Ref.get(lastScanAt)) >= SCAN_INTERVAL_MS) yield* refreshScan;
    if (!supported) return;
    const settings = yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (settings?.storageCleanup.hostReaperEnabled !== true) return;
    const last = yield* Effect.promise(() => stampAge(runStamp, nowMs));
    if (last.mtimeMs === null || nowMs - last.mtimeMs >= RUN_INTERVAL_MS) {
      yield* exclusive(fullPass);
      return;
    }
    const cargoLast = yield* Effect.promise(() => stampAge(cargoStamp, nowMs));
    const lastAttemptMs = yield* Ref.get(lastPressureCargoAttemptAt);
    const pressureCooldownElapsed = isPressureCargoCooldownElapsed({
      nowMs,
      lastAttemptMs,
      lastSuccessMs: cargoLast.mtimeMs,
      cooldownMs: PRESSURE_CARGO_COOLDOWN_MS,
    });
    if (pressureCooldownElapsed && (yield* isCargoUnderPressure)) {
      yield* exclusive(
        Effect.gen(function* () {
          const freshNow = yield* Clock.currentTimeMillis;
          const freshStamp = yield* Effect.promise(() => stampAge(cargoStamp, freshNow));
          const freshAttempt = yield* Ref.get(lastPressureCargoAttemptAt);
          if (
            !isPressureCargoCooldownElapsed({
              nowMs: freshNow,
              lastAttemptMs: freshAttempt,
              lastSuccessMs: freshStamp.mtimeMs,
              cooldownMs: PRESSURE_CARGO_COOLDOWN_MS,
            })
          ) {
            return;
          }
          yield* Ref.set(lastPressureCargoAttemptAt, freshNow);
          yield* cargo(false);
          yield* refreshScan;
        }),
      );
    }
  });
  yield* scheduler.register("host-reaper", dueWork);

  const runCargo = Effect.fn("ReaperService.cargo")(function* (dryRun: boolean) {
    return supported ? yield* exclusive(cargo(dryRun)) : unsupportedCargo;
  });
  const runWorktreeSweep = Effect.fn("ReaperService.worktreeSweep")(function* (dryRun: boolean) {
    if (!supported) {
      return {
        dry_run: dryRun,
        ok: false,
        error: `the reaper does not run on ${platform}`,
        swept: 0,
        archived: 0,
        kept: 0,
        truncated: false,
        items: [],
        ran_at: DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis)),
      } satisfies ReaperWorktreeSweepResult;
    }
    return yield* exclusive(worktreeSweep(dryRun));
  });
  const run = Effect.fn("ReaperService.run")(function* (options: { readonly cargoOnly: boolean }) {
    if (!supported) return unsupportedCargo as ReaperRunSummary | ReaperCargoResult;
    return yield* exclusive<ReaperRunSummary | ReaperCargoResult>(
      options.cargoOnly
        ? Effect.gen(function* () {
            const res = yield* cargo(false);
            if (res.aborted_reason === null) yield* refreshScan;
            return res;
          })
        : fullPass,
    );
  });

  const latestScan = Effect.gen(function* () {
    const existing = yield* Ref.get(latest);
    if (existing === null) return null;
    if (currentPolicySig() !== lastScanPolicySig) return null;
    return existing;
  });

  return ReaperService.of({
    status: supported ? status : Effect.succeed(unsupportedStatus),
    cargo: runCargo,
    worktreeSweep: runWorktreeSweep,
    run,
    refreshScan,
    latestScan,
  });
});

export const layer = Layer.effect(ReaperService, make);
