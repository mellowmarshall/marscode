// oxlint-disable effecttsgo/node-builtin-import -- End-to-end tests for self-hosted RSA-SHA256 Expo Updates v1 OTA publisher and HTTP server.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  computeBase64UrlSha256,
  computeHexSha256,
  OTA_ASSETS_DIR,
  OTA_RUNTIMES_DIR,
  readPublishedOtaEnvelope,
  verifyExpoManifestSignature,
} from "./marscode-mobile-ota-protocol.ts";
import { createMobileOtaHandler, parseOtaServerArgs } from "./marscode-mobile-ota-server.ts";
import type { UpdateFeedConfig } from "./marscode-sync-fleet-config.ts";
import {
  mobileAndroidOtaDir,
  type MobileAndroidConfig,
} from "./marscode-sync-mobile-android-config.ts";
import {
  pruneMobileAndroidOta,
  publishMobileAndroidOta,
} from "./marscode-sync-mobile-android-ota.ts";

const tempDirs: string[] = [];
const servers: NodeHttp.Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const dir of tempDirs.splice(0)) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

function generateCertPair(
  dir: string,
  options: {
    readonly suffix?: string;
    readonly addExtensions?: ReadonlyArray<string>;
    readonly keyArgs?: ReadonlyArray<string>;
  } = {},
): {
  readonly certPath: string;
  readonly keyPath: string;
} {
  const suffix = options.suffix ?? "";
  const certPath = NodePath.join(dir, `certificate${suffix}.pem`);
  const keyPath = NodePath.join(dir, `private-key${suffix}.pem`);
  const extensions = options.addExtensions ?? [
    "keyUsage=critical,digitalSignature",
    "extendedKeyUsage=codeSigning",
  ];
  const extArgs = extensions.flatMap((ext) => ["-addext", ext]);
  const keyArgs = options.keyArgs ?? ["-newkey", "rsa:2048"];
  const res = NodeChildProcess.spawnSync(
    "openssl",
    [
      "req",
      "-x509",
      ...keyArgs,
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "30",
      "-nodes",
      "-subj",
      `/CN=MarsCode OTA Test${suffix}`,
      ...extArgs,
    ],
    { encoding: "utf8" },
  );
  if (res.status !== 0) {
    throw new Error(`openssl failed: ${res.stderr || res.stdout}`);
  }
  return { certPath, keyPath };
}

function makeConfig(
  root: string,
  certPath: string,
  keyPath: string,
  baseUrl: string,
  keepReleases = 2,
): { readonly updateFeed: UpdateFeedConfig; readonly config: MobileAndroidConfig } {
  return {
    updateFeed: {
      dir: NodePath.join(root, "update-feed"),
      url: baseUrl,
      keepReleases,
    },
    config: {
      appName: "MarsCode",
      slug: "marscode",
      scheme: "marscode",
      androidPackage: "com.marscode.mobile",
      abi: "arm64-v8a",
      channel: "production",
      androidSdkDir: "/opt/android-sdk",
      javaHome: "/opt/jdk",
      keystoreEnvFile: "/etc/marscode/keystore.env",
      codeSigningCertificate: certPath,
      codeSigningPrivateKey: keyPath,
      codeSigningKeyId: "main",
      apkSubdir: "mobile",
      otaSubdir: "ota",
      keepReleases,
    },
  };
}

function createExportFixture(
  exportDir: string,
  bundleBytes: Buffer,
  assets: ReadonlyArray<{ readonly key: string; readonly ext: string; readonly bytes: Buffer }>,
): void {
  const bundleRel = "_expo/static/js/android/index-release.hbc";
  NodeFS.mkdirSync(NodePath.join(exportDir, "_expo/static/js/android"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(exportDir, "assets"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(exportDir, bundleRel), bundleBytes);
  const metadataAssets = assets.map((asset) => {
    const rel = `assets/${asset.key}`;
    NodeFS.writeFileSync(NodePath.join(exportDir, rel), asset.bytes);
    return { path: rel, ext: asset.ext };
  });
  NodeFS.writeFileSync(
    NodePath.join(exportDir, "metadata.json"),
    JSON.stringify({
      version: 0,
      bundler: "metro",
      fileMetadata: {
        android: {
          bundle: bundleRel,
          assets: metadataAssets,
        },
      },
    }),
  );
}

async function startTestServer(otaDir: string, mountPath = "/mobile/ota"): Promise<string> {
  const server = NodeHttp.createServer(createMobileOtaHandler(otaDir, { mountPath }));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("expected tcp address");
  }
  return `http://127.0.0.1:${address.port}`;
}

async function rawRequest(
  url: string,
  options: { readonly method?: string; readonly headers?: Record<string, string> } = {},
): Promise<{
  readonly status: number;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: Buffer;
}> {
  return await new Promise((resolve, reject) => {
    const req = NodeHttp.request(
      url,
      { method: options.method ?? "GET", headers: options.headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("self-hosted RSA-SHA256 Expo Updates v1 OTA publisher and HTTP server", () => {
  const FP_A = "1111111111111111111111111111111111111111";
  const FP_B = "2222222222222222222222222222222222222222";
  const FP_C = "3333333333333333333333333333333333333333";

  it("publishes signed manifests, strips local paths, serves hash-verified assets, and enforces HTTP and symlink guards", async () => {
    const root = makeTempDir("marscode-ota-e2e-");
    const { certPath, keyPath } = generateCertPair(root);
    const provisional = makeConfig(root, certPath, keyPath, "http://127.0.0.1:1");
    const otaDir = mobileAndroidOtaDir(provisional.updateFeed, provisional.config);
    const origin = await startTestServer(otaDir, "/mobile/ota");
    const { updateFeed, config } = makeConfig(root, certPath, keyPath, origin);

    const exportDir = NodePath.join(root, "export-1");
    const bundleBytes = Buffer.from("HERMES-BYTECODE-V1");
    const iconBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const xmlBytes = Buffer.from(
      '<vector xmlns:android="http://schemas.android.com/apk/res/android" />',
    );
    createExportFixture(exportDir, bundleBytes, [
      { key: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", ext: "png", bytes: iconBytes },
      { key: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", ext: "xml", bytes: xmlBytes },
    ]);

    const published = publishMobileAndroidOta({
      updateFeed,
      config,
      exportDir,
      fingerprint: FP_A,
      sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      version: "2.3.1-nightly.20261211.1",
      expoClientConfig: {
        name: "MarsCode",
        slug: "marscode",
        scheme: "marscode",
        sdkVersion: "58.0.0",
        _internal: { projectRoot: "/private/host/root" },
        android: {
          package: "com.marscode.mobile",
          googleServicesFile: "/private/host/google-services.json",
        },
        ios: {
          bundleIdentifier: "com.marscode.mobile",
          googleServicesFile: "/private/host/GoogleService-Info.plist",
        },
        updates: {
          enabled: true,
          codeSigningCertificate: "/private/host/path/certificate.pem",
        },
        extra: { appVariant: "production" },
      },
      createdAt: "2026-12-11T18:00:00.000Z",
    });

    expect(published.assetCount).toBe(2);

    for (const manifestUrl of [`${origin}/mobile/ota`, `${origin}/`, `${origin}/manifest`]) {
      const res = await rawRequest(manifestUrl, {
        headers: {
          "expo-platform": "android",
          "expo-protocol-version": "1",
          "expo-runtime-version": FP_A,
          "expo-channel-name": "production",
        },
      });
      expect(res.status).toBe(200);
      expect(res.headers["expo-protocol-version"]).toBe("1");
      expect(res.headers["expo-sfv-version"]).toBe("0");
      expect(res.headers["content-type"]).toBe("application/expo+json; charset=utf-8");
      const signatureHeader = String(res.headers["expo-signature"]);
      verifyExpoManifestSignature(
        res.body,
        signatureHeader,
        NodeFS.readFileSync(certPath, "utf8"),
        "main",
      );

      const manifest = JSON.parse(res.body.toString("utf8")) as {
        readonly id: string;
        readonly createdAt: string;
        readonly runtimeVersion: string;
        readonly launchAsset: {
          readonly hash: string;
          readonly key: string;
          readonly contentType: string;
          readonly fileExtension: string;
          readonly url: string;
        };
        readonly assets: ReadonlyArray<{
          readonly hash: string;
          readonly key: string;
          readonly contentType: string;
          readonly fileExtension: string;
          readonly url: string;
        }>;
        readonly extra: {
          readonly scopeKey: string;
          readonly expoClient: {
            readonly version: string;
            readonly _internal?: unknown;
            readonly android?: Record<string, unknown>;
            readonly ios?: Record<string, unknown>;
            readonly updates: Record<string, unknown>;
          };
        };
      };

      expect(manifest.id).toBe(published.updateId);
      expect(manifest.createdAt).toBe("2026-12-11T18:00:00.000Z");
      expect(manifest.runtimeVersion).toBe(FP_A);
      expect(manifest.extra.scopeKey).toBe("@marscode/marscode");
      expect(manifest.extra.expoClient.version).toBe("2.3.1-nightly.20261211.1");
      expect(manifest.extra.expoClient._internal).toBeUndefined();
      expect(manifest.extra.expoClient.android?.googleServicesFile).toBeUndefined();
      expect(manifest.extra.expoClient.ios?.googleServicesFile).toBeUndefined();
      expect(manifest.extra.expoClient.updates.codeSigningCertificate).toBeUndefined();
      expect(manifest.extra.expoClient.updates.url).toBe(`${origin}/mobile/ota`);

      const launchRes = await rawRequest(manifest.launchAsset.url);
      expect(launchRes.status).toBe(200);
      expect(launchRes.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
      expect(launchRes.headers["content-type"]).toBe("application/javascript");
      expect(computeBase64UrlSha256(launchRes.body)).toBe(manifest.launchAsset.hash);
      expect(launchRes.body.equals(bundleBytes)).toBe(true);

      expect(manifest.assets).toHaveLength(2);
      for (const asset of manifest.assets) {
        const assetRes = await rawRequest(asset.url);
        expect(assetRes.status).toBe(200);
        expect(computeBase64UrlSha256(assetRes.body)).toBe(asset.hash);
      }
    }

    const symlinkTarget = NodePath.join(root, "secret.txt");
    NodeFS.writeFileSync(symlinkTarget, "do-not-serve");
    const symlinkName = `${computeHexSha256(Buffer.from("symlink-test"))}.png`;
    NodeFS.symlinkSync(symlinkTarget, NodePath.join(otaDir, OTA_ASSETS_DIR, symlinkName));
    const symlinkRes = await rawRequest(`${origin}/mobile/ota/assets/${symlinkName}`);
    expect(symlinkRes.status).toBe(404);

    const upToDate = await rawRequest(`${origin}/mobile/ota`, {
      headers: {
        "expo-platform": "android",
        "expo-runtime-version": FP_A,
        "expo-channel-name": "production",
        "expo-current-update-id": published.updateId.toUpperCase(),
      },
    });
    expect(upToDate.status).toBe(204);
    expect(upToDate.headers["expo-protocol-version"]).toBe("1");
    expect(upToDate.headers["expo-sfv-version"]).toBe("0");

    const wrongChannel = await rawRequest(`${origin}/mobile/ota`, {
      headers: {
        "expo-platform": "android",
        "expo-runtime-version": FP_A,
        "expo-channel-name": "preview",
      },
    });
    expect(wrongChannel.status).toBe(204);

    const unknownRuntime = await rawRequest(`${origin}/mobile/ota`, {
      headers: {
        "expo-platform": "android",
        "expo-runtime-version": FP_B,
      },
    });
    expect(unknownRuntime.status).toBe(204);

    const traversalRuntime = await rawRequest(`${origin}/mobile/ota`, {
      headers: {
        "expo-platform": "android",
        "expo-runtime-version": "../../etc/passwd",
      },
    });
    expect(traversalRuntime.status).toBe(204);

    const iosPlatform = await rawRequest(`${origin}/mobile/ota`, {
      headers: {
        "expo-platform": "ios",
        "expo-runtime-version": FP_A,
      },
    });
    expect(iosPlatform.status).toBe(204);

    const missingPlatform = await rawRequest(`${origin}/mobile/ota`);
    expect(missingPlatform.status).toBe(400);

    const postRejected = await rawRequest(`${origin}/mobile/ota`, { method: "POST" });
    expect(postRejected.status).toBe(405);
    expect(postRejected.headers.allow).toBe("GET, HEAD");

    const traversalAsset = await rawRequest(`${origin}/mobile/ota/assets/..%2f..%2fetc%2fpasswd`);
    expect(traversalAsset.status).toBe(404);

    const health = await rawRequest(`${origin}/mobile/ota/healthz`);
    expect(health.status).toBe(200);
    expect(JSON.parse(health.body.toString("utf8"))).toEqual({ ok: true });

    const headManifest = await rawRequest(`${origin}/mobile/ota`, {
      method: "HEAD",
      headers: {
        "expo-platform": "android",
        "expo-runtime-version": FP_A,
      },
    });
    expect(headManifest.status).toBe(200);
    expect(headManifest.body.byteLength).toBe(0);
    expect(Number(headManifest.headers["content-length"])).toBeGreaterThan(0);
  });

  it("enforces CertificateChain rules, leaves otaDir untouched on failure, rejects symlink escapes, keeps monotonic timestamps, and honors asset prune grace", () => {
    const root = makeTempDir("marscode-ota-verify-");
    const pairA = generateCertPair(root, { suffix: "-a" });
    const pairB = generateCertPair(root, { suffix: "-b" });
    const noCodeSignPair = generateCertPair(root, {
      suffix: "-no-eku",
      addExtensions: ["keyUsage=critical,digitalSignature"],
    });
    const noDigitalSigPair = generateCertPair(root, {
      suffix: "-no-ku",
      addExtensions: ["keyUsage=critical,keyEncipherment", "extendedKeyUsage=codeSigning"],
    });

    const { updateFeed, config } = makeConfig(
      root,
      pairA.certPath,
      pairA.keyPath,
      "https://updates.example.test:8444",
      2,
    );
    const otaDir = mobileAndroidOtaDir(updateFeed, config);

    const exportA = NodePath.join(root, "export-a");
    createExportFixture(exportA, Buffer.from("bundle-a"), [
      { key: "11111111111111111111111111111111", ext: "png", bytes: Buffer.from("shared-png") },
      { key: "22222222222222222222222222222222", ext: "xml", bytes: Buffer.from("only-a-xml") },
    ]);

    expect(() =>
      publishMobileAndroidOta({
        updateFeed,
        config: { ...config, codeSigningCertificate: pairB.certPath },
        exportDir: exportA,
        fingerprint: FP_A,
        sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        version: "2.3.1-nightly.20261211.1",
        expoClientConfig: { name: "MarsCode" },
      }),
    ).toThrow(/expo-signature verification failed/);
    expect(NodeFS.existsSync(otaDir)).toBe(false);

    expect(() =>
      publishMobileAndroidOta({
        updateFeed,
        config: {
          ...config,
          codeSigningCertificate: noCodeSignPair.certPath,
          codeSigningPrivateKey: noCodeSignPair.keyPath,
        },
        exportDir: exportA,
        fingerprint: FP_A,
        sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        version: "2.3.1-nightly.20261211.1",
        expoClientConfig: { name: "MarsCode" },
      }),
    ).toThrow(/Extended Key Usage: Code Signing/);
    expect(NodeFS.existsSync(otaDir)).toBe(false);

    expect(() =>
      publishMobileAndroidOta({
        updateFeed,
        config: {
          ...config,
          codeSigningCertificate: noDigitalSigPair.certPath,
          codeSigningPrivateKey: noDigitalSigPair.keyPath,
        },
        exportDir: exportA,
        fingerprint: FP_A,
        sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        version: "2.3.1-nightly.20261211.1",
        expoClientConfig: { name: "MarsCode" },
      }),
    ).toThrow(/Key Usage: Digital Signature/);
    expect(NodeFS.existsSync(otaDir)).toBe(false);

    const ecPair = generateCertPair(root, {
      suffix: "-ec",
      keyArgs: ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1"],
    });
    expect(() =>
      publishMobileAndroidOta({
        updateFeed,
        config: {
          ...config,
          codeSigningCertificate: ecPair.certPath,
          codeSigningPrivateKey: ecPair.keyPath,
        },
        exportDir: exportA,
        fingerprint: FP_A,
        sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        version: "2.3.1-nightly.20261211.1",
        expoClientConfig: { name: "MarsCode" },
      }),
    ).toThrow(/must use an RSA key/);
    expect(NodeFS.existsSync(otaDir)).toBe(false);

    const certA = new NodeCrypto.X509Certificate(NodeFS.readFileSync(pairA.certPath, "utf8"));
    const expiredMs = certA.validToDate.getTime() + 60_000;
    const t0 = certA.validFromDate.getTime() + 60_000;

    expect(() =>
      publishMobileAndroidOta({
        updateFeed,
        config,
        exportDir: exportA,
        fingerprint: FP_A,
        sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        version: "2.3.1-nightly.20261211.1",
        expoClientConfig: { name: "MarsCode" },
        nowMs: expiredMs,
      }),
    ).toThrow(/outside its validity window/);
    expect(NodeFS.existsSync(otaDir)).toBe(false);

    const escapeExport = NodePath.join(root, "export-escape");
    NodeFS.mkdirSync(escapeExport, { recursive: true });
    const outsideFile = NodePath.join(root, "outside-secret.hbc");
    NodeFS.writeFileSync(outsideFile, "outside-secret");
    NodeFS.symlinkSync(outsideFile, NodePath.join(escapeExport, "linked.hbc"));
    NodeFS.writeFileSync(
      NodePath.join(escapeExport, "metadata.json"),
      JSON.stringify({
        fileMetadata: {
          android: { bundle: "linked.hbc", assets: [] },
        },
      }),
    );
    expect(() =>
      publishMobileAndroidOta({
        updateFeed,
        config,
        exportDir: escapeExport,
        fingerprint: FP_A,
        sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        version: "2.3.1-nightly.20261211.1",
        expoClientConfig: { name: "MarsCode" },
      }),
    ).toThrow(/symlink escapes export directory/);
    expect(NodeFS.existsSync(otaDir)).toBe(false);

    const first = publishMobileAndroidOta({
      updateFeed,
      config,
      exportDir: exportA,
      fingerprint: FP_A,
      sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      version: "2.3.1-nightly.20261211.1",
      expoClientConfig: { name: "MarsCode" },
      nowMs: t0,
    });
    const env1 = readPublishedOtaEnvelope(first.envelopePath)!;
    const bundleAFile = `${computeHexSha256(Buffer.from("bundle-a"))}.hbc`;
    const bundleAPath = NodePath.join(otaDir, OTA_ASSETS_DIR, bundleAFile);
    const oldStampSec = (t0 - 3_600_000) / 1000;
    NodeFS.utimesSync(bundleAPath, oldStampSec, oldStampSec);

    const exportA2 = NodePath.join(root, "export-a2");
    createExportFixture(exportA2, Buffer.from("bundle-a-v2"), [
      { key: "11111111111111111111111111111111", ext: "png", bytes: Buffer.from("shared-png") },
    ]);
    const supersedeNowMs = t0 + 3_600_000;
    const secondSameFp = publishMobileAndroidOta({
      updateFeed,
      config,
      exportDir: exportA2,
      fingerprint: FP_A,
      sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      version: "2.3.1-nightly.20261211.1",
      expoClientConfig: { name: "MarsCode" },
      nowMs: supersedeNowMs,
    });
    const env2 = readPublishedOtaEnvelope(secondSameFp.envelopePath)!;
    expect(Date.parse(env2.createdAt)).toBeGreaterThan(Date.parse(env1.createdAt));
    expect(NodeFS.existsSync(bundleAPath)).toBe(true);

    const thirdSameFpMonotonic = publishMobileAndroidOta({
      updateFeed,
      config,
      exportDir: exportA2,
      fingerprint: FP_A,
      sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      version: "2.3.1-nightly.20261211.1",
      expoClientConfig: { name: "MarsCode" },
      nowMs: supersedeNowMs - 5000,
    });
    const env3 = readPublishedOtaEnvelope(thirdSameFpMonotonic.envelopePath)!;
    expect(Date.parse(env3.createdAt)).toBeGreaterThan(Date.parse(env2.createdAt));

    const withinGrace = pruneMobileAndroidOta(otaDir, {
      keepReleases: 2,
      pinnedFingerprints: new Set([FP_A]),
      nowMs: supersedeNowMs + 5 * 60_000,
    });
    expect(withinGrace.removedAssets).not.toContain(bundleAFile);
    expect(NodeFS.existsSync(bundleAPath)).toBe(true);

    const afterGrace = pruneMobileAndroidOta(otaDir, {
      keepReleases: 2,
      pinnedFingerprints: new Set([FP_A]),
      nowMs: supersedeNowMs + 11 * 60_000,
    });
    expect(afterGrace.removedAssets).toContain(bundleAFile);
    expect(NodeFS.existsSync(bundleAPath)).toBe(false);

    const exportB = NodePath.join(root, "export-b");
    createExportFixture(exportB, Buffer.from("bundle-b"), [
      { key: "11111111111111111111111111111111", ext: "png", bytes: Buffer.from("shared-png") },
    ]);
    publishMobileAndroidOta({
      updateFeed,
      config,
      exportDir: exportB,
      fingerprint: FP_B,
      sha: "cccccccccccccccccccccccccccccccccccccccc",
      version: "2.3.1-nightly.20261211.2",
      expoClientConfig: { name: "MarsCode" },
      nowMs: supersedeNowMs + 12 * 60_000,
      assetGraceMs: 0,
    });

    const bundleA2File = `${computeHexSha256(Buffer.from("bundle-a-v2"))}.hbc`;
    const bundleA2Path = NodePath.join(otaDir, OTA_ASSETS_DIR, bundleA2File);
    NodeFS.utimesSync(bundleA2Path, oldStampSec, oldStampSec);

    const exportC = NodePath.join(root, "export-c");
    createExportFixture(exportC, Buffer.from("bundle-c"), [
      { key: "11111111111111111111111111111111", ext: "png", bytes: Buffer.from("shared-png") },
    ]);
    publishMobileAndroidOta({
      updateFeed,
      config,
      exportDir: exportC,
      fingerprint: FP_C,
      sha: "dddddddddddddddddddddddddddddddddddddddd",
      version: "2.3.1-nightly.20261211.3",
      expoClientConfig: { name: "MarsCode" },
      nowMs: supersedeNowMs + 13 * 60_000,
    });

    const runtimes = NodeFS.readdirSync(NodePath.join(otaDir, OTA_RUNTIMES_DIR)).toSorted();
    expect(runtimes).toEqual([FP_B, FP_C]);
    expect(NodeFS.existsSync(bundleA2Path)).toBe(true);

    pruneMobileAndroidOta(otaDir, {
      keepReleases: 2,
      pinnedFingerprints: new Set([FP_C]),
      nowMs: supersedeNowMs + 24 * 60_000,
    });

    const remainingAssets = NodeFS.readdirSync(NodePath.join(otaDir, OTA_ASSETS_DIR));
    expect(remainingAssets.some((name) => name.endsWith(".xml"))).toBe(false);
    expect(remainingAssets.some((name) => name.endsWith(".png"))).toBe(true);
    expect(remainingAssets.filter((name) => name.endsWith(".hbc"))).toHaveLength(2);

    expect(
      parseOtaServerArgs([
        "--dir",
        otaDir,
        "--host",
        "127.0.0.1",
        "--port",
        "8445",
        "--mount-path",
        "",
      ]),
    ).toEqual({
      otaDir: NodePath.resolve(otaDir),
      host: "127.0.0.1",
      port: 8445,
      mountPath: "",
    });
    expect(() => parseOtaServerArgs(["--dir", otaDir, "--port", "8445abc"])).toThrow(
      /invalid port/,
    );

    const prevPortEnv = process.env.MARSCODE_MOBILE_OTA_PORT;
    try {
      process.env.MARSCODE_MOBILE_OTA_PORT = "";
      expect(parseOtaServerArgs(["--dir", otaDir]).port).toBe(8445);
      process.env.MARSCODE_MOBILE_OTA_PORT = "not-a-port";
      expect(parseOtaServerArgs(["--dir", otaDir, "--port", "9001"]).port).toBe(9001);
    } finally {
      if (prevPortEnv === undefined) {
        delete process.env.MARSCODE_MOBILE_OTA_PORT;
      } else {
        process.env.MARSCODE_MOBILE_OTA_PORT = prevPortEnv;
      }
    }
  });
});
