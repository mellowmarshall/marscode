const { withAppBuildGradle } = require("expo/config-plugins");

const SENTINEL = "T3CODE_ANDROID_KEYSTORE_PATH";

const RELEASE_SIGNING_BLOCK = `        release {
            def keystorePath = System.getenv("T3CODE_ANDROID_KEYSTORE_PATH")?.trim() ?: ""
            def storePasswordValue = System.getenv("T3CODE_ANDROID_KEYSTORE_PASSWORD")?.trim() ?: ""
            def keyAliasValue = System.getenv("T3CODE_ANDROID_KEY_ALIAS")?.trim() ?: ""
            def keyPasswordValue = System.getenv("T3CODE_ANDROID_KEY_PASSWORD")?.trim() ?: ""
            def anySigningVar = !keystorePath.isEmpty() || !storePasswordValue.isEmpty() || !keyAliasValue.isEmpty() || !keyPasswordValue.isEmpty()
            if (anySigningVar) {
                if (keystorePath.isEmpty() || storePasswordValue.isEmpty() || keyAliasValue.isEmpty() || keyPasswordValue.isEmpty()) {
                    throw new GradleException("Android release signing requires T3CODE_ANDROID_KEYSTORE_PATH, T3CODE_ANDROID_KEYSTORE_PASSWORD, T3CODE_ANDROID_KEY_ALIAS, and T3CODE_ANDROID_KEY_PASSWORD.")
                }
                def keystoreFile = file(keystorePath)
                if (!keystoreFile.isFile()) {
                    throw new GradleException("T3CODE_ANDROID_KEYSTORE_PATH does not exist or is not a file: " + keystorePath)
                }
                storeFile keystoreFile
                storePassword storePasswordValue
                keyAlias keyAliasValue
                keyPassword keyPasswordValue
            }
        }`;

function findNamedBlock(contents, name, fromIndex, endIndex = contents.length) {
  const slice = contents.slice(fromIndex, endIndex);
  const pattern = new RegExp(`\\b${name}\\s*\\{`);
  const match = pattern.exec(slice);
  if (!match) return null;
  const start = fromIndex + match.index;
  const openBrace = start + match[0].length - 1;
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let idx = openBrace; idx < endIndex; idx += 1) {
    const ch = contents[idx];
    if (escaped) {
      escaped = false;
      continue;
    }
    if ((inSingle || inDouble) && ch === "\\") {
      escaped = true;
      continue;
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle || inDouble) continue;
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return { start, end: idx + 1 };
      }
    }
  }
  return null;
}

function applyAndroidReleaseSigning(contents) {
  if (contents.includes(SENTINEL)) {
    return contents;
  }

  const signingConfigsBlock = findNamedBlock(contents, "signingConfigs", 0);
  if (!signingConfigsBlock) {
    throw new Error(
      "withAndroidReleaseSigning: could not locate signingConfigs block in app/build.gradle.",
    );
  }
  const debugBlock = findNamedBlock(
    contents,
    "debug",
    signingConfigsBlock.start + "signingConfigs".length,
    signingConfigsBlock.end,
  );
  if (!debugBlock) {
    throw new Error(
      "withAndroidReleaseSigning: could not locate signingConfigs.debug block in app/build.gradle.",
    );
  }
  let next = `${contents.slice(0, debugBlock.end)}\n${RELEASE_SIGNING_BLOCK}${contents.slice(debugBlock.end)}`;

  const buildTypesBlock = findNamedBlock(next, "buildTypes", 0);
  if (!buildTypesBlock) {
    throw new Error(
      "withAndroidReleaseSigning: could not locate buildTypes block in app/build.gradle.",
    );
  }
  const releaseBlockRange = findNamedBlock(
    next,
    "release",
    buildTypesBlock.start + "buildTypes".length,
    buildTypesBlock.end,
  );
  if (!releaseBlockRange) {
    throw new Error(
      "withAndroidReleaseSigning: could not locate buildTypes.release block in app/build.gradle.",
    );
  }
  const releaseBlock = next.slice(releaseBlockRange.start, releaseBlockRange.end);
  const updatedReleaseBlock = releaseBlock.replace(
    /^(\s*)signingConfig\s*=?\s*signingConfigs\.debug\b/m,
    '$1signingConfig (System.getenv("T3CODE_ANDROID_KEYSTORE_PATH")?.trim() ? signingConfigs.release : signingConfigs.debug)',
  );
  if (updatedReleaseBlock === releaseBlock) {
    throw new Error(
      "withAndroidReleaseSigning: could not locate release signingConfig signingConfigs.debug in app/build.gradle.",
    );
  }
  next = `${next.slice(0, releaseBlockRange.start)}${updatedReleaseBlock}${next.slice(releaseBlockRange.end)}`;
  return next;
}

function withAndroidReleaseSigning(config) {
  return withAppBuildGradle(config, (nextConfig) => {
    if (nextConfig.modResults.language !== "groovy") {
      throw new Error("withAndroidReleaseSigning: only Groovy app/build.gradle is supported.");
    }
    nextConfig.modResults.contents = applyAndroidReleaseSigning(nextConfig.modResults.contents);
    return nextConfig;
  });
}

withAndroidReleaseSigning.applyAndroidReleaseSigning = applyAndroidReleaseSigning;

module.exports = withAndroidReleaseSigning;
