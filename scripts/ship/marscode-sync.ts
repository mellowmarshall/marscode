#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off - Standalone post-merge runner executes from extracted base tree without Effect/node_modules.
// Unified MarsCode post-merge & manual local deploy runner:
// reuses one locked warm worktree and diff-gates all 7 local binaries + MarsCode-main.AppImage.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { parseCliArgs, type SyncCliOptions } from "./marscode-sync-cli.ts";
import {
  checkDesktopHost,
  detectHostGlibcVersion,
  listChangedFilesBetween,
  resolveHeadSha,
} from "./marscode-sync-host-git.ts";
import {
  acquireSyncLock,
  installNodeClis,
  ensureWarmWorktree,
  findCommandOnPath,
  readSyncState,
  runChecked,
  runCmd,
  saveSyncState,
  stageShipQueueVersion,
} from "./marscode-sync-install.ts";
import { syncInstalledDesignScan } from "./marscode-sync-design-scan.ts";
import {
  formatCiHostsDryRunLines,
  loadCiHostsForSync,
  runCiHostsSync,
} from "./marscode-sync-ci-hosts.ts";
import { parityFingerprint } from "./marscode-sync-parity.ts";
import {
  APP_IMAGE_TARGET_ID,
  SYNC_BINARY_TARGETS,
  buildDesktopArtifactEnv,
  planSync,
  prependPathDirs,
  recordParitySkips,
} from "./marscode-sync-plan.ts";
import {
  formatFleetDryRunLines,
  loadFleetDeployForSync,
  runFleetSync,
} from "./marscode-sync-fleet.ts";
import type { FleetHostSyncRecord } from "./marscode-sync-fleet-config.ts";
import {
  formatUpdateFeedDryRunLine,
  NIGHTLY_LINUX_MANIFEST_NAME,
} from "./marscode-sync-update-feed.ts";
import { runDesktopAndFeedPhase } from "./marscode-sync-update-feed-run.ts";

const DEFAULT_APP_IMAGE_NAME = "MarsCode-main.AppImage";

function log(message: string): void {
  process.stdout.write(`${message}\n`);
}

function logErr(message: string): void {
  process.stderr.write(`${message}\n`);
}

export function runSync(options: SyncCliOptions): void {
  const homeDir = NodeOS.homedir();
  const nodeBin = NodeFS.realpathSync(process.execPath);
  const headSha = resolveHeadSha(options);
  const statePath = NodePath.join(options.dataRoot, ".sync-state.json");
  const lockPath = NodePath.join(options.dataRoot, ".sync.lock");
  const syncWorktree = NodePath.join(options.dataRoot, "sync-worktree");
  const appImagePath = NodePath.join(options.appDir, DEFAULT_APP_IMAGE_NAME);
  const appShaPath = NodePath.join(options.appDir, `.${DEFAULT_APP_IMAGE_NAME}.sha`);

  const toolPath = prependPathDirs(process.env.PATH, [
    NodePath.join(homeDir, ".local", "share", "ship-queue-ci", "npm", "bin"),
    NodePath.join(homeDir, ".local", "share", "ship-queue-ci", "bin"),
    NodePath.join(homeDir, ".local", "share", "vite-plus", "bin"),
    NodePath.join(homeDir, ".vite-plus", "bin"),
    NodePath.join(homeDir, ".cargo", "bin"),
  ]);
  const toolEnv: Record<string, string> = {
    ...(process.env as Record<string, string>),
    PATH: toolPath,
    VP_GIT_HOOKS: "0",
  };

  // Every sync: a missing design scan comes back, and an older one of ours is replaced, from a
  // bundle that outlives the worktree's clean (built when there is none).
  const syncDesignScan = (): void =>
    syncInstalledDesignScan({
      places: { worktree: syncWorktree, dataRoot: options.dataRoot, libDir: options.libDir },
      prefix: options.prefix,
      build: () => {
        ensureWarmWorktree(options.primary, syncWorktree, headSha);
        runChecked("vp", ["run", "--filter", "@t3tools/playbook", "build:bundle"], {
          cwd: syncWorktree,
          env: toolEnv,
          inheritStdio: true,
        });
      },
      log,
      warn: logErr,
    });

  const execute = (): void => {
    const state = readSyncState(statePath);
    const existingAppSha = NodeFS.existsSync(appShaPath)
      ? NodeFS.readFileSync(appShaPath, "utf8").trim() || undefined
      : undefined;
    const existingBinaries = new Set<string>();
    for (const target of SYNC_BINARY_TARGETS) {
      if (NodeFS.existsSync(NodePath.join(options.binDir, target.binName))) {
        existingBinaries.add(target.binName);
      }
    }

    const fleetDeploy = loadFleetDeployForSync({
      configPath: options.fleetConfigPath,
      skipFleet: options.skipFleet,
      only: options.only,
      warn: logErr,
    });
    const fleetHosts = fleetDeploy.hosts;
    const updateFeed = fleetDeploy.updateFeed;
    const updateFeedManifestExists =
      updateFeed !== undefined &&
      NodeFS.existsSync(NodePath.join(updateFeed.dir, NIGHTLY_LINUX_MANIFEST_NAME));
    const ciHosts = loadCiHostsForSync({
      configPath: options.ciHostsConfigPath,
      skipCiHosts: options.skipCiHosts,
      only: options.only,
      warn: logErr,
    });
    const plan = planSync({
      headSha,
      state,
      existingAppSha,
      existingBinaries,
      appImageExists: NodeFS.existsSync(appImagePath),
      hasNodeModules: NodeFS.existsSync(NodePath.join(syncWorktree, "node_modules")),
      jobsBehind: options.jobsBehind,
      force: options.force,
      skipApp: options.skipApp,
      skipFleet: options.skipFleet,
      fleetHosts,
      updateFeed,
      updateFeedManifestExists,
      skipCiHosts: options.skipCiHosts,
      ciHosts,
      only: options.only,
      desktopHost: checkDesktopHost(options.appDir, toolPath),
      listChangedFiles: (fromSha) => listChangedFilesBetween(options.primary, fromSha, headSha),
      parityFingerprint,
    });

    if (options.dryRun) {
      log(
        `[dry-run] head=${headSha.slice(0, 10)} syncWorktree=${syncWorktree} install=${plan.needsInstall}`,
      );
      for (const item of plan.binaries) {
        const d = item.decision;
        const status = d.action === "build" ? `build (${d.reason})` : `skip (${d.reason})`;
        log(`[dry-run] ${item.target.binName} (${item.target.pkgRel}): ${status}`);
      }
      const appDesc =
        plan.appImage.action === "build"
          ? `build (${plan.appImage.reason}) -> ${appImagePath}`
          : `skip (${plan.appImage.reason}${plan.appImage.detail ? `: ${plan.appImage.detail}` : ""})`;
      log(`[dry-run] ${APP_IMAGE_TARGET_ID}: ${appDesc}`);
      if (updateFeed && plan.updateFeed) {
        log(formatUpdateFeedDryRunLine(updateFeed, plan.updateFeed));
      }
      for (const line of formatFleetDryRunLines(plan.fleet.hosts)) log(line);
      for (const line of formatCiHostsDryRunLines(plan.ciHosts.hosts)) log(line);
      return;
    }

    const feedAppBootstrapSrc =
      updateFeed &&
      plan.updateFeed?.action === "skip" &&
      state.updateFeed &&
      (options.installApp || !NodeFS.existsSync(appImagePath))
        ? NodePath.join(
            updateFeed.dir,
            `v${state.updateFeed.version}`,
            state.updateFeed.appImageFile,
          )
        : undefined;
    const canBootstrapFromFeed =
      feedAppBootstrapSrc !== undefined && NodeFS.existsSync(feedAppBootstrapSrc);

    if (
      !plan.needsWorktreeUpdate &&
      !plan.fleet.anyHostToSync &&
      !plan.ciHosts.anyHostToSync &&
      !canBootstrapFromFeed
    ) {
      const skipDetail =
        plan.updateFeed?.action === "skip" && plan.updateFeed.detail
          ? ` (${plan.updateFeed.detail})`
          : plan.appImage.action === "skip" && plan.appImage.detail
            ? ` (${plan.appImage.detail})`
            : "";
      log(`marscode-sync: nothing to rebuild at ${headSha.slice(0, 10)}${skipDetail}`);
      syncDesignScan();
      return;
    }

    const nextTargets: Record<string, string> = { ...state.targets };
    const nextParitySkips: Record<string, string> = { ...state.paritySkips };
    let nextInstallSha = state.installSha;
    let nextFleetArtifact = state.fleetArtifact;
    let nextUpdateFeed = state.updateFeed;
    const nextFleetHosts: Record<string, FleetHostSyncRecord> = { ...state.fleetHosts };
    const nextCiHosts: Record<string, string> = { ...state.ciHosts };
    const persist = (): void => {
      saveSyncState(statePath, {
        version: 1,
        installSha: nextInstallSha,
        targets: nextTargets,
        ...(Object.keys(nextParitySkips).length > 0 ? { paritySkips: nextParitySkips } : {}),
        ...(nextFleetArtifact ? { fleetArtifact: nextFleetArtifact } : {}),
        ...(nextUpdateFeed ? { updateFeed: nextUpdateFeed } : {}),
        ...(Object.keys(nextFleetHosts).length > 0 ? { fleetHosts: nextFleetHosts } : {}),
        ...(Object.keys(nextCiHosts).length > 0 ? { ciHosts: nextCiHosts } : {}),
      });
    };

    if (plan.needsWorktreeUpdate) {
      ensureWarmWorktree(options.primary, syncWorktree, headSha);
    }

    if (plan.needsInstall) {
      if (!findCommandOnPath("vp", toolPath)) {
        throw new Error(`marscode-sync: vp (Vite+) not found on PATH (${toolPath})`);
      }
      runChecked("vp", ["install", "--frozen-lockfile", "--ignore-scripts"], {
        cwd: syncWorktree,
        env: toolEnv,
        inheritStdio: true,
      });
      nextInstallSha = headSha;
      persist();
    }

    const dirtyClis = plan.binaries.filter(
      (b) => b.decision.action === "build" && b.target.kind === "vp-pack-cli",
    );
    if (dirtyClis.length > 0) {
      if (!options.skipBuild) {
        const filterArgs = dirtyClis.flatMap((item) => ["--filter", item.target.pkgName]);
        runChecked("vp", ["run", ...filterArgs, "build:bundle"], {
          cwd: syncWorktree,
          env: toolEnv,
          inheritStdio: true,
        });
      }
      const skipped = installNodeClis(
        syncWorktree,
        dirtyClis.map((item) => item.target),
        {
          binDir: options.binDir,
          libDir: options.libDir,
          nodeBin,
          log,
          warn: logErr,
          onInstalled: (target) => {
            if (target.stageShipQueue && !options.skipStage) {
              stageShipQueueVersion(headSha, {
                binDir: options.binDir,
                libDir: options.libDir,
                queueRoot: options.queueRoot,
              });
            }
            nextTargets[target.id] = headSha;
            delete nextParitySkips[target.id];
            persist();
          },
        },
      );
      const records = { targets: nextTargets, paritySkips: nextParitySkips };
      if (recordParitySkips(records, skipped, headSha, parityFingerprint)) persist();
    }

    syncDesignScan();

    const guardItem = plan.binaries.find((b) => b.target.kind === "guard-protocol")!;
    if (guardItem.decision.action === "build") {
      const guardInstaller = NodePath.join(
        syncWorktree,
        "packages/guard-protocol/scripts/install-guards.sh",
      );
      runChecked(
        "bash",
        [guardInstaller, "--bin-dir", options.binDir, "--lib-dir", options.guardLibDir],
        { cwd: syncWorktree, env: toolEnv, inheritStdio: true },
      );
      nextTargets[guardItem.target.id] = headSha;
      persist();
    }

    const hostGuardItem = plan.binaries.find((b) => b.target.kind === "host-guards")!;
    if (hostGuardItem.decision.action === "build") {
      if (!options.skipBuild) {
        runChecked("vp", ["run", "--filter", "@t3tools/host-guards", "build"], {
          cwd: syncWorktree,
          env: toolEnv,
          inheritStdio: true,
        });
      }
      const hostGuardInstaller = NodePath.join(
        syncWorktree,
        "packages/host-guards/scripts/install.sh",
      );
      runChecked("bash", [hostGuardInstaller, "--no-hooks", "--prefix", options.prefix], {
        cwd: syncWorktree,
        env: toolEnv,
        inheritStdio: true,
      });
      nextTargets[hostGuardItem.target.id] = headSha;
      persist();
    }

    if (plan.ciHosts.anyHostToSync) {
      const shipQueueBin = NodePath.join(options.binDir, "ship-queue");
      if (!NodeFS.existsSync(shipQueueBin)) {
        logErr(`marscode-sync: warning: skipped CI host sync: ${shipQueueBin} not found`);
      } else {
        runCiHostsSync({
          planned: plan.ciHosts.hosts,
          shipQueueBin,
          primary: options.primary,
          headSha,
          env: {
            ...toolEnv,
            SHIP_QUEUE_ROOT: options.queueRoot,
            SHIP_QUEUE_CI_HOSTS: options.ciHostsConfigPath,
          },
          log,
          warn: logErr,
          onHostSynced: (hostName, sha) => {
            nextCiHosts[hostName] = sha;
            persist();
          },
        });
      }
    }

    const desktopTmpDir = NodePath.join(options.dataRoot, ".tmp");
    const publishedFeedArtifact = runDesktopAndFeedPhase({
      updateFeed,
      updateFeedDecision: plan.updateFeed,
      appImageDecision: plan.appImage,
      fleetHosts,
      primary: options.primary,
      worktree: syncWorktree,
      dataRoot: options.dataRoot,
      headSha,
      previousArtifact: nextFleetArtifact,
      previousFeed: nextUpdateFeed,
      appImagePath,
      appShaPath,
      installApp: options.installApp,
      bootstrapFeedSrc: canBootstrapFromFeed ? feedAppBootstrapSrc : undefined,
      buildEnv: () =>
        buildDesktopArtifactEnv(toolEnv, {
          homeDir,
          tmpDir: desktopTmpDir,
          hostGlibcVersion: detectHostGlibcVersion(),
        }),
      log,
      runner: { runCmd, runChecked },
      onFeedPublished: (artifact, feed, feedHostRecords) => {
        nextFleetArtifact = artifact;
        nextUpdateFeed = feed;
        nextTargets[APP_IMAGE_TARGET_ID] = headSha;
        for (const [hostName, record] of feedHostRecords) {
          nextFleetHosts[hostName] = record;
        }
        persist();
      },
      onLegacyAppInstalled: () => {
        nextTargets[APP_IMAGE_TARGET_ID] = headSha;
        persist();
      },
    });

    if (plan.fleet.anyHostToSync) {
      const fleetTmp = NodePath.join(options.dataRoot, ".tmp");
      NodeFS.mkdirSync(fleetTmp, { recursive: true });
      try {
        runFleetSync({
          planned: plan.fleet.hosts,
          needsLinuxBuild: plan.fleet.needsLinuxBuild,
          primary: options.primary,
          worktree: syncWorktree,
          dataRoot: options.dataRoot,
          headSha,
          previousArtifact: nextFleetArtifact,
          prebuiltArtifact: publishedFeedArtifact,
          preferredVersion: nextUpdateFeed?.sha === headSha ? nextUpdateFeed.version : undefined,
          env: buildDesktopArtifactEnv(toolEnv, {
            homeDir,
            tmpDir: fleetTmp,
            hostGlibcVersion: detectHostGlibcVersion(),
          }),
          log,
          warn: logErr,
          onArtifactBuilt: (artifact) => {
            nextFleetArtifact = artifact;
            persist();
          },
          onHostSynced: (hostName, record) => {
            nextFleetHosts[hostName] = record;
            persist();
          },
        });
      } finally {
        NodeFS.rmSync(fleetTmp, { recursive: true, force: true });
      }
    }

    let advanced = false;
    for (const item of plan.binaries) {
      if (item.decision.action === "skip" && item.decision.reason === "unchanged") {
        nextTargets[item.target.id] = headSha;
        advanced = true;
      }
    }
    if (plan.appImage.action === "skip" && plan.appImage.reason === "unchanged") {
      nextTargets[APP_IMAGE_TARGET_ID] = headSha;
      advanced = true;
    }
    if (
      plan.updateFeed?.action === "skip" &&
      plan.updateFeed.reason === "unchanged" &&
      nextUpdateFeed
    ) {
      nextUpdateFeed = { ...nextUpdateFeed, sha: headSha };
      nextTargets[APP_IMAGE_TARGET_ID] = headSha;
      advanced = true;
    }
    for (const entry of plan.fleet.hosts) {
      const existing = nextFleetHosts[entry.host.name];
      if (entry.decision.action === "skip" && entry.decision.reason === "unchanged" && existing) {
        nextFleetHosts[entry.host.name] = { ...existing, sha: headSha };
        advanced = true;
      }
    }
    for (const entry of plan.ciHosts.hosts) {
      if (entry.decision.action === "skip" && entry.decision.reason === "unchanged") {
        nextCiHosts[entry.host.name] = headSha;
        advanced = true;
      }
    }
    if (advanced) persist();
  };

  if (options.dryRun) {
    execute();
    return;
  }

  const release = acquireSyncLock(lockPath);
  try {
    execute();
  } finally {
    release();
  }
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url));

if (isEntrypoint) {
  try {
    runSync(parseCliArgs(process.argv.slice(2)));
  } catch (err) {
    logErr(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
