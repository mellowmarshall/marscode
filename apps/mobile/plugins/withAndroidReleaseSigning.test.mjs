import { describe, expect, it } from "vite-plus/test";

import withAndroidReleaseSigning from "./withAndroidReleaseSigning.cjs";

const { applyAndroidReleaseSigning } = withAndroidReleaseSigning;

const SAMPLE_BUILD_GRADLE = `android {
    signingConfigs {
        debug {
            storeFile file('debug.keystore')
            storePassword 'android'
            keyAlias 'androiddebugkey'
            keyPassword 'android'
        }
    }
    buildTypes {
        debug {
            signingConfig signingConfigs.debug
        }
        release {
            ndk {
                debugSymbolLevel 'NONE'
            }
            signingConfig signingConfigs.debug
            minifyEnabled true
        }
    }
}
`;

describe("withAndroidReleaseSigning", () => {
  it("injects env-backed release signing config across nested blocks and stays idempotent", () => {
    const once = applyAndroidReleaseSigning(SAMPLE_BUILD_GRADLE);
    expect(once).toContain('System.getenv("T3CODE_ANDROID_KEYSTORE_PATH")');
    expect(once).toContain('System.getenv("T3CODE_ANDROID_KEYSTORE_PASSWORD")');
    expect(once).toContain('System.getenv("T3CODE_ANDROID_KEY_ALIAS")');
    expect(once).toContain('System.getenv("T3CODE_ANDROID_KEY_PASSWORD")');
    expect(once).toContain("if (!keystoreFile.isFile())");
    expect(once).toContain("def anySigningVar =");
    expect(once).toContain(
      'signingConfig (System.getenv("T3CODE_ANDROID_KEYSTORE_PATH")?.trim() ? signingConfigs.release : signingConfigs.debug)',
    );
    expect(once).toContain("debug {\n            signingConfig signingConfigs.debug");

    const twice = applyAndroidReleaseSigning(once);
    expect(twice).toBe(once);
  });
});
