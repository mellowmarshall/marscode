// oxlint-disable effecttsgo/node-builtin-import -- Standalone post-merge Android APK + self-hosted signed OTA runner runs without Effect/node_modules.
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
  mobileAndroidOtaUrl,
  type MobileAndroidConfig,
  type MobileAndroidRecord,
} from "./marscode-sync-mobile-android-config.ts";
import {
  parseExpoConfigJson,
  publishMobileAndroidOta,
} from "./marscode-sync-mobile-android-ota.ts";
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
  updateFeed: UpdateFeedConfig,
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
  env.T3CODE_MOBILE_UPDATES_URL = mobileAndroidOtaUrl(updateFeed, config);
  env.T3CODE_MOBILE_UPDATES_CHANNEL = config.channel;
  env.T3CODE_MOBILE_CODE_SIGNING_CERTIFICATE = config.codeSigningCertificate;
  env.T3CODE_MOBILE_CODE_SIGNING_KEY_ID = config.codeSigningKeyId;
  const nodeOptions = env.NODE_OPTIONS?.trim() ?? "";
  if (!nodeOptions.includes("--dns-result-order=")) {
    env.NODE_OPTIONS = nodeOptions
      ? `${nodeOptions} --dns-result-order=ipv4first`
      : "--dns-result-order=ipv4first";
  }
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
  const baseEnv = buildMobileAndroidEnv(input.env, input.updateFeed, input.config);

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
    const prebuildEnv = buildMobileAndroidEnv(input.env, input.updateFeed, input.config, {
      version,
      versionCode,
    });
    const gradleEnv = buildMobileAndroidEnv(input.env, input.updateFeed, input.config, {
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
            "--no-daemon",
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

  const otaEnv = buildMobileAndroidEnv(input.env, input.updateFeed, input.config, {
    version,
    versionCode,
  });
  const configRes = input.runner.runCmd(
    "vp",
    ["exec", "expo", "config", "--type", "public", "--json"],
    {
      cwd: mobileDir,
      env: otaEnv,
    },
  );
  if (configRes.status !== 0) {
    throw new Error(
      `marscode-sync: expo config --type public --json failed (exit ${configRes.status}): ${configRes.stderr || configRes.stdout}`,
    );
  }
  const expoClientConfig = parseExpoConfigJson(configRes.stdout);

  const exportDir = NodePath.join(input.dataRoot, ".tmp", `mobile-ota-${process.pid}`);
  NodeFS.rmSync(exportDir, { recursive: true, force: true });
  NodeFS.mkdirSync(exportDir, { recursive: true });
  let otaUpdateId: string;
  try {
    input.runner.runChecked(
      "vp",
      ["exec", "expo", "export", "--platform", "android", "--output-dir", exportDir],
      { cwd: mobileDir, env: otaEnv, inheritStdio: true },
    );
    const ota = publishMobileAndroidOta({
      updateFeed: input.updateFeed,
      config: input.config,
      exportDir,
      fingerprint,
      sha,
      version,
      expoClientConfig,
      pinnedFingerprints: publishedManifest?.fingerprint
        ? [publishedManifest.fingerprint]
        : undefined,
    });
    otaUpdateId = ota.updateId;
    input.log(
      `marscode-sync: published self-hosted signed Android OTA ${ota.updateId} at ${sha.slice(0, 10)} (fp ${fingerprint.slice(0, 10)}, ${ota.assetCount} assets) -> ${ota.otaUrl}`,
    );
  } finally {
    NodeFS.rmSync(exportDir, { recursive: true, force: true });
  }

  return {
    sha,
    version,
    versionCode,
    fingerprint,
    apkFile,
    otaSha: sha,
    otaUpdateId,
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
