// oxlint-disable effecttsgo/node-builtin-import -- Tests for marscode-sync Android APK publisher and self-hosted signed OTA runner.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { OTA_FINGERPRINT_PATTERN } from "./marscode-mobile-ota-protocol.ts";
import { SYNC_BINARY_TARGETS, matchesAppImageSource } from "./marscode-sync-catalog.ts";
import { parseCliArgs } from "./marscode-sync-cli.ts";
import { parseFleetDeployConfig, type UpdateFeedConfig } from "./marscode-sync-fleet-config.ts";
import { loadFleetDeployForSync, type CommandRunner } from "./marscode-sync-fleet.ts";
import {
  parseKeystoreEnvFile,
  verifySignedReleaseApk,
} from "./marscode-sync-mobile-android-apk.ts";
import {
  checkMobileAndroidHost,
  matchesMobileAndroidSource,
  MOBILE_ANDROID_MANIFEST_NAME,
  MOBILE_ANDROID_TARGET_ID,
  mobileAndroidFeedDir,
  mobileAndroidManifestExists,
  type MobileAndroidConfig,
} from "./marscode-sync-mobile-android-config.ts";
import {
  buildMobileAndroidEnv,
  parseFingerprintOutput,
  runMobileAndroidPhase,
  runMobileAndroidSync,
} from "./marscode-sync-mobile-android-run.ts";
import { emptySyncState, parseSyncState, planSync } from "./marscode-sync-plan.ts";
import { advanceUnchangedWatermarks } from "./marscode-sync-reporting.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

function generateTestCodeSigningPair(dir: string): {
  readonly certPath: string;
  readonly keyPath: string;
} {
  const certPath = NodePath.join(dir, "certificate.pem");
  const keyPath = NodePath.join(dir, "private-key.pem");
  const result = NodeChildProcess.spawnSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "30",
      "-nodes",
      "-subj",
      "/CN=MarsCode Test Mobile",
      "-addext",
      "keyUsage=critical,digitalSignature",
      "-addext",
      "extendedKeyUsage=codeSigning",
    ],
    { encoding: "utf8" },
  );
  if (result.status !== 0) {
    throw new Error(`openssl failed: ${result.stderr || result.stdout}`);
  }
  return { certPath, keyPath };
}

const ALL_BINS = new Set(SYNC_BINARY_TARGETS.map((target) => target.binName));
const SAMPLE_FP_A = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

function sampleRawMobileAndroid(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    appName: "MarsCode",
    slug: "marscode",
    scheme: "marscode",
    androidPackage: "com.marscode.mobile",
    androidSdkDir: "/opt/android-sdk",
    javaHome: "/opt/jdk",
    keystoreEnvFile: "/etc/marscode/keystore.env",
    codeSigningCertificate: "/etc/marscode/certificate.pem",
    codeSigningPrivateKey: "/etc/marscode/private-key.pem",
    ...overrides,
  };
}

function makeFixtureEnv(baseDir: string): {
  readonly updateFeed: UpdateFeedConfig;
  readonly config: MobileAndroidConfig;
  readonly worktree: string;
  readonly dataRoot: string;
} {
  const feedDir = NodePath.join(baseDir, "update-feed");
  const sdkDir = NodePath.join(baseDir, "android-sdk");
  const javaHome = NodePath.join(baseDir, "jdk");
  const secretsDir = NodePath.join(baseDir, "secrets");
  const worktree = NodePath.join(baseDir, "worktree");
  const dataRoot = NodePath.join(baseDir, "data");

  NodeFS.mkdirSync(NodePath.join(sdkDir, "build-tools", "37.0.0"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(sdkDir, "build-tools", "37.0.0", "apksigner"),
    "#!/bin/sh\nexit 0\n",
    { mode: 0o755 },
  );
  NodeFS.mkdirSync(NodePath.join(javaHome, "bin"), { recursive: true });
  NodeFS.mkdirSync(secretsDir, { recursive: true });
  NodeFS.mkdirSync(NodePath.join(worktree, "apps", "mobile"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(worktree, "apps", "mobile", "app.config.ts"),
    'export default {\n  version: repoEnv.T3CODE_MOBILE_VERSION ?? "2.3.0",\n};\n',
  );
  const keystoreFile = NodePath.join(secretsDir, "release.keystore");
  NodeFS.writeFileSync(keystoreFile, "fake-keystore-bytes", { mode: 0o600 });
  const keystoreEnvFile = NodePath.join(secretsDir, "keystore.env");
  NodeFS.writeFileSync(
    keystoreEnvFile,
    [
      `export T3CODE_ANDROID_KEYSTORE_PATH=${keystoreFile}`,
      "T3CODE_ANDROID_KEYSTORE_PASSWORD=store-pass-value",
      "T3CODE_ANDROID_KEY_ALIAS=marscode-release",
      "T3CODE_ANDROID_KEY_PASSWORD=key-pass-value",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  const { certPath, keyPath } = generateTestCodeSigningPair(secretsDir);

  const updateFeed: UpdateFeedConfig = {
    dir: feedDir,
    url: "https://updates.example.test:8444",
    keepReleases: 3,
  };
  const config: MobileAndroidConfig = {
    appName: "MarsCode",
    slug: "marscode",
    scheme: "marscode",
    androidPackage: "com.marscode.mobile",
    abi: "arm64-v8a",
    channel: "production",
    androidSdkDir: sdkDir,
    javaHome,
    keystoreEnvFile,
    codeSigningCertificate: certPath,
    codeSigningPrivateKey: keyPath,
    codeSigningKeyId: "main",
    apkSubdir: "mobile",
    otaSubdir: "ota",
    keepReleases: 2,
  };
  return { updateFeed, config, worktree, dataRoot };
}

describe("fleet-deploy.json mobileAndroid config", () => {
  it("parses valid mobileAndroid config with self-hosted OTA defaults", () => {
    const parsed = parseFleetDeployConfig(
      JSON.stringify({
        schema: 1,
        updateFeed: {
          dir: "/var/tmp/marscode-test/update-feed",
          url: "https://updates.example.test:8444",
        },
        mobileAndroid: sampleRawMobileAndroid(),
        hosts: [],
      }),
    );

    expect(parsed.mobileAndroid).toEqual({
      appName: "MarsCode",
      slug: "marscode",
      scheme: "marscode",
      androidPackage: "com.marscode.mobile",
      abi: "arm64-v8a",
      channel: "production",
      androidSdkDir: "/opt/android-sdk",
      javaHome: "/opt/jdk",
      keystoreEnvFile: "/etc/marscode/keystore.env",
      codeSigningCertificate: "/etc/marscode/certificate.pem",
      codeSigningPrivateKey: "/etc/marscode/private-key.pem",
      codeSigningKeyId: "main",
      apkSubdir: "mobile",
      otaSubdir: "ota",
      keepReleases: 3,
    });
  });

  it("rejects missing updateFeed and malformed mobileAndroid fields", () => {
    expect(() =>
      parseFleetDeployConfig(
        JSON.stringify({
          schema: 1,
          mobileAndroid: sampleRawMobileAndroid(),
          hosts: [],
        }),
      ),
    ).toThrow(/requires an updateFeed section/);

    const withFeed = (overrides: Record<string, unknown>) =>
      JSON.stringify({
        schema: 1,
        updateFeed: {
          dir: "/var/tmp/marscode-test/update-feed",
          url: "https://updates.example.test:8444",
        },
        mobileAndroid: sampleRawMobileAndroid(overrides),
        hosts: [],
      });

    expect(() => parseFleetDeployConfig(withFeed({ androidPackage: "invalid" }))).toThrow(
      /androidPackage/,
    );
    expect(() => parseFleetDeployConfig(withFeed({ abi: "mips64" }))).toThrow(/abi/);
    expect(() => parseFleetDeployConfig(withFeed({ apkSubdir: "../escape" }))).toThrow(/apkSubdir/);
    expect(() => parseFleetDeployConfig(withFeed({ otaSubdir: "../escape" }))).toThrow(/otaSubdir/);
    expect(() => parseFleetDeployConfig(withFeed({ keystoreEnvFile: "relative.env" }))).toThrow(
      /keystoreEnvFile/,
    );
    expect(() => parseFleetDeployConfig(withFeed({ keepReleases: 0 }))).toThrow(/keepReleases/);
  });

  it("keeps mobileAndroid visible when --skip-fleet is set and rejects invalid config when --only mobile-android", () => {
    const dir = makeTempDir("marscode-mobile-load-");
    const validPath = NodePath.join(dir, "valid.json");
    NodeFS.writeFileSync(
      validPath,
      JSON.stringify({
        schema: 1,
        updateFeed: {
          dir: "/var/tmp/marscode-test/update-feed",
          url: "https://updates.example.test:8444",
        },
        mobileAndroid: sampleRawMobileAndroid(),
        hosts: [],
      }),
    );

    const loaded = loadFleetDeployForSync({
      configPath: validPath,
      skipFleet: true,
      warn: () => {},
    });
    expect(loaded.mobileAndroid?.androidPackage).toBe("com.marscode.mobile");

    const invalidPath = NodePath.join(dir, "invalid.json");
    NodeFS.writeFileSync(invalidPath, '{"schema": 1, "mobileAndroid": "bad", "hosts": []}');
    expect(() =>
      loadFleetDeployForSync({
        configPath: invalidPath,
        skipFleet: true,
        only: new Set([MOBILE_ANDROID_TARGET_ID]),
        warn: () => {},
      }),
    ).toThrow(/mobileAndroid/);
  });

  it("parses --skip-mobile CLI flag", () => {
    const opts = parseCliArgs(["--skip-mobile", "--only", "mobile-android"]);
    expect(opts.skipMobile).toBe(true);
    expect(opts.only).toEqual(new Set(["mobile-android"]));
  });
});

describe("mobileAndroid sync planning and state watermarks", () => {
  const updateFeed: UpdateFeedConfig = {
    dir: "/var/tmp/marscode-test/update-feed",
    url: "https://updates.example.test:8444",
    keepReleases: 3,
  };
  const mobileAndroid: MobileAndroidConfig = {
    appName: "MarsCode",
    slug: "marscode",
    scheme: "marscode",
    androidPackage: "com.marscode.mobile",
    abi: "arm64-v8a",
    channel: "production",
    androidSdkDir: "/opt/android-sdk",
    javaHome: "/opt/jdk",
    keystoreEnvFile: "/etc/marscode/keystore.env",
    codeSigningCertificate: "/etc/marscode/certificate.pem",
    codeSigningPrivateKey: "/etc/marscode/private-key.pem",
    codeSigningKeyId: "main",
    apkSubdir: "mobile",
    otaSubdir: "ota",
    keepReleases: 3,
  };

  it("round-trips mobileAndroid sync state and advances unchanged watermark", () => {
    const parsed = parseSyncState(
      JSON.stringify({
        version: 1,
        targets: {},
        mobileAndroid: {
          sha: "1111111111111111111111111111111111111111",
          version: "2.3.0-nightly.20261211.100",
          versionCode: 3,
          fingerprint: SAMPLE_FP_A,
          apkFile: "MarsCode-2.3.0-nightly.20261211.100-arm64-v8a.apk",
          otaSha: "1111111111111111111111111111111111111111",
          otaUpdateId: "11111111-2222-4333-8444-555555555555",
        },
      }),
    );
    expect(parsed.mobileAndroid?.versionCode).toBe(3);
    expect(parsed.mobileAndroid?.otaUpdateId).toBe("11111111-2222-4333-8444-555555555555");

    const plan = planSync({
      headSha: "2222222222222222222222222222222222222222",
      state: parsed,
      existingBinaries: ALL_BINS,
      appImageExists: true,
      hasNodeModules: true,
      jobsBehind: 0,
      force: false,
      skipApp: true,
      updateFeed,
      updateFeedManifestExists: true,
      mobileAndroid,
      mobileAndroidManifestExists: true,
      mobileAndroidHost: { eligible: true },
      desktopHost: { eligible: true },
      listChangedFiles: () => ["apps/desktop/src/main.ts"],
    });
    expect(plan.mobileAndroid).toEqual({ action: "skip", reason: "unchanged" });

    const next = advanceUnchangedWatermarks({
      plan,
      headSha: "2222222222222222222222222222222222222222",
      nextTargets: {},
      nextUpdateFeed: undefined,
      nextMobileAndroid: parsed.mobileAndroid,
      nextFleetHosts: {},
      nextCiHosts: {},
    });
    expect(next.advanced).toBe(true);
    expect(next.nextMobileAndroid?.sha).toBe("2222222222222222222222222222222222222222");
    expect(next.nextMobileAndroid?.versionCode).toBe(3);
  });

  it("plans builds on mobile or shared contract changes and respects filters, skipMobile, burst, and host eligibility", () => {
    const baseState = {
      ...emptySyncState(),
      installSha: "1111111111111111111111111111111111111111",
      mobileAndroid: {
        sha: "1111111111111111111111111111111111111111",
        version: "2.3.0-nightly.20261211.100",
        versionCode: 2,
        fingerprint: SAMPLE_FP_A,
        apkFile: "MarsCode-2.3.0-nightly.20261211.100-arm64-v8a.apk",
      },
    };

    const changed = planSync({
      headSha: "2222222222222222222222222222222222222222",
      state: baseState,
      existingBinaries: ALL_BINS,
      appImageExists: true,
      hasNodeModules: true,
      jobsBehind: 0,
      force: false,
      skipApp: true,
      updateFeed,
      updateFeedManifestExists: true,
      mobileAndroid,
      mobileAndroidManifestExists: true,
      mobileAndroidHost: { eligible: true },
      only: new Set([MOBILE_ANDROID_TARGET_ID]),
      desktopHost: { eligible: true },
      listChangedFiles: () => ["packages/contracts/src/approval.ts"],
    });
    expect(changed.mobileAndroid).toEqual({
      action: "build",
      reason: "changed",
      sinceSha: "1111111111111111111111111111111111111111",
    });
    expect(changed.needsWorktreeUpdate).toBe(true);

    const skippedFlag = planSync({
      headSha: "2222222222222222222222222222222222222222",
      state: baseState,
      existingBinaries: ALL_BINS,
      appImageExists: true,
      hasNodeModules: true,
      jobsBehind: 0,
      force: false,
      skipApp: true,
      skipMobile: true,
      updateFeed,
      updateFeedManifestExists: true,
      mobileAndroid,
      mobileAndroidManifestExists: true,
      mobileAndroidHost: { eligible: true },
      desktopHost: { eligible: true },
      listChangedFiles: () => ["apps/mobile/src/App.tsx"],
    });
    expect(skippedFlag.mobileAndroid).toEqual({ action: "skip", reason: "flag-skipped" });

    const burstSkipped = planSync({
      headSha: "2222222222222222222222222222222222222222",
      state: baseState,
      existingBinaries: ALL_BINS,
      appImageExists: true,
      hasNodeModules: true,
      jobsBehind: 2,
      force: false,
      skipApp: true,
      updateFeed,
      updateFeedManifestExists: true,
      mobileAndroid,
      mobileAndroidManifestExists: true,
      mobileAndroidHost: { eligible: true },
      desktopHost: { eligible: true },
      listChangedFiles: () => ["apps/mobile/src/App.tsx"],
    });
    expect(burstSkipped.mobileAndroid).toEqual({
      action: "skip",
      reason: "burst-coalesced",
      detail: "jobs_behind=2",
    });

    const missingHost = planSync({
      headSha: "2222222222222222222222222222222222222222",
      state: baseState,
      existingBinaries: ALL_BINS,
      appImageExists: true,
      hasNodeModules: true,
      jobsBehind: 0,
      force: false,
      skipApp: true,
      updateFeed,
      updateFeedManifestExists: true,
      mobileAndroid,
      mobileAndroidManifestExists: true,
      mobileAndroidHost: { eligible: false, reason: "missing mobileAndroid.androidSdkDir" },
      desktopHost: { eligible: true },
      listChangedFiles: () => ["apps/mobile/src/App.tsx"],
    });
    expect(missingHost.mobileAndroid?.action).toBe("skip");
    expect(missingHost.mobileAndroid?.reason).toBe("non-desktop-host");
  });
});

describe("runMobileAndroidSync Nitro APK publishing, signing checks, and secret isolation", () => {
  it("builds, verifies, and publishes a signed Nitro APK with mapped secrets and rising versionCode", () => {
    const root = makeTempDir("marscode-mobile-run-");
    const { updateFeed, config, worktree, dataRoot } = makeFixtureEnv(root);
    NodeFS.mkdirSync(NodePath.join(worktree, "apps", "mobile-nitro", "android"), {
      recursive: true,
    });
    expect(checkMobileAndroidHost(config)).toEqual({ eligible: true });
    expect(OTA_FINGERPRINT_PATTERN.test(SAMPLE_FP_A)).toBe(true);

    const calls: Array<{
      readonly cmd: string;
      readonly args: ReadonlyArray<string>;
      readonly env?: Readonly<Record<string, string | undefined>> | undefined;
    }> = [];
    const apkBytes = Buffer.from("signed-nitro-release-apk-v1");

    const runner: CommandRunner = {
      runCmd: (cmd, args, options) => {
        calls.push({ cmd, args, env: options.env });
        if (cmd === "node" && args[0] === "scripts/native-fingerprint.ts") {
          return { status: 0, stdout: `${SAMPLE_FP_A}\n`, stderr: "" };
        }
        if (cmd.endsWith("apksigner")) {
          return {
            status: 0,
            stdout: [
              "V3.0 Signer: certificate DN: CN=MarsCode Release, O=Example",
              `V3.0 Signer: certificate SHA-256 digest: ${"ab".repeat(32)}`,
              "",
            ].join("\n"),
            stderr: "",
          };
        }
        throw new Error(`unexpected runCmd: ${cmd} ${args.join(" ")}`);
      },
      runChecked: (cmd, args, options) => {
        const androidDir = NodePath.join(worktree, "apps", "mobile-nitro", "android");
        calls.push({ cmd, args, env: options.env });
        if (cmd === "vp" && args[0] === "run" && args[3] === "prepare:native") {
          return "";
        }
        if (cmd.endsWith("gradlew")) {
          const outApk = NodePath.join(
            androidDir,
            "app",
            "build",
            "outputs",
            "apk",
            "release",
            "app-release.apk",
          );
          NodeFS.mkdirSync(NodePath.dirname(outApk), { recursive: true });
          NodeFS.writeFileSync(outApk, apkBytes);
          return "";
        }
        throw new Error(`unexpected runChecked: ${cmd} ${args.join(" ")}`);
      },
    };

    const logs: string[] = [];
    const first = runMobileAndroidSync({
      updateFeed,
      config,
      worktree,
      dataRoot,
      headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      force: false,
      env: {
        PATH: "/usr/bin",
        T3CODE_ANDROID_KEYSTORE_PASSWORD: "must-be-stripped",
        NITRO_ANDROID_KEYSTORE_PASSWORD: "must-also-be-stripped",
      },
      log: (msg) => logs.push(msg),
      date: "20261211",
      runner,
    });

    expect(first).toEqual({
      sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      version: "2.3.1-nightly.20261211.1",
      versionCode: 1,
      fingerprint: SAMPLE_FP_A,
      apkFile: "MarsCode-2.3.1-nightly.20261211.1-arm64-v8a.apk",
    });

    const feedDir = mobileAndroidFeedDir(updateFeed, config);
    expect(mobileAndroidManifestExists(updateFeed, config)).toBe(true);

    const manifest = JSON.parse(
      NodeFS.readFileSync(NodePath.join(feedDir, MOBILE_ANDROID_MANIFEST_NAME), "utf8"),
    ) as Record<string, unknown>;
    const expectedSha256 = NodeCrypto.createHash("sha256").update(apkBytes).digest("hex");
    expect(manifest).toMatchObject({
      appName: "MarsCode",
      androidPackage: "com.marscode.mobile",
      version: "2.3.1-nightly.20261211.1",
      versionCode: 1,
      fingerprint: SAMPLE_FP_A,
      abi: "arm64-v8a",
      apkFile: "MarsCode-2.3.1-nightly.20261211.1-arm64-v8a.apk",
      url: "https://updates.example.test:8444/mobile/v2.3.1-nightly.20261211.1/MarsCode-2.3.1-nightly.20261211.1-arm64-v8a.apk",
      sha256: expectedSha256,
    });
    const html = NodeFS.readFileSync(NodePath.join(feedDir, "index.html"), "utf8");
    expect(html).toContain(
      'href="v2.3.1-nightly.20261211.1/MarsCode-2.3.1-nightly.20261211.1-arm64-v8a.apk"',
    );

    const gradleCall = calls.find((entry) => entry.cmd.endsWith("gradlew"))!;
    expect(gradleCall.args).toEqual([
      "--no-daemon",
      ":app:assembleRelease",
      "-PnitroApplicationId=com.marscode.mobile",
      "-PnitroAppName=MarsCode",
      "-PnitroScheme=marscode",
      "-PnitroVersionCode=1",
      "-PnitroVersionName=2.3.1-nightly.20261211.1",
      "-PnitroUIAbis=arm64-v8a",
    ]);
    expect(gradleCall.env?.NITRO_ANDROID_KEYSTORE_PASSWORD).toBe("store-pass-value");
    expect(gradleCall.env?.NITRO_ANDROID_KEY_ALIAS).toBe("marscode-release");
    expect(gradleCall.env?.NITRO_ANDROID_KEY_PASSWORD).toBe("key-pass-value");
    expect(gradleCall.env?.T3CODE_ANDROID_KEYSTORE_PASSWORD).toBeUndefined();

    const prepareCall = calls.find(
      (entry) =>
        entry.cmd === "vp" && entry.args[0] === "run" && entry.args[3] === "prepare:native",
    )!;
    expect(prepareCall.env?.NITRO_ANDROID_KEYSTORE_PASSWORD).toBeUndefined();
    expect(prepareCall.env?.T3CODE_ANDROID_KEYSTORE_PASSWORD).toBeUndefined();

    calls.length = 0;
    const second = runMobileAndroidSync({
      updateFeed,
      config,
      worktree,
      dataRoot,
      headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      previous: first,
      force: false,
      env: { PATH: "/usr/bin" },
      log: (msg) => logs.push(msg),
      date: "20261211",
      runner,
    });
    expect(second.version).toBe("2.3.1-nightly.20261211.2");
    expect(second.versionCode).toBe(2);

    const third = runMobileAndroidSync({
      updateFeed,
      config,
      worktree,
      dataRoot,
      headSha: "cccccccccccccccccccccccccccccccccccccccc",
      previous: second,
      force: true,
      env: { PATH: "/usr/bin" },
      log: (msg) => logs.push(msg),
      date: "20261211",
      runner,
    });
    expect(third.version).toBe("2.3.1-nightly.20261211.3");
    expect(third.versionCode).toBe(3);

    const versionDirs = NodeFS.readdirSync(feedDir)
      .filter((name) => name.startsWith("v"))
      .toSorted();
    expect(versionDirs).toEqual(["v2.3.1-nightly.20261211.2", "v2.3.1-nightly.20261211.3"]);

    const apkPath = NodePath.join(feedDir, `v${third.version}`, third.apkFile);
    NodeFS.rmSync(apkPath, { force: true });
    expect(mobileAndroidManifestExists(updateFeed, config)).toBe(false);

    const failingRunner: CommandRunner = {
      runCmd: () => ({ status: 1, stdout: "", stderr: "boom" }),
      runChecked: () => "",
    };
    const warnings: string[] = [];
    let syncedCalled = false;
    expect(() =>
      runMobileAndroidPhase({
        updateFeed,
        config,
        decision: { action: "build", reason: "changed", sinceSha: null },
        worktree,
        dataRoot,
        headSha: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
        force: false,
        only: null,
        env: { PATH: "/usr/bin" },
        log: () => {},
        warn: (msg) => warnings.push(msg),
        runner: failingRunner,
        onSynced: () => {
          syncedCalled = true;
        },
      }),
    ).not.toThrow();
    expect(syncedCalled).toBe(false);
    expect(warnings.some((line) => line.includes("desktop and fleet unaffected"))).toBe(true);

    expect(() =>
      runMobileAndroidPhase({
        updateFeed,
        config,
        decision: { action: "build", reason: "forced", sinceSha: null },
        worktree,
        dataRoot,
        headSha: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
        force: true,
        only: new Set([MOBILE_ANDROID_TARGET_ID]),
        env: { PATH: "/usr/bin" },
        log: () => {},
        warn: () => {},
        runner: failingRunner,
        onSynced: () => {},
      }),
    ).toThrow(/native-fingerprint failed/);
  });

  it("refuses debug-signed or unverified APKs, accepts build-tools 37 apksigner output, and validates keystore and host env isolation", () => {
    const root = makeTempDir("marscode-mobile-verify-");
    const { updateFeed, config } = makeFixtureEnv(root);
    const v37Runner: CommandRunner = {
      runCmd: () => ({
        status: 0,
        stdout: [
          "V3.0 Signer: certificate DN: CN=MarsCode Android Release, O=MarsCode",
          `V3.0 Signer: certificate SHA-256 digest: ${"ef".repeat(32)}`,
          "",
        ].join("\n"),
        stderr: "",
      }),
      runChecked: () => "",
    };
    const debugRunner: CommandRunner = {
      runCmd: () => ({
        status: 0,
        stdout: [
          "Signer #1 certificate DN: C=US, O=Android, CN=Android Debug",
          `Signer #1 certificate SHA-256 digest: ${"cd".repeat(32)}`,
          "",
        ].join("\n"),
        stderr: "",
      }),
      runChecked: () => "",
    };
    const emptyCertRunner: CommandRunner = {
      runCmd: () => ({ status: 0, stdout: "", stderr: "" }),
      runChecked: () => "",
    };

    expect(() =>
      verifySignedReleaseApk("/tmp/app-release.apk", config.androidSdkDir, v37Runner, {}),
    ).not.toThrow();
    expect(() =>
      verifySignedReleaseApk("/tmp/app-release.apk", config.androidSdkDir, debugRunner, {}),
    ).toThrow(/debug-signed Android APK/);
    expect(() =>
      verifySignedReleaseApk("/tmp/app-release.apk", config.androidSdkDir, emptyCertRunner, {}),
    ).toThrow(/did not report a verified signer certificate/);

    const badKeystore = NodePath.join(root, "bad-keystore.env");
    NodeFS.writeFileSync(badKeystore, "T3CODE_ANDROID_KEYSTORE_PATH=/etc/release.keystore\n");
    expect(() => parseKeystoreEnvFile(badKeystore)).toThrow(/missing required key/);

    const missingFileKeystore = NodePath.join(root, "missing-keystore.env");
    NodeFS.writeFileSync(
      missingFileKeystore,
      [
        `T3CODE_ANDROID_KEYSTORE_PATH=${NodePath.join(root, "does-not-exist.keystore")}`,
        "T3CODE_ANDROID_KEYSTORE_PASSWORD=pw",
        "T3CODE_ANDROID_KEY_ALIAS=alias",
        "T3CODE_ANDROID_KEY_PASSWORD=pw",
      ].join("\n"),
    );
    expect(() => parseKeystoreEnvFile(missingFileKeystore)).toThrow(/does not exist/);

    expect(parseFingerprintOutput(`${SAMPLE_FP_A}\n`)).toBe(SAMPLE_FP_A);
    expect(parseFingerprintOutput(`warning\n{"hash":"${SAMPLE_FP_A}"}\n`)).toBe(SAMPLE_FP_A);
    expect(() => parseFingerprintOutput("no hash here")).toThrow(/invalid hash/);
    expect(() => parseFingerprintOutput('{"hash":"short"}')).toThrow(/invalid hash/);

    const env = buildMobileAndroidEnv(
      {
        PATH: "/usr/bin",
        T3CODE_ANDROID_KEY_PASSWORD: "old",
        NITRO_ANDROID_KEY_PASSWORD: "old-nitro",
      },
      updateFeed,
      config,
    );
    expect(env.T3CODE_ANDROID_KEY_PASSWORD).toBeUndefined();
    expect(env.NITRO_ANDROID_KEY_PASSWORD).toBeUndefined();
    expect(env.ANDROID_HOME).toBe(config.androidSdkDir);
    expect(env.JAVA_HOME).toBe(config.javaHome);
    expect(env.NODE_OPTIONS).toContain("--dns-result-order=ipv4first");

    expect(matchesMobileAndroidSource("apps/mobile-nitro/src/App.tsx")).toBe(true);
    expect(matchesAppImageSource("apps/mobile-nitro/src/App.tsx")).toBe(false);
    expect(matchesMobileAndroidSource("native/libghostty-vt/src/term.zig")).toBe(true);
    expect(matchesMobileAndroidSource("native/apple-speech/AppleSpeechEngine.swift")).toBe(true);
    expect(matchesMobileAndroidSource("third-party-licenses.config.json")).toBe(true);
    expect(matchesMobileAndroidSource("scripts/lib/third-party-licenses.ts")).toBe(true);
    expect(matchesMobileAndroidSource("apps/desktop/src/main.ts")).toBe(false);
  });

  it("removes a pre-existing stale app-release.apk before running Gradle so a failed build cannot publish old output", () => {
    const root = makeTempDir("marscode-mobile-stale-apk-");
    const { updateFeed, config, worktree, dataRoot } = makeFixtureEnv(root);

    const staleApkPath = NodePath.join(
      worktree,
      "apps",
      "mobile-nitro",
      "android",
      "app",
      "build",
      "outputs",
      "apk",
      "release",
      "app-release.apk",
    );
    NodeFS.mkdirSync(NodePath.dirname(staleApkPath), { recursive: true });
    NodeFS.writeFileSync(staleApkPath, Buffer.from("STALE_APK_BYTES"));

    let sawApkRemovedBeforeGradle = false;
    const runner: CommandRunner = {
      runCmd: (cmd, args) => {
        if (cmd === "node" && args[0] === "scripts/native-fingerprint.ts") {
          return { status: 0, stdout: `${SAMPLE_FP_A}\n`, stderr: "" };
        }
        return { status: 0, stdout: "", stderr: "" };
      },
      runChecked: (cmd) => {
        if (cmd.endsWith("gradlew")) {
          sawApkRemovedBeforeGradle = !NodeFS.existsSync(staleApkPath);
        }
        return "";
      },
    };

    expect(() =>
      runMobileAndroidSync({
        updateFeed,
        config,
        worktree,
        dataRoot,
        headSha: "dddddddddddddddddddddddddddddddddddddddd",
        force: false,
        env: { PATH: "/usr/bin" },
        log: () => undefined,
        date: "20261211",
        runner,
      }),
    ).toThrow(/expected signed release APK/);
    expect(sawApkRemovedBeforeGradle).toBe(true);
  });

  it("forces JS re-bundling while preserving NitroUIFramework.c and invalidates cxx/runtime-build when framework paths change", () => {
    const root = makeTempDir("marscode-mobile-cache-invalidation-");
    const { updateFeed, config, worktree, dataRoot } = makeFixtureEnv(root);
    const nitroAndroidDir = NodePath.join(worktree, "apps", "mobile-nitro", ".nitro", "android");
    const cxxFile = NodePath.join(nitroAndroidDir, "cxx", "RelWithDebInfo", "libhermes.a");
    const runtimeBuildDir = NodePath.join(nitroAndroidDir, "runtime-build");
    const mainJsPath = NodePath.join(
      runtimeBuildDir,
      "generated",
      "nitroUI",
      "assets",
      "release",
      "main.js",
    );
    const sourceMapPath = NodePath.join(
      runtimeBuildDir,
      "generated",
      "nitroUI",
      "sourcemaps",
      "release",
      "main.hbc.map",
    );
    const frameworkCPath = NodePath.join(
      runtimeBuildDir,
      "generated",
      "nitroUI",
      "framework",
      "release",
      "NitroUIFramework.c",
    );
    const pathsPropsPath = NodePath.join(nitroAndroidDir, "paths.properties");
    const configCmakePath = NodePath.join(nitroAndroidDir, "config.cmake");

    const seedWarmCache = (configCmakeBody: string) => {
      for (const [filePath, body] of [
        [cxxFile, "hermes"],
        [mainJsPath, "stale-js"],
        [sourceMapPath, "stale-map"],
        [frameworkCPath, "/* framework */"],
        [pathsPropsPath, "runtimeDirectory=/store/v1/android\n"],
        [configCmakePath, configCmakeBody],
      ] as const) {
        NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true });
        NodeFS.writeFileSync(filePath, body);
      }
    };

    const observations: Array<{
      readonly cxxExists: boolean;
      readonly mainJsExists: boolean;
      readonly sourceMapExists: boolean;
      readonly frameworkCExists: boolean;
    }> = [];
    let nextConfigCmake = 'set(NITRO_CORE "/store/v1")\n';
    const logs: string[] = [];

    const makeRunner = (): CommandRunner => ({
      runCmd: (cmd, args) => {
        if (cmd === "node" && args[0] === "scripts/native-fingerprint.ts") {
          return { status: 0, stdout: `${SAMPLE_FP_A}\n`, stderr: "" };
        }
        if (cmd.endsWith("apksigner")) {
          return {
            status: 0,
            stdout: [
              "V3.0 Signer: certificate DN: CN=MarsCode Release, O=Example",
              `V3.0 Signer: certificate SHA-256 digest: ${"ab".repeat(32)}`,
              "",
            ].join("\n"),
            stderr: "",
          };
        }
        return { status: 0, stdout: "", stderr: "" };
      },
      runChecked: (cmd, args) => {
        if (cmd === "vp" && args[3] === "prepare:native") {
          NodeFS.writeFileSync(configCmakePath, nextConfigCmake);
          return "";
        }
        if (cmd.endsWith("gradlew")) {
          observations.push({
            cxxExists: NodeFS.existsSync(cxxFile),
            mainJsExists: NodeFS.existsSync(mainJsPath),
            sourceMapExists: NodeFS.existsSync(sourceMapPath),
            frameworkCExists: NodeFS.existsSync(frameworkCPath),
          });
          const outApk = NodePath.join(
            worktree,
            "apps",
            "mobile-nitro",
            "android",
            "app",
            "build",
            "outputs",
            "apk",
            "release",
            "app-release.apk",
          );
          NodeFS.mkdirSync(NodePath.dirname(outApk), { recursive: true });
          NodeFS.writeFileSync(outApk, Buffer.from("signed-apk"));
          return "";
        }
        return "";
      },
    });

    // Case 1: Framework paths unchanged -> preserves cxx & NitroUIFramework.c, removes main.js & sourcemap.
    seedWarmCache('set(NITRO_CORE "/store/v1")\n');
    runMobileAndroidSync({
      updateFeed,
      config,
      worktree,
      dataRoot,
      headSha: "1111111111111111111111111111111111111111",
      force: false,
      env: { PATH: "/usr/bin" },
      log: (msg) => logs.push(msg),
      date: "20261211",
      runner: makeRunner(),
    });
    expect(observations[0]).toEqual({
      cxxExists: true,
      mainJsExists: false,
      sourceMapExists: false,
      frameworkCExists: true,
    });
    expect(logs.some((line) => line.includes("invalidated Android native cache"))).toBe(false);

    // Case 2: Framework paths changed during prepare:native -> invalidates cxx & runtime-build.
    seedWarmCache('set(NITRO_CORE "/store/v1")\n');
    nextConfigCmake = 'set(NITRO_CORE "/store/v2")\n';
    runMobileAndroidSync({
      updateFeed,
      config,
      worktree,
      dataRoot,
      headSha: "2222222222222222222222222222222222222222",
      force: false,
      env: { PATH: "/usr/bin" },
      log: (msg) => logs.push(msg),
      date: "20261211",
      runner: makeRunner(),
    });
    expect(observations[1]).toEqual({
      cxxExists: false,
      mainJsExists: false,
      sourceMapExists: false,
      frameworkCExists: false,
    });
    expect(logs.some((line) => line.includes("invalidated Android native cache"))).toBe(true);
  });
});
