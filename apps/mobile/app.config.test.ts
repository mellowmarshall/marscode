// @effect-diagnostics nodeBuiltinImport:off - Unit test creates temporary PEM fixtures for @expo/config-plugins verification.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { Updates } from "expo/config-plugins";
import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { afterEach, expect, it, vi } from "vite-plus/test";

import appleAppSiteAssociation from "../web/public/.well-known/apple-app-site-association.json";
import assetLinks from "../web/public/.well-known/assetlinks.json";

const MOCKED_ENV_KEYS = [
  "APP_VARIANT",
  "T3CODE_MOBILE_APP_NAME",
  "T3CODE_MOBILE_SLUG",
  "T3CODE_MOBILE_SCHEME",
  "T3CODE_MOBILE_ANDROID_PACKAGE",
  "T3CODE_MOBILE_ANDROID_VERSION_CODE",
  "T3CODE_MOBILE_EAS_OWNER",
  "T3CODE_MOBILE_EAS_PROJECT_ID",
  "T3CODE_MOBILE_UPDATES_URL",
  "T3CODE_MOBILE_UPDATES_CHANNEL",
  "T3CODE_MOBILE_CODE_SIGNING_CERTIFICATE",
  "T3CODE_MOBILE_CODE_SIGNING_KEY_ID",
] as const;

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => {
    const out: Record<string, string | undefined> = {};
    for (const key of MOCKED_ENV_KEYS) {
      if (process.env[key] !== undefined) out[key] = process.env[key];
    }
    return out;
  },
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(
  variant: string | undefined,
  extraEnv: Readonly<Record<string, string>> = {},
) {
  vi.unstubAllEnvs();
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  for (const [key, value] of Object.entries(extraEnv)) {
    vi.stubEnv(key, value);
  }
  return (await import("./app.config.ts")).default;
}

it.each(["prod", ""])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, "com.t3tools.t3code"],
  ["development", "com.t3tools.t3code.dev"],
  ["preview", "com.t3tools.t3code.preview"],
  ["production", "com.t3tools.t3code"],
])("keeps the iOS and Android identifiers for APP_VARIANT=%j", async (value, identifier) => {
  const config = await loadConfig(value);
  expect(config.ios?.bundleIdentifier).toBe(identifier);
  expect(config.android?.package).toBe(identifier);
  // Copied thread links open this app only while app.t3.codes lists it.
  const host = new URL(DEFAULT_HOSTED_APP_URL).host;
  expect(config.ios?.associatedDomains).toContain(`applinks:${host}`);
  expect(appleAppSiteAssociation.applinks.details[0]?.appIDs).toContain(
    `${config.ios?.appleTeamId}.${identifier}`,
  );
  expect(config.android?.intentFilters?.[0]?.data).toEqual([
    { scheme: "https", host, pathPrefix: "/threads/" },
  ]);
  expect(assetLinks.map((link) => link.target.package_name)).toContain(identifier);
});

it("applies validated MarsCode Android identity, channel, versionCode, and code-signing overrides", async () => {
  const projectId = "11111111-2222-3333-4444-555555555555";
  const mobileDir = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "marscode-cert-"));
  const certPath = NodePath.join(tempDir, "certificate.pem");
  const pemBody = "-----BEGIN CERTIFICATE-----\nMIIBtest\n-----END CERTIFICATE-----\n";
  NodeFS.writeFileSync(certPath, pemBody);
  try {
    const config = await loadConfig("production", {
      T3CODE_MOBILE_APP_NAME: "MarsCode",
      T3CODE_MOBILE_SLUG: "marscode",
      T3CODE_MOBILE_SCHEME: "marscode",
      T3CODE_MOBILE_ANDROID_PACKAGE: "com.example.marscode",
      T3CODE_MOBILE_ANDROID_VERSION_CODE: "42",
      T3CODE_MOBILE_EAS_OWNER: "example-org",
      T3CODE_MOBILE_EAS_PROJECT_ID: projectId,
      T3CODE_MOBILE_UPDATES_CHANNEL: "production",
      T3CODE_MOBILE_CODE_SIGNING_CERTIFICATE: certPath,
      T3CODE_MOBILE_CODE_SIGNING_KEY_ID: "release-1",
    });
    expect(config.name).toBe("MarsCode");
    expect(config.slug).toBe("marscode");
    expect(config.scheme).toBe("marscode");
    expect(config.owner).toBe("example-org");
    expect(config.extra?.eas?.projectId).toBe(projectId);
    expect(config.android?.package).toBe("com.example.marscode");
    expect(config.android?.versionCode).toBe(42);
    expect(config.updates?.url).toBe(`https://u.expo.dev/${projectId}`);
    expect(config.updates?.requestHeaders).toEqual({ "expo-channel-name": "production" });
    expect(config.updates?.codeSigningCertificate).toBe(
      NodePath.relative(mobileDir, certPath).replace(/\\/g, "/"),
    );
    expect(Updates.getUpdatesCodeSigningCertificate(mobileDir, config)).toBe(pemBody);
    expect(config.updates?.codeSigningMetadata).toEqual({
      keyid: "release-1",
      alg: "rsa-v1_5-sha256",
    });
  } finally {
    NodeFS.rmSync(tempDir, { recursive: true, force: true });
  }
});

it("rejects invalid Android override inputs", async () => {
  await expect(
    loadConfig("production", { T3CODE_MOBILE_ANDROID_PACKAGE: "not-a-package" }),
  ).rejects.toThrow("T3CODE_MOBILE_ANDROID_PACKAGE");
  await expect(
    loadConfig("production", { T3CODE_MOBILE_ANDROID_VERSION_CODE: "0" }),
  ).rejects.toThrow("T3CODE_MOBILE_ANDROID_VERSION_CODE");
  await expect(
    loadConfig("production", { T3CODE_MOBILE_EAS_PROJECT_ID: "not-a-uuid" }),
  ).rejects.toThrow("T3CODE_MOBILE_EAS_PROJECT_ID");
  await expect(
    loadConfig("production", { T3CODE_MOBILE_UPDATES_URL: "http://insecure.example.com" }),
  ).rejects.toThrow("T3CODE_MOBILE_UPDATES_URL");
});
