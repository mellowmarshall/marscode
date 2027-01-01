// oxlint-disable effecttsgo/node-builtin-import -- Standalone post-merge Nitro Android signed APK runner runs without Effect/node_modules.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { prependPathDirs } from "./marscode-sync-desktop-env.ts";
import { utcDate, utcSecondsOfDay } from "./marscode-sync-fleet-build.ts";
import { chooseFleetVersion, type UpdateFeedConfig } from "./marscode-sync-fleet-config.ts";
import { assertValidSha, assertValidVersion } from "./marscode-sync-fleet-scripts.ts";
import type { CommandRunner } from "./marscode-sync-fleet.ts";
import {
  KEYSTORE_REQUIRED_KEYS,
  parseKeystoreEnvFile,
  publishMobileAndroidApk,
  readPublishedMobileManifest,
  verifySignedReleaseApk,
} from "./marscode-sync-mobile-android-apk.ts";
import type {
  MobileAndroidConfig,
  MobileAndroidRecord,
} from "./marscode-sync-mobile-android-config.ts";
import { mobileAndroidFeedDir } from "./marscode-sync-mobile-android-config.ts";
import type { TargetDecision } from "./marscode-sync-plan.ts";
import { compareNightlyVersions } from "./marscode-sync-update-feed.ts";

const NITRO_KEYSTORE_KEYS = [
  "NITRO_ANDROID_KEYSTORE_PATH",
  "NITRO_ANDROID_KEYSTORE_PASSWORD",
  "NITRO_ANDROID_KEY_ALIAS",
  "NITRO_ANDROID_KEY_PASSWORD",
] as const;

const KEYSTORE_ENV_MAP = [
  ["T3CODE_ANDROID_KEYSTORE_PATH", "NITRO_ANDROID_KEYSTORE_PATH"],
  ["T3CODE_ANDROID_KEYSTORE_PASSWORD", "NITRO_ANDROID_KEYSTORE_PASSWORD"],
  ["T3CODE_ANDROID_KEY_ALIAS", "NITRO_ANDROID_KEY_ALIAS"],
  ["T3CODE_ANDROID_KEY_PASSWORD", "NITRO_ANDROID_KEY_PASSWORD"],
] as const;

function newerNightlyVersion(
  left: string | undefined,
  right: string | undefined,
): string | undefined {
  if (!left) return right;
  if (!right) return left;
  return compareNightlyVersions(left, right) >= 0 ? left : right;
}

export function parseFingerprintOutput(stdout: string): string {
  const trimmed = stdout.trim();
  if (/^[a-f0-9]{16,128}$/i.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  const start = trimmed.indexOf("{");
  if (start !== -1) {
    const parsed = JSON.parse(trimmed.slice(start)) as { readonly hash?: unknown };
    if (typeof parsed.hash === "string" && /^[a-f0-9]{16,128}$/i.test(parsed.hash.trim())) {
      return parsed.hash.trim().toLowerCase();
    }
  }
  throw new Error("marscode-sync: native-fingerprint returned an invalid hash");
}

function findCmakeBinDirs(androidSdkDir: string): string[] {
  const cmakeDir = NodePath.join(androidSdkDir, "cmake");
  if (!NodeFS.existsSync(cmakeDir)) return [];
  return NodeFS.readdirSync(cmakeDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .toSorted((left, right) => right.localeCompare(left, undefined, { numeric: true }))
    .map((version) => NodePath.join(cmakeDir, version, "bin"))
    .filter((binDir) => NodeFS.existsSync(binDir));
}

export function buildMobileAndroidEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  _updateFeed: UpdateFeedConfig,
  config: MobileAndroidConfig,
  options: {
    readonly keystoreEnv?: Readonly<Record<string, string>> | undefined;
  } = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined) env[key] = value;
  }
  for (const key of KEYSTORE_REQUIRED_KEYS) {
    delete env[key];
  }
  for (const key of NITRO_KEYSTORE_KEYS) {
    delete env[key];
  }
  env.ANDROID_HOME = config.androidSdkDir;
  env.ANDROID_SDK_ROOT = config.androidSdkDir;
  env.JAVA_HOME = config.javaHome;
  const nodeOptions = env.NODE_OPTIONS?.trim() ?? "";
  if (!nodeOptions.includes("--dns-result-order=")) {
    env.NODE_OPTIONS = nodeOptions
      ? `${nodeOptions} --dns-result-order=ipv4first`
      : "--dns-result-order=ipv4first";
  }
  if (options.keystoreEnv) {
    for (const [sourceKey, targetKey] of KEYSTORE_ENV_MAP) {
      const value = options.keystoreEnv[sourceKey];
      if (value) env[targetKey] = value;
    }
  }
  env.PATH = prependPathDirs(env.PATH, [
    NodePath.join(config.javaHome, "bin"),
    NodePath.join(config.androidSdkDir, "platform-tools"),
    ...findCmakeBinDirs(config.androidSdkDir),
  ]);
  return env;
}

function readOptionalFile(filePath: string): string | null {
  try {
    return NodeFS.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function readMobileBaseVersion(worktree: string): string {
  const appConfigPath = NodePath.join(worktree, "apps", "mobile", "app.config.ts");
  if (!NodeFS.existsSync(appConfigPath)) return "2.3.0";
  const raw = NodeFS.readFileSync(appConfigPath, "utf8");
  const match = /^ {2}version: repoEnv\.T3CODE_MOBILE_VERSION \?\? "([^"]+)"/m.exec(raw);
  return match?.[1]?.trim() || "2.3.0";
}

export function runMobileAndroidSync(input: {
  readonly updateFeed: UpdateFeedConfig;
  readonly config: MobileAndroidConfig;
  readonly worktree: string;
  readonly dataRoot: string;
  readonly headSha: string;
  readonly previous?: MobileAndroidRecord | undefined;
  readonly force: boolean;
  readonly env: Readonly<Record<string, string>>;
  readonly log: (message: string) => void;
  readonly date?: string | undefined;
  readonly runner: CommandRunner;
}): MobileAndroidRecord {
  const sha = assertValidSha(input.headSha);
  const mobileDir = NodePath.join(input.worktree, "apps", "mobile-nitro");
  const androidDir = NodePath.join(mobileDir, "android");
  const baseEnv = buildMobileAndroidEnv(input.env, input.updateFeed, input.config);

  const fpRes = input.runner.runCmd("node", ["scripts/native-fingerprint.ts", "android"], {
    cwd: mobileDir,
    env: baseEnv,
  });
  if (fpRes.status !== 0) {
    throw new Error(
      `marscode-sync: native-fingerprint failed (exit ${fpRes.status}): ${fpRes.stderr || fpRes.stdout}`,
    );
  }
  const fingerprint = parseFingerprintOutput(fpRes.stdout);

  const feedDir = mobileAndroidFeedDir(input.updateFeed, input.config);
  const publishedManifest = readPublishedMobileManifest(feedDir);
  const keystoreEnv = parseKeystoreEnvFile(input.config.keystoreEnvFile);
  const version = assertValidVersion(
    chooseFleetVersion({
      desktopVersion: readMobileBaseVersion(input.worktree),
      previousVersion: newerNightlyVersion(publishedManifest?.version, input.previous?.version),
      date: input.date ?? utcDate(),
      minSeq: input.date === undefined ? utcSecondsOfDay() : undefined,
    }),
  );
  const versionCode =
    Math.max(input.previous?.versionCode ?? 0, publishedManifest?.versionCode ?? 0) + 1;
  const gradleEnv = buildMobileAndroidEnv(input.env, input.updateFeed, input.config, {
    keystoreEnv,
  });

  const builtApk = NodePath.join(
    androidDir,
    "app",
    "build",
    "outputs",
    "apk",
    "release",
    "app-release.apk",
  );
  NodeFS.rmSync(builtApk, { force: true });

  const nitroAndroidDir = NodePath.join(mobileDir, ".nitro", "android");
  const pathsPropsPath = NodePath.join(nitroAndroidDir, "paths.properties");
  const configCmakePath = NodePath.join(nitroAndroidDir, "config.cmake");
  const prevPathsProps = readOptionalFile(pathsPropsPath);
  const prevConfigCmake = readOptionalFile(configCmakePath);

  input.runner.runChecked("vp", ["run", "--filter", "@t3tools/mobile-nitro", "prepare:native"], {
    cwd: input.worktree,
    env: baseEnv,
    inheritStdio: true,
  });

  const nextPathsProps = readOptionalFile(pathsPropsPath);
  const nextConfigCmake = readOptionalFile(configCmakePath);
  const runtimeBuildDir = NodePath.join(nitroAndroidDir, "runtime-build");
  if (
    (prevPathsProps !== null && prevPathsProps !== nextPathsProps) ||
    (prevConfigCmake !== null && prevConfigCmake !== nextConfigCmake)
  ) {
    NodeFS.rmSync(NodePath.join(nitroAndroidDir, "cxx"), { recursive: true, force: true });
    NodeFS.rmSync(runtimeBuildDir, { recursive: true, force: true });
    input.log("marscode-sync: invalidated Android native cache (framework paths changed)");
  }

  // Force `:runtime:bundleReleaseJavaScript` to re-bundle workspace JS packages (excluded from
  // Gradle's input fileTree under node_modules) while keeping `NitroUIFramework.c` intact so
  // unchanged framework code preserves its mtime and skips C++ recompilation.
  NodeFS.rmSync(NodePath.join(runtimeBuildDir, "generated", "nitroUI", "assets", "release"), {
    recursive: true,
    force: true,
  });
  NodeFS.rmSync(
    NodePath.join(runtimeBuildDir, "generated", "nitroUI", "sourcemaps", "release", "main.hbc.map"),
    { force: true },
  );

  input.runner.runChecked(
    NodePath.join(androidDir, "gradlew"),
    [
      "--no-daemon",
      ":app:assembleRelease",
      `-PnitroApplicationId=${input.config.androidPackage}`,
      `-PnitroAppName=${input.config.appName}`,
      `-PnitroScheme=${input.config.scheme}`,
      `-PnitroVersionCode=${versionCode}`,
      `-PnitroVersionName=${version}`,
      `-PnitroUIAbis=${input.config.abi}`,
    ],
    { cwd: androidDir, env: gradleEnv, inheritStdio: true },
  );

  if (!NodeFS.existsSync(builtApk)) {
    throw new Error(`marscode-sync: expected signed release APK at ${builtApk}`);
  }
  verifySignedReleaseApk(builtApk, input.config.androidSdkDir, input.runner, baseEnv);

  const published = publishMobileAndroidApk({
    updateFeed: input.updateFeed,
    config: input.config,
    sourceApkPath: builtApk,
    version,
    versionCode,
    sha,
    fingerprint,
  });
  input.log(
    `marscode-sync: published signed Nitro Android APK ${version} (code ${versionCode}, fp ${fingerprint.slice(0, 10)}) -> ${input.updateFeed.url}/${input.config.apkSubdir}`,
  );

  return {
    sha,
    version,
    versionCode,
    fingerprint,
    apkFile: published.apkFile,
  };
}

export function isMobileAndroidExplicitlySelected(
  only: ReadonlySet<string> | null | undefined,
): boolean {
  return (
    only !== null &&
    only !== undefined &&
    (only.has("mobile-android") || only.has("mobile") || only.has("android"))
  );
}

export function runMobileAndroidPhase(input: {
  readonly updateFeed?: UpdateFeedConfig | undefined;
  readonly config?: MobileAndroidConfig | undefined;
  readonly decision?: TargetDecision | undefined;
  readonly worktree: string;
  readonly dataRoot: string;
  readonly headSha: string;
  readonly previous?: MobileAndroidRecord | undefined;
  readonly force: boolean;
  readonly only?: ReadonlySet<string> | null | undefined;
  readonly env: Readonly<Record<string, string>>;
  readonly log: (message: string) => void;
  readonly warn?: ((message: string) => void) | undefined;
  readonly runner: CommandRunner;
  readonly onSynced: (record: MobileAndroidRecord) => void;
}): void {
  if (input.updateFeed && input.config && input.decision?.action === "build") {
    try {
      const record = runMobileAndroidSync({
        updateFeed: input.updateFeed,
        config: input.config,
        worktree: input.worktree,
        dataRoot: input.dataRoot,
        headSha: input.headSha,
        previous: input.previous,
        force: input.force,
        env: input.env,
        log: input.log,
        runner: input.runner,
      });
      input.onSynced(record);
    } catch (err) {
      if (isMobileAndroidExplicitlySelected(input.only)) throw err;
      const warn = input.warn ?? input.log;
      warn(
        `marscode-sync: warning: mobile-android sync failed (desktop and fleet unaffected): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return;
  }
  if (input.decision?.reason === "burst-coalesced") {
    input.log(`marscode-sync: deferred mobile-android (${input.decision.detail})`);
  } else if (input.decision?.reason === "non-desktop-host") {
    input.log(`marscode-sync: skipped mobile-android (${input.decision.detail})`);
  }
}
