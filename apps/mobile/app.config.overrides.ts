// oxlint-disable effecttsgo/node-builtin-import -- Build config normalizes optional code-signing certificate paths before an Effect runtime exists.
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import type { VariantConfig } from "./app.config.assets.ts";

const MOBILE_PROJECT_DIR = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));

const DEFAULT_SLUG = "t3-code";
const DEFAULT_EAS_OWNER = "pingdotgg";
const DEFAULT_EAS_PROJECT_ID = "d763fcb8-d37c-41ea-a773-b54a0ab4a454";
const DEFAULT_CODE_SIGNING_KEY_ID = "main";
const MAX_ANDROID_VERSION_CODE = 2_100_000_000;

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*$/;
const ANDROID_PACKAGE_PATTERN = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OWNER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const CHANNEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface MobileBuildOverrides {
  readonly appName: string;
  readonly slug: string;
  readonly scheme: string;
  readonly androidPackage: string;
  readonly androidVersionCode: number | undefined;
  readonly easOwner: string;
  readonly easProjectId: string;
  readonly updatesUrl: string;
  readonly updatesChannel: string | undefined;
  readonly codeSigningCertificate: string | undefined;
  readonly codeSigningKeyId: string;
}

function readOptional(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
): string | undefined {
  const value = env[key]?.trim();
  return value && value.length > 0 ? value : undefined;
}

function validatePattern(name: string, value: string, pattern: RegExp): string {
  if (!pattern.test(value)) {
    throw new Error(`${name} is invalid: ${JSON.stringify(value)}.`);
  }
  return value;
}

function parseAndroidVersionCode(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`T3CODE_MOBILE_ANDROID_VERSION_CODE must be a positive integer.`);
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_ANDROID_VERSION_CODE) {
    throw new Error(
      `T3CODE_MOBILE_ANDROID_VERSION_CODE must be between 1 and ${MAX_ANDROID_VERSION_CODE}.`,
    );
  }
  return parsed;
}

function validateUpdatesUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`T3CODE_MOBILE_UPDATES_URL must be a valid https:// URL.`);
  }
  if (parsed.protocol !== "https:" || parsed.username.length > 0 || parsed.password.length > 0) {
    throw new Error(`T3CODE_MOBILE_UPDATES_URL must be an https:// URL without credentials.`);
  }
  return raw;
}

export function resolveMobileBuildOverrides(
  env: Readonly<Record<string, string | undefined>>,
  variant: VariantConfig,
  projectDir: string = MOBILE_PROJECT_DIR,
): MobileBuildOverrides {
  const appName = readOptional(env, "T3CODE_MOBILE_APP_NAME") ?? variant.appName;
  const rawSlug = readOptional(env, "T3CODE_MOBILE_SLUG");
  const slug = rawSlug
    ? validatePattern("T3CODE_MOBILE_SLUG", rawSlug, SLUG_PATTERN)
    : DEFAULT_SLUG;

  const rawScheme = readOptional(env, "T3CODE_MOBILE_SCHEME");
  const scheme = rawScheme
    ? validatePattern("T3CODE_MOBILE_SCHEME", rawScheme, SCHEME_PATTERN)
    : variant.scheme;

  const rawAndroidPackage = readOptional(env, "T3CODE_MOBILE_ANDROID_PACKAGE");
  const androidPackage = rawAndroidPackage
    ? validatePattern("T3CODE_MOBILE_ANDROID_PACKAGE", rawAndroidPackage, ANDROID_PACKAGE_PATTERN)
    : variant.androidPackage;

  const androidVersionCode = parseAndroidVersionCode(
    readOptional(env, "T3CODE_MOBILE_ANDROID_VERSION_CODE"),
  );

  const rawEasOwner = readOptional(env, "T3CODE_MOBILE_EAS_OWNER");
  const easOwner = rawEasOwner
    ? validatePattern("T3CODE_MOBILE_EAS_OWNER", rawEasOwner, OWNER_PATTERN)
    : DEFAULT_EAS_OWNER;

  const rawProjectId = readOptional(env, "T3CODE_MOBILE_EAS_PROJECT_ID");
  const easProjectId = rawProjectId
    ? validatePattern("T3CODE_MOBILE_EAS_PROJECT_ID", rawProjectId, UUID_PATTERN)
    : DEFAULT_EAS_PROJECT_ID;

  const rawUpdatesUrl = readOptional(env, "T3CODE_MOBILE_UPDATES_URL");
  const updatesUrl = rawUpdatesUrl
    ? validateUpdatesUrl(rawUpdatesUrl)
    : `https://u.expo.dev/${easProjectId}`;

  const rawChannel = readOptional(env, "T3CODE_MOBILE_UPDATES_CHANNEL");
  const updatesChannel = rawChannel
    ? validatePattern("T3CODE_MOBILE_UPDATES_CHANNEL", rawChannel, CHANNEL_PATTERN)
    : undefined;

  const rawCodeSigningCertificate = readOptional(env, "T3CODE_MOBILE_CODE_SIGNING_CERTIFICATE");
  if (rawCodeSigningCertificate && /[\r\n\0]/.test(rawCodeSigningCertificate)) {
    throw new Error("T3CODE_MOBILE_CODE_SIGNING_CERTIFICATE must be a valid file path.");
  }
  const codeSigningCertificate = rawCodeSigningCertificate
    ? NodePath.isAbsolute(rawCodeSigningCertificate)
      ? NodePath.relative(projectDir, rawCodeSigningCertificate).replace(/\\/g, "/")
      : rawCodeSigningCertificate
    : undefined;
  const codeSigningKeyId =
    readOptional(env, "T3CODE_MOBILE_CODE_SIGNING_KEY_ID") ?? DEFAULT_CODE_SIGNING_KEY_ID;

  return {
    appName,
    slug,
    scheme,
    androidPackage,
    androidVersionCode,
    easOwner,
    easProjectId,
    updatesUrl,
    updatesChannel,
    codeSigningCertificate,
    codeSigningKeyId,
  };
}
