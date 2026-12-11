// @effect-diagnostics nodeBuiltinImport:off - Standalone post-merge Android APK + signed EAS OTA runner runs without Effect/node_modules.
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
  withAndroidGradleCache,
} from "./marscode-sync-mobile-android-apk.ts";
import {
  mobileAndroidFeedDir,
  type MobileAndroidConfig,
  type MobileAndroidRecord,
} from "./marscode-sync-mobile-android-config.ts";
import type { TargetDecision } from "./marscode-sync-plan.ts";
import { compareNightlyVersions } from "./marscode-sync-update-feed.ts";

const STRIPPED_HOST_ENV_KEYS = [
  "T3CODE_MOBILE_VERSION",
  "T3CODE_MOBILE_ANDROID_VERSION_CODE",
  "MOBILE_VERSION_POLICY",
  "T3CODE_MOBILE_UPDATES_ENABLED",
  "EXPO_UPDATES_FINGERPRINT_OVERRIDE",
  "EXPO_UPDATES_WORKFLOW_OVERRIDE",
  "T3CODE_IOS_PERSONAL_TEAM",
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
  const start = stdout.indexOf("{");
  if (start === -1) {
    throw new Error("marscode-sync: fingerprint:generate produced no JSON output");
  }
  const parsed = JSON.parse(stdout.slice(start)) as { readonly hash?: unknown };
  if (typeof parsed.hash !== "string" || !/^[a-f0-9]{16,128}$/i.test(parsed.hash.trim())) {
    throw new Error("marscode-sync: fingerprint:generate returned an invalid hash");
  }
  return parsed.hash.trim();
}

export function buildMobileAndroidEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  config: MobileAndroidConfig,
  options: {
    readonly version?: string | undefined;
    readonly versionCode?: number | undefined;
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
  for (const key of STRIPPED_HOST_ENV_KEYS) {
    delete env[key];
  }
  env.APP_VARIANT = "production";
  env.T3CODE_MOBILE_UPDATES_ENABLED = "1";
  env.EXPO_NO_GIT_STATUS = "1";
  env.EXPO_NO_TYPESCRIPT_SETUP = "1";
  env.ANDROID_HOME = config.androidSdkDir;
  env.ANDROID_SDK_ROOT = config.androidSdkDir;
  env.JAVA_HOME = config.javaHome;
  env.T3CODE_MOBILE_APP_NAME = config.appName;
  env.T3CODE_MOBILE_SLUG = config.slug;
  env.T3CODE_MOBILE_SCHEME = config.scheme;
  env.T3CODE_MOBILE_ANDROID_PACKAGE = config.androidPackage;
  env.T3CODE_MOBILE_EAS_OWNER = config.easOwner;
  env.T3CODE_MOBILE_EAS_PROJECT_ID = config.easProjectId;
  env.T3CODE_MOBILE_UPDATES_URL = `https://u.expo.dev/${config.easProjectId}`;
  env.T3CODE_MOBILE_UPDATES_CHANNEL = config.channel;
  env.T3CODE_MOBILE_CODE_SIGNING_CERTIFICATE = config.codeSigningCertificate;
  env.T3CODE_MOBILE_CODE_SIGNING_KEY_ID = config.codeSigningKeyId;
  if (options.version !== undefined) {
    env.T3CODE_MOBILE_VERSION = options.version;
  }
  if (options.versionCode !== undefined) {
    env.T3CODE_MOBILE_ANDROID_VERSION_CODE = String(options.versionCode);
  }
  if (options.keystoreEnv) {
    for (const key of KEYSTORE_REQUIRED_KEYS) {
      const value = options.keystoreEnv[key];
      if (value) env[key] = value;
    }
  }
  env.PATH = prependPathDirs(env.PATH, [
    NodePath.join(config.javaHome, "bin"),
    NodePath.join(config.androidSdkDir, "platform-tools"),
  ]);
  return env;
}

function readMobileBaseVersion(worktree: string): string {
  const appConfigPath = NodePath.join(worktree, "apps", "mobile", "app.config.ts");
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
  const mobileDir = NodePath.join(input.worktree, "apps", "mobile");
  const baseEnv = buildMobileAndroidEnv(input.env, input.config);

  const fpRes = input.runner.runCmd(
    "vp",
    ["exec", "fingerprint", "fingerprint:generate", "--platform", "android"],
    { cwd: mobileDir, env: baseEnv },
  );
  if (fpRes.status !== 0) {
    throw new Error(
      `marscode-sync: fingerprint:generate failed (exit ${fpRes.status}): ${fpRes.stderr || fpRes.stdout}`,
    );
  }
  const fingerprint = parseFingerprintOutput(fpRes.stdout);

  const feedDir = mobileAndroidFeedDir(input.updateFeed, input.config);
  const publishedManifest = readPublishedMobileManifest(feedDir);
  const reusable =
    publishedManifest &&
    publishedManifest.fingerprint === fingerprint &&
    NodeFS.existsSync(
      NodePath.join(feedDir, `v${publishedManifest.version}`, publishedManifest.apkFile),
    )
      ? publishedManifest
      : undefined;

  let version = reusable?.version ?? input.previous?.version ?? "";
  let versionCode = reusable?.versionCode ?? input.previous?.versionCode ?? 0;
  let apkFile = reusable?.apkFile ?? input.previous?.apkFile ?? "";

  if (input.force || !reusable) {
    const keystoreEnv = parseKeystoreEnvFile(input.config.keystoreEnvFile);
    version = assertValidVersion(
      chooseFleetVersion({
        desktopVersion: readMobileBaseVersion(input.worktree),
        previousVersion: newerNightlyVersion(publishedManifest?.version, input.previous?.version),
        date: input.date ?? utcDate(),
        minSeq: input.date === undefined ? utcSecondsOfDay() : undefined,
      }),
    );
    versionCode =
      Math.max(input.previous?.versionCode ?? 0, publishedManifest?.versionCode ?? 0) + 1;
    const prebuildEnv = buildMobileAndroidEnv(input.env, input.config, {
      version,
      versionCode,
    });
    const gradleEnv = buildMobileAndroidEnv(input.env, input.config, {
      version,
      versionCode,
      keystoreEnv,
    });
    const androidDir = NodePath.join(mobileDir, "android");
    const gradleCacheDir = NodePath.join(input.dataRoot, "mobile-android-gradle-cache");

    withAndroidGradleCache(
      mobileDir,
      gradleCacheDir,
      () => {
        input.runner.runChecked(
          "vp",
          ["exec", "expo", "prebuild", "--clean", "--platform", "android", "--no-install"],
          { cwd: mobileDir, env: prebuildEnv, inheritStdio: true },
        );
      },
      () => {
        input.runner.runChecked(
          NodePath.join(androidDir, "gradlew"),
          [
            "app:assembleRelease",
            `-PreactNativeArchitectures=${input.config.abi}`,
            "-x",
            "lintVitalAnalyzeRelease",
            "-x",
            "lintVitalRelease",
          ],
          { cwd: androidDir, env: gradleEnv, inheritStdio: true },
        );

        const builtApk = NodePath.join(
          androidDir,
          "app",
          "build",
          "outputs",
          "apk",
          "release",
          "app-release.apk",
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
        apkFile = published.apkFile;
      },
    );
    input.log(
      `marscode-sync: published signed Android APK ${version} (code ${versionCode}, fp ${fingerprint.slice(0, 10)}) -> ${input.updateFeed.url}/${input.config.apkSubdir}`,
    );
  } else {
    input.log(
      `marscode-sync: Android native fingerprint unchanged (${fingerprint.slice(0, 10)}); reusing APK ${version}`,
    );
  }

  input.runner.runChecked(
    "npx",
    [
      "--yes",
      "eas-cli",
      "update",
      "--channel",
      input.config.channel,
      "--platform",
      "android",
      "--environment",
      input.config.environment,
      "--private-key-path",
      input.config.codeSigningPrivateKey,
      "--non-interactive",
      "--message",
      `${sha.slice(0, 10)} ${version}`,
    ],
    { cwd: mobileDir, env: baseEnv, inheritStdio: true },
  );
  input.log(
    `marscode-sync: published code-signed EAS OTA on channel ${input.config.channel} at ${sha.slice(0, 10)} (fp ${fingerprint.slice(0, 10)})`,
  );

  return {
    sha,
    version,
    versionCode,
    fingerprint,
    apkFile,
    otaSha: sha,
  };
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
  readonly env: Readonly<Record<string, string>>;
  readonly log: (message: string) => void;
  readonly runner: CommandRunner;
  readonly onSynced: (record: MobileAndroidRecord) => void;
}): void {
  if (input.updateFeed && input.config && input.decision?.action === "build") {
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
    return;
  }
  if (input.decision?.reason === "burst-coalesced") {
    input.log(`marscode-sync: deferred mobile-android (${input.decision.detail})`);
  } else if (input.decision?.reason === "non-desktop-host") {
    input.log(`marscode-sync: skipped mobile-android (${input.decision.detail})`);
  }
}
