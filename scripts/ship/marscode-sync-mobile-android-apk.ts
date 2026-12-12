// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Standalone Android APK signing verification and HTTPS feed publisher runs without Effect/node_modules.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import type { UpdateFeedConfig } from "./marscode-sync-fleet-config.ts";
import { assertValidSha, assertValidVersion } from "./marscode-sync-fleet-scripts.ts";
import type { CommandRunner } from "./marscode-sync-fleet.ts";
import { writeFileAtomic } from "./marscode-sync-install.ts";
import {
  MOBILE_ANDROID_MANIFEST_NAME,
  mobileAndroidFeedDir,
  type MobileAndroidConfig,
} from "./marscode-sync-mobile-android-config.ts";
import { computeFileSha256, pruneUpdateFeed } from "./marscode-sync-update-feed.ts";

const MOBILE_ANDROID_INDEX_NAME = "index.html";

export const KEYSTORE_REQUIRED_KEYS = [
  "T3CODE_ANDROID_KEYSTORE_PATH",
  "T3CODE_ANDROID_KEYSTORE_PASSWORD",
  "T3CODE_ANDROID_KEY_ALIAS",
  "T3CODE_ANDROID_KEY_PASSWORD",
] as const;

export function parseKeystoreEnvFile(filePath: string): Record<string, string> {
  const raw = NodeFS.readFileSync(filePath, "utf8");
  const normalized = raw
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*export\s+/, ""))
    .join("\n");
  const parsed = NodeUtil.parseEnv(normalized);
  const out: Record<string, string> = {};
  for (const key of KEYSTORE_REQUIRED_KEYS) {
    const value = parsed[key]?.trim();
    if (!value) {
      throw new Error(`marscode-sync: keystoreEnvFile ${filePath} is missing required key ${key}`);
    }
    out[key] = value;
  }
  const keystorePath = out.T3CODE_ANDROID_KEYSTORE_PATH!;
  if (!NodeFS.existsSync(keystorePath) || !NodeFS.statSync(keystorePath).isFile()) {
    throw new Error(
      `marscode-sync: T3CODE_ANDROID_KEYSTORE_PATH does not exist or is not a file: ${keystorePath}`,
    );
  }
  return out;
}

export function resolveLatestAndroidBuildTool(
  androidSdkDir: string,
  toolName: string,
): string | null {
  const buildToolsDir = NodePath.join(androidSdkDir, "build-tools");
  if (!NodeFS.existsSync(buildToolsDir)) return null;
  const versions = NodeFS.readdirSync(buildToolsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .toSorted((left, right) => right.localeCompare(left, undefined, { numeric: true }));
  for (const version of versions) {
    const candidate = NodePath.join(buildToolsDir, version, toolName);
    if (NodeFS.existsSync(candidate)) return candidate;
  }
  return null;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function renderMobileAndroidFeedHtml(input: {
  readonly appName: string;
  readonly version: string;
  readonly versionCode: number;
  readonly sha: string;
  readonly relativeApkHref: string;
  readonly apkFile: string;
}): string {
  const title = escapeHtml(`${input.appName} Android Releases`);
  const href = escapeHtml(input.relativeApkHref);
  const label = escapeHtml(input.apkFile);
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '  <meta charset="utf-8">',
    `  <title>${title}</title>`,
    "</head>",
    "<body>",
    `  <h1>${title}</h1>`,
    `  <p>Version ${escapeHtml(input.version)} (code ${input.versionCode}, commit ${escapeHtml(input.sha.slice(0, 10))})</p>`,
    `  <p><a href="${href}">${label}</a></p>`,
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

export function publishMobileAndroidApk(input: {
  readonly updateFeed: UpdateFeedConfig;
  readonly config: MobileAndroidConfig;
  readonly sourceApkPath: string;
  readonly version: string;
  readonly versionCode: number;
  readonly sha: string;
  readonly fingerprint: string;
}): { readonly apkFile: string; readonly apkPath: string; readonly sha256: string } {
  const version = assertValidVersion(input.version);
  const sha = assertValidSha(input.sha);
  const feedDir = mobileAndroidFeedDir(input.updateFeed, input.config);
  const releaseDir = NodePath.join(feedDir, `v${version}`);
  const safeName = input.config.appName.replace(/[^A-Za-z0-9._-]+/g, "") || "MarsCode";
  const abiSuffix = input.config.abi.replace(/,/g, "-");
  const apkFile = `${safeName}-${version}-${abiSuffix}.apk`;
  const apkPath = NodePath.join(releaseDir, apkFile);

  NodeFS.mkdirSync(feedDir, { recursive: true, mode: 0o755 });
  NodeFS.chmodSync(feedDir, 0o755);
  NodeFS.mkdirSync(releaseDir, { recursive: true, mode: 0o755 });
  NodeFS.chmodSync(releaseDir, 0o755);

  const tmpApk = `${apkPath}.tmp-${process.pid}`;
  try {
    NodeFS.copyFileSync(input.sourceApkPath, tmpApk);
    NodeFS.chmodSync(tmpApk, 0o644);
    NodeFS.renameSync(tmpApk, apkPath);
  } catch (err) {
    NodeFS.rmSync(tmpApk, { force: true });
    throw err;
  }

  const sha256 = computeFileSha256(apkPath);
  const relativeApkHref = `v${version}/${apkFile}`;
  const manifest = {
    appName: input.config.appName,
    androidPackage: input.config.androidPackage,
    version,
    versionCode: input.versionCode,
    sha,
    fingerprint: input.fingerprint,
    abi: input.config.abi,
    apkFile,
    url: `${input.updateFeed.url}/${input.config.apkSubdir}/${relativeApkHref}`,
    sha256,
    publishedAt: new Date().toISOString(),
  };
  writeFileAtomic(
    NodePath.join(feedDir, MOBILE_ANDROID_MANIFEST_NAME),
    `${JSON.stringify(manifest, null, 2)}\n`,
    0o644,
  );
  writeFileAtomic(
    NodePath.join(feedDir, MOBILE_ANDROID_INDEX_NAME),
    renderMobileAndroidFeedHtml({
      appName: input.config.appName,
      version,
      versionCode: input.versionCode,
      sha,
      relativeApkHref,
      apkFile,
    }),
    0o644,
  );
  pruneUpdateFeed(feedDir, {
    keepReleases: input.config.keepReleases,
    currentVersion: version,
  });
  return { apkFile, apkPath, sha256 };
}

export interface PublishedMobileAndroidManifest {
  readonly version: string;
  readonly versionCode: number;
  readonly fingerprint: string;
  readonly apkFile: string;
  readonly sha: string;
}

export function readPublishedMobileManifest(
  feedDir: string,
): PublishedMobileAndroidManifest | undefined {
  const manifestPath = NodePath.join(feedDir, MOBILE_ANDROID_MANIFEST_NAME);
  if (!NodeFS.existsSync(manifestPath)) return undefined;
  try {
    const parsed = JSON.parse(
      NodeFS.readFileSync(manifestPath, "utf8"),
    ) as Partial<PublishedMobileAndroidManifest> | null;
    if (
      parsed &&
      typeof parsed.version === "string" &&
      typeof parsed.versionCode === "number" &&
      Number.isInteger(parsed.versionCode) &&
      parsed.versionCode >= 1 &&
      typeof parsed.fingerprint === "string" &&
      typeof parsed.apkFile === "string" &&
      typeof parsed.sha === "string" &&
      parsed.version.trim().length > 0 &&
      parsed.fingerprint.trim().length > 0 &&
      parsed.apkFile.trim().length > 0 &&
      parsed.sha.trim().length > 0
    ) {
      return {
        version: parsed.version.trim(),
        versionCode: parsed.versionCode,
        fingerprint: parsed.fingerprint.trim(),
        apkFile: parsed.apkFile.trim(),
        sha: parsed.sha.trim(),
      };
    }
  } catch {}
  return undefined;
}

function moveDirBestEffort(src: string, dst: string): void {
  if (!NodeFS.existsSync(src)) return;
  NodeFS.mkdirSync(NodePath.dirname(dst), { recursive: true });
  const staged = `${dst}.tmp-${process.pid}`;
  NodeFS.rmSync(staged, { recursive: true, force: true });
  try {
    NodeFS.renameSync(src, staged);
  } catch {
    return;
  }
  try {
    NodeFS.rmSync(dst, { recursive: true, force: true });
    NodeFS.renameSync(staged, dst);
  } catch {
    NodeFS.rmSync(staged, { recursive: true, force: true });
  }
}

export function withAndroidGradleCache(
  mobileDir: string,
  cacheDir: string,
  runPrebuild: () => void,
  runGradleAndPublish: () => void,
): void {
  const androidDir = NodePath.join(mobileDir, "android");
  const cacheEntries = [".gradle", "app/.cxx"];
  try {
    runPrebuild();
    for (const rel of cacheEntries) {
      moveDirBestEffort(NodePath.join(cacheDir, rel), NodePath.join(androidDir, rel));
    }
    runGradleAndPublish();
  } finally {
    for (const rel of cacheEntries) {
      moveDirBestEffort(NodePath.join(androidDir, rel), NodePath.join(cacheDir, rel));
    }
    NodeFS.rmSync(androidDir, { recursive: true, force: true });
  }
}

export function verifySignedReleaseApk(
  apkPath: string,
  androidSdkDir: string,
  runner: CommandRunner,
  env: Readonly<Record<string, string>>,
): void {
  const apksigner = resolveLatestAndroidBuildTool(androidSdkDir, "apksigner");
  if (!apksigner) {
    throw new Error(`marscode-sync: apksigner not found under ${androidSdkDir}/build-tools`);
  }
  const result = runner.runCmd(apksigner, ["verify", "--print-certs", apkPath], {
    cwd: NodePath.dirname(apkPath),
    env,
  });
  if (result.status !== 0) {
    throw new Error(
      `marscode-sync: apksigner verification failed for ${apkPath}: ${result.stderr || result.stdout}`,
    );
  }
  const combined = `${result.stdout}\n${result.stderr}`;
  if (
    !/Signer(?:\s+#\d+|\s*:)\s*certificate\s+DN:/i.test(combined) ||
    !/Signer(?:\s+#\d+|\s*:)\s*certificate\s+SHA-256\s+digest:\s*[0-9a-f]{64}/i.test(combined)
  ) {
    throw new Error(
      `marscode-sync: apksigner did not report a verified signer certificate for ${apkPath}`,
    );
  }
  if (/CN\s*=\s*Android Debug\b/i.test(combined)) {
    throw new Error(`marscode-sync: refusing to publish debug-signed Android APK (${apkPath})`);
  }
}
