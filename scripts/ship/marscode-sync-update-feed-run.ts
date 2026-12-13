// Executes the desktop AppImage / unified HTTPS update-feed build & publish phase for marscode-sync.
// oxlint-disable effecttsgo/node-builtin-import -- Standalone post-merge script runs from extracted base tree without Effect/node_modules.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  ensureLinuxServerArchive,
  readDatabaseMigrationAtSha,
  readDesktopVersionAtSha,
  utcDate,
  utcSecondsOfDay,
} from "./marscode-sync-fleet-build.ts";
import {
  chooseFleetVersion,
  type FleetArtifactRecord,
  type FleetHostConfig,
  type FleetHostSyncRecord,
  type UpdateFeedConfig,
  type UpdateFeedRecord,
} from "./marscode-sync-fleet-config.ts";
import { assertValidSha, assertValidVersion } from "./marscode-sync-fleet-scripts.ts";
import type { CommandRunner } from "./marscode-sync-fleet.ts";
import { findBuiltAppImage, validateAndSwapAppImage } from "./marscode-sync-install.ts";
import type { TargetDecision } from "./marscode-sync-plan.ts";
import {
  compareNightlyVersions,
  newerNightlyVersion,
  publishUpdateFeedRelease,
} from "./marscode-sync-update-feed.ts";

/** Builds desktop AppImage + linux-x64 server archive under one unified nightly version and publishes to `updateFeed`. */
export function runUpdateFeedSync(input: {
  readonly updateFeed: UpdateFeedConfig;
  readonly primary: string;
  readonly worktree: string;
  readonly dataRoot: string;
  readonly headSha: string;
  readonly previousArtifact?: FleetArtifactRecord | undefined;
  readonly previousFeed?: UpdateFeedRecord | undefined;
  readonly appImagePath: string;
  readonly appShaPath: string;
  readonly installApp: boolean;
  readonly env: Readonly<Record<string, string>>;
  readonly log: (message: string) => void;
  readonly date?: string | undefined;
  readonly runner: CommandRunner;
  readonly skipVersionProbe?: boolean;
}): { readonly artifact: FleetArtifactRecord; readonly feed: UpdateFeedRecord } {
  const sha = assertValidSha(input.headSha);
  const canReuseCachedArchive =
    input.previousArtifact?.sha === sha &&
    NodeFS.existsSync(input.previousArtifact.archivePath) &&
    (input.previousFeed === undefined ||
      compareNightlyVersions(input.previousArtifact.version, input.previousFeed.version) > 0);
  const version = assertValidVersion(
    canReuseCachedArchive
      ? input.previousArtifact!.version
      : chooseFleetVersion({
          desktopVersion: readDesktopVersionAtSha({
            primary: input.primary,
            worktree: input.worktree,
            headSha: sha,
            runner: input.runner,
          }),
          previousVersion: newerNightlyVersion(
            input.previousFeed?.version,
            input.previousArtifact?.version,
          ),
          date: input.date ?? utcDate(),
          minSeq: input.date === undefined ? utcSecondsOfDay() : undefined,
        }),
  );

  const desktopOutputDir = NodePath.join(input.dataRoot, ".tmp", `desktop-feed-${process.pid}`);
  NodeFS.rmSync(desktopOutputDir, { recursive: true, force: true });
  NodeFS.mkdirSync(desktopOutputDir, { recursive: true });
  try {
    input.runner.runChecked(
      "node",
      [
        "scripts/build-desktop-artifact.ts",
        "--platform",
        "linux",
        "--target",
        "AppImage",
        "--arch",
        "x64",
        "--build-version",
        version,
        "--output-dir",
        desktopOutputDir,
      ],
      {
        cwd: input.worktree,
        env: { ...input.env, T3CODE_DESKTOP_UPDATE_FEED_URL: input.updateFeed.url },
        inheritStdio: true,
      },
    );

    const artifact = ensureLinuxServerArchive({
      primary: input.primary,
      worktree: input.worktree,
      dataRoot: input.dataRoot,
      headSha: sha,
      version,
      previousArtifact: input.previousArtifact,
      env: input.env,
      log: input.log,
      date: input.date,
      runner: input.runner,
    });

    const feed = publishUpdateFeedRelease({
      feedDir: input.updateFeed.dir,
      version,
      sha,
      desktopOutputDir,
      cliArchivePath: artifact.archivePath,
      databaseMigration: readDatabaseMigrationAtSha({
        primary: input.primary,
        headSha: sha,
        runner: input.runner,
      }),
      keepReleases: input.updateFeed.keepReleases,
      skipVersionProbe: input.skipVersionProbe,
    });

    if (input.installApp || !NodeFS.existsSync(input.appImagePath)) {
      validateAndSwapAppImage({
        sourcePath: NodePath.join(input.updateFeed.dir, `v${version}`, feed.appImageFile),
        destPath: input.appImagePath,
        shaPath: input.appShaPath,
        sha,
        skipVersionProbe: true,
      });
      input.log(
        `marscode-sync: installed ${input.appImagePath} (${version}) at ${sha.slice(0, 10)}`,
      );
    }
    input.log(
      `marscode-sync: published update feed ${version} at ${sha.slice(0, 10)} (${input.updateFeed.url})`,
    );
    return { artifact, feed };
  } finally {
    NodeFS.rmSync(desktopOutputDir, { recursive: true, force: true });
  }
}

/** Runs either the unified update-feed phase or the legacy standalone local AppImage build. */
export function runDesktopAndFeedPhase(input: {
  readonly updateFeed?: UpdateFeedConfig | undefined;
  readonly updateFeedDecision?: TargetDecision | undefined;
  readonly appImageDecision: TargetDecision;
  readonly fleetHosts: ReadonlyArray<FleetHostConfig>;
  readonly primary: string;
  readonly worktree: string;
  readonly dataRoot: string;
  readonly headSha: string;
  readonly previousArtifact?: FleetArtifactRecord | undefined;
  readonly previousFeed?: UpdateFeedRecord | undefined;
  readonly appImagePath: string;
  readonly appShaPath: string;
  readonly installApp: boolean;
  readonly bootstrapFeedSrc?: string | undefined;
  readonly buildEnv: () => Record<string, string>;
  readonly log: (message: string) => void;
  readonly runner: CommandRunner;
  readonly onFeedPublished: (
    artifact: FleetArtifactRecord,
    feed: UpdateFeedRecord,
    feedHostRecords: ReadonlyArray<readonly [string, FleetHostSyncRecord]>,
  ) => void;
  readonly onLegacyAppInstalled: () => void;
}): FleetArtifactRecord | undefined {
  if (input.updateFeed && input.updateFeedDecision?.action === "build") {
    const tmpDir = NodePath.join(input.dataRoot, ".tmp");
    NodeFS.mkdirSync(tmpDir, { recursive: true });
    try {
      const result = runUpdateFeedSync({
        updateFeed: input.updateFeed,
        primary: input.primary,
        worktree: input.worktree,
        dataRoot: input.dataRoot,
        headSha: input.headSha,
        previousArtifact: input.previousArtifact,
        previousFeed: input.previousFeed,
        appImagePath: input.appImagePath,
        appShaPath: input.appShaPath,
        installApp: input.installApp,
        env: input.buildEnv(),
        log: input.log,
        runner: input.runner,
      });
      const feedHosts = input.fleetHosts
        .filter((host) => host.delivery === "feed" && host.kind === "linux-x64-server")
        .map((host) => [host.name, { sha: input.headSha, version: result.feed.version }] as const);
      input.onFeedPublished(result.artifact, result.feed, feedHosts);
      return result.artifact;
    } finally {
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
  if (input.bootstrapFeedSrc && input.previousFeed) {
    validateAndSwapAppImage({
      sourcePath: input.bootstrapFeedSrc,
      destPath: input.appImagePath,
      shaPath: input.appShaPath,
      sha: input.previousFeed.sha,
    });
    input.log(
      `marscode-sync: installed ${input.appImagePath} (${input.previousFeed.version}) from update feed`,
    );
    return undefined;
  }
  if (input.updateFeedDecision?.reason === "burst-coalesced") {
    input.log(`marscode-sync: deferred update feed (${input.updateFeedDecision.detail})`);
  } else if (input.updateFeedDecision?.reason === "non-desktop-host") {
    input.log(`marscode-sync: skipped update feed (${input.updateFeedDecision.detail})`);
  }

  if (input.appImageDecision.action === "build") {
    const tmpDir = NodePath.join(input.dataRoot, ".tmp");
    NodeFS.mkdirSync(tmpDir, { recursive: true });
    try {
      input.runner.runChecked("vp", ["run", "dist:desktop:linux"], {
        cwd: input.worktree,
        env: input.buildEnv(),
        inheritStdio: true,
      });
      validateAndSwapAppImage({
        sourcePath: findBuiltAppImage(input.worktree),
        destPath: input.appImagePath,
        shaPath: input.appShaPath,
        sha: input.headSha,
      });
      input.onLegacyAppInstalled();
      input.log(`marscode-sync: installed ${input.appImagePath} at ${input.headSha.slice(0, 10)}`);
    } finally {
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    }
  } else if (input.appImageDecision.reason === "burst-coalesced") {
    input.log(`marscode-sync: deferred AppImage rebuild (${input.appImageDecision.detail})`);
  } else if (input.appImageDecision.reason === "non-desktop-host") {
    input.log(`marscode-sync: skipped AppImage (${input.appImageDecision.detail})`);
  }
  return undefined;
}
