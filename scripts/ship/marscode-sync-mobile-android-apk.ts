// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Standalone Android APK signing verification and HTTPS feed publisher runs without Effect/node_modules.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { UpdateFeedConfig } from "./marscode-sync-fleet-config.ts";
import { assertValidSha, assertValidVersion } from "./marscode-sync-fleet-scripts.ts";
import type { CommandRunner } from "./marscode-sync-fleet.ts";
import { writeFileAtomic } from "./marscode-sync-install.ts";
import {
  MOBILE_ANDROID_MANIFEST_NAME,
  mobileAndroidFeedDir,
  type MobileAndroidConfig,
} from "./marscode-sync-mobile-android-config.ts";
import { compareNightlyVersions } from "./marscode-sync-update-feed.ts";

const MOBILE_ANDROID_INDEX_NAME = "index.html";

export const KEYSTORE_REQUIRED_KEYS = [
  "T3CODE_ANDROID_KEYSTORE_PATH",
  "T3CODE_ANDROID_KEYSTORE_PASSWORD",
  "T3CODE_ANDROID_KEY_ALIAS",
  "T3CODE_ANDROID_KEY_PASSWORD",
] as const;

export function parseKeystoreEnvFile(filePath: string): Record<string, string> {
  const raw = NodeFS.readFileSync(filePath, "utf8");
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key.length > 0 && value.length > 0) {
      out[key] = value;
    }
  }
  for (const key of KEYSTORE_REQUIRED_KEYS) {
    if (!out[key]) {
      throw new Error(`marscode-sync: keystoreEnvFile ${filePath} is missing required key ${key}`);
    }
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

function sha256File(filePath: string): string {
  const hash = NodeCrypto.createHash("sha256");
  hash.update(NodeFS.readFileSync(filePath));
  return hash.digest("hex");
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

function pruneOldMobileApkDirs(
  feedDir: string,
  keepReleases: number,
  currentVersion: string,
): void {
  const dirs = NodeFS.readdirSync(feedDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("v"))
    .map((entry) => entry.name.slice(1))
    .toSorted((left, right) => compareNightlyVersions(right, left));
  const keep = new Set<string>([currentVersion, ...dirs.slice(0, keepReleases)]);
  for (const version of dirs) {
    if (keep.has(version)) continue;
    NodeFS.rmSync(NodePath.join(feedDir, `v${version}`), { recursive: true, force: true });
  }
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

  NodeFS.mkdirSync(releaseDir, { recursive: true });
  const tmpApk = `${apkPath}.tmp-${process.pid}`;
  NodeFS.copyFileSync(input.sourceApkPath, tmpApk);
  NodeFS.chmodSync(tmpApk, 0o644);
  NodeFS.renameSync(tmpApk, apkPath);

  const sha256 = sha256File(apkPath);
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
  pruneOldMobileApkDirs(feedDir, input.config.keepReleases, version);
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
  NodeFS.rmSync(dst, { recursive: true, force: true });
  try {
    NodeFS.renameSync(src, dst);
  } catch {}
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
  if (/CN\s*=\s*Android Debug\b/i.test(combined)) {
    throw new Error(`marscode-sync: refusing to publish debug-signed Android APK (${apkPath})`);
  }
}
