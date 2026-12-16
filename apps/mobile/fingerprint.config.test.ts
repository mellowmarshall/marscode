import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { describe, expect, it } from "vite-plus/test";

const require = NodeModule.createRequire(import.meta.url);
const MOBILE_DIR = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const fingerprintConfig = require(NodePath.join(MOBILE_DIR, "fingerprint.config.js")) as {
  readonly fileHookTransform: (
    source:
      | { readonly type: "file"; readonly filePath: string }
      | { readonly type: "contents"; readonly id: string },
    chunk: Buffer | string | null,
    isEndOfFile: boolean,
    encoding: BufferEncoding,
  ) => Buffer | string | null;
};

describe("fingerprint.config.js fileHookTransform", () => {
  it("normalizes updates.codeSigningCertificate across checkout paths for expoConfig contents only", () => {
    const configA = JSON.stringify({
      name: "T3 Code",
      updates: {
        codeSigningCertificate: "/home/dev/marscode/apps/mobile/certs/ota.pem",
        codeSigningMetadata: { alg: "rsa-v1_5-sha256", keyid: "main" },
        url: "https://u.expo.dev/example",
      },
    });
    const configB = JSON.stringify({
      name: "T3 Code",
      updates: {
        codeSigningCertificate: "/data/worktrees/feature-1/apps/mobile/certs/ota.pem",
        codeSigningMetadata: { alg: "rsa-v1_5-sha256", keyid: "main" },
        url: "https://u.expo.dev/example",
      },
    });

    const outA = fingerprintConfig.fileHookTransform(
      { type: "contents", id: "expoConfig" },
      configA,
      true,
      "utf8",
    );
    const outB = fingerprintConfig.fileHookTransform(
      { type: "contents", id: "expoConfig" },
      configB,
      true,
      "utf8",
    );

    expect(outA).toBe(outB);
    expect(String(outA)).not.toContain("/home/dev/marscode");
    expect(String(outA)).toContain("<code-signing-certificate>");
    expect(String(outA)).toContain('"keyid":"main"');
  });

  it("leaves non-expoConfig sources and expoConfig without codeSigningCertificate untouched", () => {
    const otherContents = JSON.stringify({ updates: { codeSigningCertificate: "/abs/path.pem" } });
    expect(
      fingerprintConfig.fileHookTransform(
        { type: "contents", id: "packageJson:scripts" },
        otherContents,
        true,
        "utf8",
      ),
    ).toBe(otherContents);
    expect(
      fingerprintConfig.fileHookTransform(
        { type: "file", filePath: "app.config.ts" },
        otherContents,
        true,
        "utf8",
      ),
    ).toBe(otherContents);

    const noCert = JSON.stringify({ name: "T3 Code", updates: { url: "https://u.expo.dev/x" } });
    expect(
      fingerprintConfig.fileHookTransform(
        { type: "contents", id: "expoConfig" },
        noCert,
        true,
        "utf8",
      ),
    ).toBe(noCert);
  });
});
