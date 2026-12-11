const { withAppBuildGradle } = require("expo/config-plugins");

const SENTINEL = "T3CODE_ANDROID_KEYSTORE_PATH";

const RELEASE_SIGNING_BLOCK = `        release {
            def keystorePath = System.getenv("T3CODE_ANDROID_KEYSTORE_PATH")
            if (keystorePath != null && !keystorePath.trim().isEmpty()) {
                def storePasswordValue = System.getenv("T3CODE_ANDROID_KEYSTORE_PASSWORD")
                def keyAliasValue = System.getenv("T3CODE_ANDROID_KEY_ALIAS")
                def keyPasswordValue = System.getenv("T3CODE_ANDROID_KEY_PASSWORD")
                if (!storePasswordValue || !keyAliasValue || !keyPasswordValue) {
                    throw new GradleException("T3CODE_ANDROID_KEYSTORE_PATH requires T3CODE_ANDROID_KEYSTORE_PASSWORD, T3CODE_ANDROID_KEY_ALIAS, and T3CODE_ANDROID_KEY_PASSWORD.")
                }
                storeFile file(keystorePath)
                storePassword storePasswordValue
                keyAlias keyAliasValue
                keyPassword keyPasswordValue
            }
        }`;

function applyAndroidReleaseSigning(contents) {
  if (contents.includes(SENTINEL)) {
    return contents;
  }

  const signingStart = contents.indexOf("signingConfigs {");
  if (signingStart === -1) {
    throw new Error(
      "withAndroidReleaseSigning: could not locate signingConfigs block in app/build.gradle.",
    );
  }
  const debugBlockMatch = /debug\s*\{[\s\S]*?\n\s*\}/.exec(contents.slice(signingStart));
  if (!debugBlockMatch) {
    throw new Error(
      "withAndroidReleaseSigning: could not locate signingConfigs.debug block in app/build.gradle.",
    );
  }
  const insertAt = signingStart + debugBlockMatch.index + debugBlockMatch[0].length;
  let next = `${contents.slice(0, insertAt)}\n${RELEASE_SIGNING_BLOCK}${contents.slice(insertAt)}`;

  const releaseStart = next.indexOf("buildTypes {");
  if (releaseStart === -1) {
    throw new Error(
      "withAndroidReleaseSigning: could not locate buildTypes block in app/build.gradle.",
    );
  }
  const afterBuildTypes = next.slice(releaseStart);
  const releaseBlockMatch = /release\s*\{[\s\S]*?\}/.exec(afterBuildTypes);
  if (!releaseBlockMatch) {
    throw new Error(
      "withAndroidReleaseSigning: could not locate buildTypes.release block in app/build.gradle.",
    );
  }
  const releaseBlock = releaseBlockMatch[0];
  const updatedReleaseBlock = releaseBlock.replace(
    /^(\s*)signingConfig\s*=?\s*signingConfigs\.debug\b/m,
    '$1signingConfig System.getenv("T3CODE_ANDROID_KEYSTORE_PATH") ? signingConfigs.release : signingConfigs.debug',
  );
  if (updatedReleaseBlock === releaseBlock) {
    throw new Error(
      "withAndroidReleaseSigning: could not locate release signingConfig signingConfigs.debug in app/build.gradle.",
    );
  }
  const blockStart = releaseStart + releaseBlockMatch.index;
  next = `${next.slice(0, blockStart)}${updatedReleaseBlock}${next.slice(blockStart + releaseBlock.length)}`;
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
