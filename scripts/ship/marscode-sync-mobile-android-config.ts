// oxlint-disable effecttsgo/node-builtin-import -- Standalone post-merge sync config and planner runs without Effect/node_modules.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  OTA_CURRENT_FILENAME,
  OTA_FINGERPRINT_PATTERN,
  OTA_RUNTIMES_DIR,
  readPublishedOtaEnvelope,
} from "./marscode-mobile-ota-protocol.ts";
import type { UpdateFeedConfig } from "./marscode-sync-fleet-config.ts";
import type { DesktopHostStatus, SyncState, TargetDecision } from "./marscode-sync-plan.ts";

export const MOBILE_ANDROID_TARGET_ID = "mobile-android";
export const MOBILE_ANDROID_MANIFEST_NAME = "latest-android.json";

const DEFAULT_APK_SUBDIR = "mobile";
const DEFAULT_OTA_SUBDIR = "ota";
const DEFAULT_ABI = "arm64-v8a";
const DEFAULT_CHANNEL = "production";
const DEFAULT_CODE_SIGNING_KEY_ID = "main";
const DEFAULT_KEEP_RELEASES = 3;
const MAX_KEEP_RELEASES = 50;

const PACKAGE_PATTERN = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*$/;
const SAFE_TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SUBDIR_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const VALID_ABIS = new Set(["arm64-v8a", "armeabi-v7a", "x86_64", "x86"]);

const MOBILE_ANDROID_EXACT_FILES = new Set([
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "package.json",
  "scripts/lib/public-config.ts",
  "scripts/lib/brand-assets.ts",
  "scripts/lib/third-party-licenses.ts",
  "third-party-licenses.config.json",
  "native/apple-speech/AppleSpeechEngine.swift",
]);

const MOBILE_ANDROID_PREFIXES = [
  "apps/mobile/",
  "packages/client-runtime/",
  "packages/contracts/",
  "packages/shared/",
  "native/libghostty-vt/",
  "patches/",
  "assets/",
];

export interface MobileAndroidConfig {
  readonly appName: string;
  readonly slug: string;
  readonly scheme: string;
  readonly androidPackage: string;
  readonly abi: string;
  readonly channel: string;
  readonly androidSdkDir: string;
  readonly javaHome: string;
  readonly keystoreEnvFile: string;
  readonly codeSigningCertificate: string;
  readonly codeSigningPrivateKey: string;
  readonly codeSigningKeyId: string;
  readonly apkSubdir: string;
  readonly otaSubdir: string;
  readonly keepReleases: number;
}

export interface MobileAndroidRecord {
  readonly sha: string;
  readonly version: string;
  readonly versionCode: number;
  readonly fingerprint: string;
  readonly apkFile: string;
  readonly otaSha?: string | undefined;
  readonly otaUpdateId?: string | undefined;
}

function readAbsPath(entry: Record<string, unknown>, field: string): string {
  const value = typeof entry[field] === "string" ? entry[field].trim() : "";
  if (!value.startsWith("/") || /[\r\n\0]/.test(value)) {
    throw new Error(
      `marscode-sync: invalid mobileAndroid.${field}: ${JSON.stringify(entry[field])}`,
    );
  }
  return value;
}

function readPattern(
  entry: Record<string, unknown>,
  field: string,
  pattern: RegExp,
  fallback?: string,
): string {
  const raw = entry[field];
  if (raw === undefined && fallback !== undefined) return fallback;
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value || !pattern.test(value)) {
    throw new Error(`marscode-sync: invalid mobileAndroid.${field}: ${JSON.stringify(raw)}`);
  }
  return value;
}

function readAbi(entry: Record<string, unknown>): string {
  const raw = entry.abi;
  if (raw === undefined) return DEFAULT_ABI;
  const value = typeof raw === "string" ? raw.trim() : "";
  const parts = value.split(",").map((part) => part.trim());
  if (parts.length === 0 || parts.some((part) => !VALID_ABIS.has(part))) {
    throw new Error(`marscode-sync: invalid mobileAndroid.abi: ${JSON.stringify(raw)}`);
  }
  return parts.join(",");
}

export function parseMobileAndroidConfig(
  raw: unknown,
  updateFeed: UpdateFeedConfig | undefined,
): MobileAndroidConfig | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("marscode-sync: fleet-deploy.json mobileAndroid must be an object");
  }
  if (!updateFeed) {
    throw new Error(
      "marscode-sync: fleet-deploy.json mobileAndroid requires an updateFeed section",
    );
  }
  const entry = raw as Record<string, unknown>;
  const appName = typeof entry.appName === "string" ? entry.appName.trim() : "";
  if (!appName || /[\r\n\0]/.test(appName)) {
    throw new Error(
      `marscode-sync: invalid mobileAndroid.appName: ${JSON.stringify(entry.appName)}`,
    );
  }
  const apkSubdir = readPattern(entry, "apkSubdir", SUBDIR_PATTERN, DEFAULT_APK_SUBDIR)
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
  if (apkSubdir.includes("..")) {
    throw new Error(
      `marscode-sync: invalid mobileAndroid.apkSubdir: ${JSON.stringify(entry.apkSubdir)}`,
    );
  }
  const otaSubdir = readPattern(entry, "otaSubdir", SUBDIR_PATTERN, DEFAULT_OTA_SUBDIR)
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
  if (otaSubdir.includes("..")) {
    throw new Error(
      `marscode-sync: invalid mobileAndroid.otaSubdir: ${JSON.stringify(entry.otaSubdir)}`,
    );
  }
  let keepReleases = DEFAULT_KEEP_RELEASES;
  if (entry.keepReleases !== undefined) {
    if (
      typeof entry.keepReleases !== "number" ||
      !Number.isInteger(entry.keepReleases) ||
      entry.keepReleases < 1 ||
      entry.keepReleases > MAX_KEEP_RELEASES
    ) {
      throw new Error(
        `marscode-sync: invalid mobileAndroid.keepReleases: ${JSON.stringify(entry.keepReleases)}`,
      );
    }
    keepReleases = entry.keepReleases;
  }

  return {
    appName,
    slug: readPattern(entry, "slug", SLUG_PATTERN),
    scheme: readPattern(entry, "scheme", SCHEME_PATTERN),
    androidPackage: readPattern(entry, "androidPackage", PACKAGE_PATTERN),
    abi: readAbi(entry),
    channel: readPattern(entry, "channel", SAFE_TOKEN_PATTERN, DEFAULT_CHANNEL),
    androidSdkDir: readAbsPath(entry, "androidSdkDir"),
    javaHome: readAbsPath(entry, "javaHome"),
    keystoreEnvFile: readAbsPath(entry, "keystoreEnvFile"),
    codeSigningCertificate: readAbsPath(entry, "codeSigningCertificate"),
    codeSigningPrivateKey: readAbsPath(entry, "codeSigningPrivateKey"),
    codeSigningKeyId: readPattern(
      entry,
      "codeSigningKeyId",
      SAFE_TOKEN_PATTERN,
      DEFAULT_CODE_SIGNING_KEY_ID,
    ),
    apkSubdir,
    otaSubdir,
    keepReleases,
  };
}

export function parseMobileAndroidState(parsed: Partial<SyncState>): {
  readonly mobileAndroid?: MobileAndroidRecord | undefined;
} {
  const raw = parsed.mobileAndroid;
  if (
    raw &&
    typeof raw.sha === "string" &&
    typeof raw.version === "string" &&
    typeof raw.versionCode === "number" &&
    Number.isInteger(raw.versionCode) &&
    raw.versionCode >= 1 &&
    typeof raw.fingerprint === "string" &&
    typeof raw.apkFile === "string" &&
    raw.sha.trim().length > 0 &&
    raw.version.trim().length > 0 &&
    raw.fingerprint.trim().length > 0 &&
    raw.apkFile.trim().length > 0
  ) {
    const otaSha =
      typeof raw.otaSha === "string" && raw.otaSha.trim().length > 0
        ? raw.otaSha.trim()
        : undefined;
    const otaUpdateId =
      typeof raw.otaUpdateId === "string" && raw.otaUpdateId.trim().length > 0
        ? raw.otaUpdateId.trim()
        : undefined;
    return {
      mobileAndroid: {
        sha: raw.sha.trim(),
        version: raw.version.trim(),
        versionCode: raw.versionCode,
        fingerprint: raw.fingerprint.trim(),
        apkFile: raw.apkFile.trim(),
        ...(otaSha ? { otaSha } : {}),
        ...(otaUpdateId ? { otaUpdateId } : {}),
      },
    };
  }
  return {};
}

export function matchesMobileAndroidSource(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (MOBILE_ANDROID_EXACT_FILES.has(normalized)) return true;
  return MOBILE_ANDROID_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

export function checkMobileAndroidHost(config: MobileAndroidConfig): DesktopHostStatus {
  const requiredPaths: ReadonlyArray<readonly [string, string]> = [
    ["androidSdkDir", config.androidSdkDir],
    ["javaHome", config.javaHome],
    ["keystoreEnvFile", config.keystoreEnvFile],
    ["codeSigningCertificate", config.codeSigningCertificate],
    ["codeSigningPrivateKey", config.codeSigningPrivateKey],
  ];
  for (const [label, targetPath] of requiredPaths) {
    if (!NodeFS.existsSync(targetPath)) {
      return { eligible: false, reason: `missing mobileAndroid.${label}: ${targetPath}` };
    }
  }
  return { eligible: true };
}

export function mobileAndroidFeedDir(
  updateFeed: UpdateFeedConfig,
  config: MobileAndroidConfig,
): string {
  return NodePath.join(updateFeed.dir, config.apkSubdir);
}

export function mobileAndroidOtaDir(
  updateFeed: UpdateFeedConfig,
  config: MobileAndroidConfig,
): string {
  return NodePath.join(mobileAndroidFeedDir(updateFeed, config), config.otaSubdir);
}

export function mobileAndroidOtaUrl(
  updateFeed: UpdateFeedConfig,
  config: MobileAndroidConfig,
): string {
  const baseUrl = updateFeed.url.replace(/\/+$/, "");
  return `${baseUrl}/${config.apkSubdir}/${config.otaSubdir}`;
}

export function mobileAndroidManifestExists(
  updateFeed: UpdateFeedConfig | undefined,
  config: MobileAndroidConfig | undefined,
): boolean {
  if (!updateFeed || !config) return false;
  const manifestPath = NodePath.join(
    mobileAndroidFeedDir(updateFeed, config),
    MOBILE_ANDROID_MANIFEST_NAME,
  );
  if (!NodeFS.existsSync(manifestPath)) return false;
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(manifestPath, "utf8")) as {
      readonly fingerprint?: unknown;
    };
    if (
      typeof parsed.fingerprint !== "string" ||
      !OTA_FINGERPRINT_PATTERN.test(parsed.fingerprint)
    ) {
      return false;
    }
    const envelopePath = NodePath.join(
      mobileAndroidOtaDir(updateFeed, config),
      OTA_RUNTIMES_DIR,
      parsed.fingerprint,
      OTA_CURRENT_FILENAME,
    );
    const envelope = readPublishedOtaEnvelope(envelopePath);
    return (
      envelope !== undefined &&
      envelope.runtimeVersion === parsed.fingerprint &&
      envelope.manifestBody.length > 0 &&
      envelope.signatureHeader.length > 0
    );
  } catch {
    return false;
  }
}

export function planMobileAndroidSync(input: {
  readonly headSha: string;
  readonly state: SyncState;
  readonly updateFeed?: UpdateFeedConfig | undefined;
  readonly mobileAndroid?: MobileAndroidConfig | undefined;
  readonly manifestExists: boolean;
  readonly only: ReadonlySet<string> | null;
  readonly skipMobile: boolean;
  readonly force: boolean;
  readonly jobsBehind: number;
  readonly hostStatus: DesktopHostStatus;
  readonly getChanged: (fromSha: string) => ReadonlyArray<string> | null;
}): TargetDecision | undefined {
  if (!input.mobileAndroid || !input.updateFeed) return undefined;
  if (
    input.only &&
    !input.only.has(MOBILE_ANDROID_TARGET_ID) &&
    !input.only.has("mobile") &&
    !input.only.has("android")
  ) {
    return { action: "skip", reason: "filtered" };
  }
  if (input.skipMobile) {
    return { action: "skip", reason: "flag-skipped" };
  }
  if (!input.hostStatus.eligible) {
    return {
      action: "skip",
      reason: "non-desktop-host",
      detail: input.hostStatus.reason ?? "host lacks Android build or signing prerequisites",
    };
  }
  if (!input.force && input.jobsBehind > 0) {
    return {
      action: "skip",
      reason: "burst-coalesced",
      detail: `jobs_behind=${input.jobsBehind}`,
    };
  }
  if (input.force) {
    return { action: "build", reason: "forced", sinceSha: null };
  }
  if (!input.manifestExists) {
    return { action: "build", reason: "missing", sinceSha: null };
  }
  const lastSha = input.state.mobileAndroid?.sha;
  if (!lastSha) {
    return { action: "build", reason: "initial", sinceSha: null };
  }
  if (lastSha === input.headSha) {
    return { action: "skip", reason: "unchanged" };
  }
  const changed = input.getChanged(lastSha);
  if (changed === null) {
    return { action: "build", reason: "initial", sinceSha: lastSha };
  }
  if (changed.some(matchesMobileAndroidSource)) {
    return { action: "build", reason: "changed", sinceSha: lastSha };
  }
  return { action: "skip", reason: "unchanged" };
}

export function formatMobileAndroidDryRunLine(
  updateFeed: UpdateFeedConfig,
  config: MobileAndroidConfig,
  decision: TargetDecision,
): string {
  const feedUrl = `${updateFeed.url}/${config.apkSubdir}`;
  const otaUrl = mobileAndroidOtaUrl(updateFeed, config);
  const desc =
    decision.action === "build"
      ? `sync (${decision.reason}) -> ${mobileAndroidFeedDir(updateFeed, config)} (${feedUrl}) + OTA ${otaUrl} (${config.channel})`
      : `skip (${decision.reason}${decision.detail ? `: ${decision.detail}` : ""})`;
  return `[dry-run] ${MOBILE_ANDROID_TARGET_ID}: ${desc}`;
}
