// @ts-check
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const util = require("node:util");

/** @param {string} filePath */
function readEnvFile(filePath) {
  return fs.existsSync(filePath) ? util.parseEnv(fs.readFileSync(filePath, "utf8")) : {};
}

function loadMobileRepoEnv(baseEnv = process.env, repoRoot = path.resolve(__dirname, "../..")) {
  return {
    ...readEnvFile(path.join(repoRoot, ".env")),
    ...readEnvFile(path.join(repoRoot, ".env.local")),
    ...baseEnv,
  };
}

/**
 * @param {{ type: "file"; filePath: string } | { type: "contents"; id: string }} source
 * @param {Buffer | string | null} chunk
 * @returns {Buffer | string | null}
 */
function fileHookTransform(source, chunk) {
  if (source.type !== "contents" || source.id !== "expoConfig" || typeof chunk !== "string") {
    return chunk;
  }
  try {
    const parsed = JSON.parse(chunk);
    if (
      parsed &&
      typeof parsed === "object" &&
      parsed.updates &&
      typeof parsed.updates === "object" &&
      typeof parsed.updates.codeSigningCertificate === "string"
    ) {
      parsed.updates.codeSigningCertificate = "<code-signing-certificate>";
      return JSON.stringify(parsed);
    }
  } catch {
    // Leave non-JSON payloads untouched.
  }
  return chunk;
}

const repoEnv = loadMobileRepoEnv();

// Include the major version, which Expo ignores, to prevent OTAs reaching older store binaries.
const appConfig = fs.readFileSync(path.join(__dirname, "app.config.ts"), "utf8");
const version =
  repoEnv.T3CODE_MOBILE_VERSION?.trim() ||
  appConfig.match(/^ {2}version: repoEnv\.T3CODE_MOBILE_VERSION \?\? "([^"]+)"/m)?.[1];
const majorVersion = version?.match(/^(\d+)\./)?.[1];
if (!majorVersion) {
  throw new Error("fingerprint.config.js could not read the app version from app.config.ts");
}

const extraSources = [
  { type: "contents", id: "appMajorVersion", contents: majorVersion },
  // Expo skips symlinks when hashing local modules.
  {
    type: "file",
    filePath: "../../native/apple-speech/AppleSpeechEngine.swift",
    reasons: ["appleSpeech"],
  },
  // Read by withAndroidBaselineProfile at prebuild, so Expo doesn't see it as a plugin source.
  {
    type: "file",
    filePath: "plugins/android-baseline-prof.txt",
    reasons: ["androidBaselineProfile"],
  },
];

const codeSigningCertPath = repoEnv.T3CODE_MOBILE_CODE_SIGNING_CERTIFICATE?.trim();
if (codeSigningCertPath) {
  const resolvedCertPath = path.resolve(__dirname, codeSigningCertPath);
  if (!fs.existsSync(resolvedCertPath)) {
    throw new Error(
      `fingerprint.config.js could not find T3CODE_MOBILE_CODE_SIGNING_CERTIFICATE at ${resolvedCertPath}`,
    );
  }
  const certDigest = crypto
    .createHash("sha256")
    .update(fs.readFileSync(resolvedCertPath))
    .digest("hex");
  extraSources.push({
    type: "contents",
    id: "codeSigningCertificateSha256",
    contents: certDigest,
  });
}

module.exports = {
  nativeModuleSourceType: "files",
  extraSources,
  fileHookTransform,
};
