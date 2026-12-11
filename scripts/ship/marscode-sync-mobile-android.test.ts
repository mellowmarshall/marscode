// @effect-diagnostics nodeBuiltinImport:off - Tests for marscode-sync Android APK publisher and signed EAS OTA runner.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { SYNC_BINARY_TARGETS } from "./marscode-sync-catalog.ts";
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
  type MobileAndroidConfig,
} from "./marscode-sync-mobile-android-config.ts";
import {
  buildMobileAndroidEnv,
  parseFingerprintOutput,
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

const ALL_BINS = new Set(SYNC_BINARY_TARGETS.map((target) => target.binName));
const TEST_PROJECT_ID = "11111111-2222-3333-4444-555555555555";
const SAMPLE_FP_A = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const SAMPLE_FP_B = "f0e1d2c3b4a5968778695a4b3c2d1e0f87654321";

function sampleRawMobileAndroid(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    appName: "MarsCode",
    slug: "marscode",
    scheme: "marscode",
    androidPackage: "com.marscode.mobile",
    easOwner: "example-owner",
    easProjectId: TEST_PROJECT_ID,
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

  NodeFS.mkdirSync(NodePath.join(sdkDir, "build-tools", "36.0.0"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(sdkDir, "build-tools", "36.0.0", "apksigner"),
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
  const certPath = NodePath.join(secretsDir, "certificate.pem");
  const keyPath = NodePath.join(secretsDir, "private-key.pem");
  NodeFS.writeFileSync(certPath, "-----BEGIN CERTIFICATE-----\ntest\n-----END CERTIFICATE-----\n");
  NodeFS.writeFileSync(keyPath, "-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----\n");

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
    easOwner: "example-owner",
    easProjectId: TEST_PROJECT_ID,
    channel: "production",
    environment: "production",
    androidSdkDir: sdkDir,
    javaHome,
    keystoreEnvFile,
    codeSigningCertificate: certPath,
    codeSigningPrivateKey: keyPath,
    codeSigningKeyId: "main",
    apkSubdir: "mobile",
    keepReleases: 2,
  };
  return { updateFeed, config, worktree, dataRoot };
}

describe("fleet-deploy.json mobileAndroid config", () => {
  it("parses valid mobileAndroid config with defaults", () => {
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
      easOwner: "example-owner",
      easProjectId: TEST_PROJECT_ID,
      channel: "production",
      environment: "production",
      androidSdkDir: "/opt/android-sdk",
      javaHome: "/opt/jdk",
      keystoreEnvFile: "/etc/marscode/keystore.env",
      codeSigningCertificate: "/etc/marscode/certificate.pem",
      codeSigningPrivateKey: "/etc/marscode/private-key.pem",
      codeSigningKeyId: "main",
      apkSubdir: "mobile",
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
    expect(() => parseFleetDeployConfig(withFeed({ easProjectId: "not-a-uuid" }))).toThrow(
      /easProjectId/,
    );
    expect(() => parseFleetDeployConfig(withFeed({ abi: "mips64" }))).toThrow(/abi/);
    expect(() => parseFleetDeployConfig(withFeed({ apkSubdir: "../escape" }))).toThrow(/apkSubdir/);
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
    easOwner: "example-owner",
    easProjectId: TEST_PROJECT_ID,
    channel: "production",
    environment: "production",
    androidSdkDir: "/opt/android-sdk",
    javaHome: "/opt/jdk",
    keystoreEnvFile: "/etc/marscode/keystore.env",
    codeSigningCertificate: "/etc/marscode/certificate.pem",
    codeSigningPrivateKey: "/etc/marscode/private-key.pem",
    codeSigningKeyId: "main",
    apkSubdir: "mobile",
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
        },
      }),
    );
    expect(parsed.mobileAndroid?.versionCode).toBe(3);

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

describe("runMobileAndroidSync APK publishing, signing checks, and signed OTA", () => {
  it("builds, verifies, publishes signed APK + Obtainium feed on fingerprint change, isolates keystore secrets, and reuses APK on JS-only changes", () => {
    const root = makeTempDir("marscode-mobile-run-");
    const { updateFeed, config, worktree, dataRoot } = makeFixtureEnv(root);
    expect(checkMobileAndroidHost(config)).toEqual({ eligible: true });

    let activeFingerprint = SAMPLE_FP_A;
    const calls: Array<{
      readonly cmd: string;
      readonly args: ReadonlyArray<string>;
      readonly env?: Readonly<Record<string, string | undefined>> | undefined;
      readonly androidDirPresent: boolean;
    }> = [];
    const apkBytes = Buffer.from("signed-release-apk-bytes-v1");

    const runner: CommandRunner = {
      runCmd: (cmd, args, options) => {
        const androidDir = NodePath.join(worktree, "apps", "mobile", "android");
        calls.push({
          cmd,
          args,
          env: options.env,
          androidDirPresent: NodeFS.existsSync(androidDir),
        });
        if (cmd === "vp" && args[1] === "fingerprint") {
          return {
            status: 0,
            stdout: JSON.stringify({ hash: activeFingerprint, sources: [] }),
            stderr: "",
          };
        }
        if (cmd.endsWith("apksigner")) {
          return {
            status: 0,
            stdout: [
              "Signer #1 certificate DN: CN=MarsCode Release, O=Example",
              `Signer #1 certificate SHA-256 digest: ${"ab".repeat(32)}`,
              "",
            ].join("\n"),
            stderr: "",
          };
        }
        throw new Error(`unexpected runCmd: ${cmd} ${args.join(" ")}`);
      },
      runChecked: (cmd, args, options) => {
        const androidDir = NodePath.join(worktree, "apps", "mobile", "android");
        calls.push({
          cmd,
          args,
          env: options.env,
          androidDirPresent: NodeFS.existsSync(androidDir),
        });
        if (cmd === "vp" && args[1] === "expo" && args[2] === "prebuild") {
          NodeFS.mkdirSync(NodePath.join(androidDir, "app"), { recursive: true });
          return "";
        }
        if (cmd.endsWith("gradlew")) {
          NodeFS.mkdirSync(NodePath.join(androidDir, ".gradle"), { recursive: true });
          NodeFS.writeFileSync(NodePath.join(androidDir, ".gradle", "cache.bin"), "warm");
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
        if (cmd === "npx" && args.includes("update")) {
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
      },
      log: (msg) => logs.push(msg),
      date: "20261211",
      runner,
    });

    expect(first.version).toBe("2.3.1-nightly.20261211.1");
    expect(first.versionCode).toBe(1);
    expect(first.fingerprint).toBe(SAMPLE_FP_A);
    expect(first.apkFile).toBe("MarsCode-2.3.1-nightly.20261211.1-arm64-v8a.apk");
    expect(first.otaSha).toBe("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");

    const feedDir = mobileAndroidFeedDir(updateFeed, config);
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

    const fpCall = calls.find((entry) => entry.cmd === "vp" && entry.args[1] === "fingerprint")!;
    expect(fpCall.env?.T3CODE_ANDROID_KEYSTORE_PASSWORD).toBeUndefined();
    expect(fpCall.env?.T3CODE_MOBILE_ANDROID_VERSION_CODE).toBeUndefined();
    expect(fpCall.env?.T3CODE_MOBILE_VERSION).toBeUndefined();

    const prebuildCall = calls.find((entry) => entry.cmd === "vp" && entry.args[1] === "expo")!;
    expect(prebuildCall.env?.T3CODE_ANDROID_KEYSTORE_PASSWORD).toBeUndefined();
    expect(prebuildCall.env?.T3CODE_ANDROID_KEYSTORE_PATH).toBeUndefined();
    expect(prebuildCall.env?.T3CODE_MOBILE_ANDROID_VERSION_CODE).toBe("1");
    expect(prebuildCall.env?.T3CODE_MOBILE_VERSION).toBe("2.3.1-nightly.20261211.1");

    const gradleCall = calls.find((entry) => entry.cmd.endsWith("gradlew"))!;
    expect(gradleCall.args).toEqual([
      "app:assembleRelease",
      "-PreactNativeArchitectures=arm64-v8a",
      "-x",
      "lintVitalAnalyzeRelease",
      "-x",
      "lintVitalRelease",
    ]);
    expect(gradleCall.env?.T3CODE_ANDROID_KEYSTORE_PASSWORD).toBe("store-pass-value");
    expect(gradleCall.env?.T3CODE_MOBILE_ANDROID_VERSION_CODE).toBe("1");
    expect(gradleCall.env?.T3CODE_MOBILE_VERSION).toBe("2.3.1-nightly.20261211.1");
    expect(NodeFS.statSync(feedDir).mode & 0o777).toBe(0o755);
    expect(NodeFS.statSync(NodePath.join(feedDir, "v2.3.1-nightly.20261211.1")).mode & 0o777).toBe(
      0o755,
    );

    const otaCall = calls.find((entry) => entry.cmd === "npx" && entry.args.includes("update"))!;
    expect(otaCall.androidDirPresent).toBe(false);
    expect(otaCall.env?.T3CODE_ANDROID_KEYSTORE_PASSWORD).toBeUndefined();
    expect(otaCall.env?.T3CODE_MOBILE_VERSION).toBeUndefined();
    expect(otaCall.args).toContain("--private-key-path");
    expect(otaCall.args).toContain(config.codeSigningPrivateKey);
    expect(
      NodeFS.existsSync(
        NodePath.join(dataRoot, "mobile-android-gradle-cache", ".gradle", "cache.bin"),
      ),
    ).toBe(true);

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

    expect(second).toEqual({
      sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      version: first.version,
      versionCode: 1,
      fingerprint: SAMPLE_FP_A,
      apkFile: first.apkFile,
      otaSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    });
    expect(calls.map((entry) => entry.cmd)).toEqual(["vp", "npx"]);

    activeFingerprint = SAMPLE_FP_B;
    calls.length = 0;
    const third = runMobileAndroidSync({
      updateFeed,
      config,
      worktree,
      dataRoot,
      headSha: "cccccccccccccccccccccccccccccccccccccccc",
      previous: undefined,
      force: false,
      env: { PATH: "/usr/bin" },
      log: (msg) => logs.push(msg),
      date: "20261211",
      runner,
    });
    expect(third.version).toBe("2.3.1-nightly.20261211.2");
    expect(third.versionCode).toBe(2);
    expect(third.fingerprint).toBe(SAMPLE_FP_B);

    const fourth = runMobileAndroidSync({
      updateFeed,
      config,
      worktree,
      dataRoot,
      headSha: "dddddddddddddddddddddddddddddddddddddddd",
      previous: third,
      force: true,
      env: { PATH: "/usr/bin" },
      log: (msg) => logs.push(msg),
      date: "20261211",
      runner,
    });
    expect(fourth.version).toBe("2.3.1-nightly.20261211.3");
    expect(fourth.versionCode).toBe(3);

    const versionDirs = NodeFS.readdirSync(feedDir)
      .filter((name) => name.startsWith("v"))
      .toSorted();
    expect(versionDirs).toEqual(["v2.3.1-nightly.20261211.2", "v2.3.1-nightly.20261211.3"]);
  });

  it("refuses debug-signed or unverified APKs and validates keystore env, host env isolation, and source matchers", () => {
    const root = makeTempDir("marscode-mobile-verify-");
    const { config } = makeFixtureEnv(root);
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

    expect(parseFingerprintOutput(`warning\n{"hash":"${SAMPLE_FP_A}"}\n`)).toBe(SAMPLE_FP_A);
    expect(() => parseFingerprintOutput("no json here")).toThrow(/no JSON output/);
    expect(() => parseFingerprintOutput('{"hash":"short"}')).toThrow(/invalid hash/);

    const env = buildMobileAndroidEnv(
      {
        PATH: "/usr/bin",
        T3CODE_ANDROID_KEY_PASSWORD: "old",
        MOBILE_VERSION_POLICY: "appVersion",
        T3CODE_MOBILE_UPDATES_ENABLED: "0",
        EXPO_UPDATES_FINGERPRINT_OVERRIDE: "override",
        EXPO_UPDATES_WORKFLOW_OVERRIDE: "generic",
        T3CODE_IOS_PERSONAL_TEAM: "1",
      },
      config,
    );
    expect(env.T3CODE_ANDROID_KEY_PASSWORD).toBeUndefined();
    expect(env.MOBILE_VERSION_POLICY).toBeUndefined();
    expect(env.EXPO_UPDATES_FINGERPRINT_OVERRIDE).toBeUndefined();
    expect(env.EXPO_UPDATES_WORKFLOW_OVERRIDE).toBeUndefined();
    expect(env.T3CODE_IOS_PERSONAL_TEAM).toBeUndefined();
    expect(env.T3CODE_MOBILE_UPDATES_ENABLED).toBe("1");
    expect(env.T3CODE_MOBILE_UPDATES_URL).toBe(`https://u.expo.dev/${TEST_PROJECT_ID}`);
    expect(env.T3CODE_MOBILE_UPDATES_CHANNEL).toBe("production");

    expect(matchesMobileAndroidSource("native/libghostty-vt/src/term.zig")).toBe(true);
    expect(matchesMobileAndroidSource("native/apple-speech/AppleSpeechEngine.swift")).toBe(true);
    expect(matchesMobileAndroidSource("third-party-licenses.config.json")).toBe(true);
    expect(matchesMobileAndroidSource("scripts/lib/third-party-licenses.ts")).toBe(true);
    expect(matchesMobileAndroidSource("apps/desktop/src/main.ts")).toBe(false);
  });
});
