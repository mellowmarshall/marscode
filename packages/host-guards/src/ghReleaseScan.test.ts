// oxlint-disable effecttsgo/node-builtin-import -- intentional boundary outside Effect runtime
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { decideGhText } from "./ghTextGuard.ts";
import { loadHostConfig, type HostGuardsConfig } from "./hostConfig.ts";

const SAMPLE_TS_TOKEN = ["tskey", "auth", `${"a".repeat(8)}${"b".repeat(8)}`].join("-");
const BANNED_HOST = "widget-secret.internal";
const REPO = "example-org/demo-pub";

function makeFixture(visibility: "public" | "private"): {
  readonly root: string;
  readonly config: HostGuardsConfig;
  readonly env: NodeJS.ProcessEnv;
} {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hg-gh-rel-"));
  const homeDir = NodePath.join(root, "home");
  const fakeGh = NodePath.join(root, "fake-gh");
  NodeFS.mkdirSync(NodePath.join(homeDir, ".config", "marscode"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(homeDir, ".config", "marscode", "public-hygiene.denylist"),
    `@class host-names\nwidget-secret\\.internal\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  NodeFS.writeFileSync(fakeGh, `#!/bin/sh\necho "${visibility}"\n`, { mode: 0o755 });
  const cfgPath = NodePath.join(root, "host-guards.json");
  NodeFS.writeFileSync(
    cfgPath,
    JSON.stringify({
      orgs: ["example-org"],
      sourceRoot: NodePath.join(root, "src"),
      dataRoot: NodePath.join(root, "data"),
      stateDir: NodePath.join(root, "state"),
      realGit: "/usr/bin/git",
      realGh: fakeGh,
    }),
    "utf8",
  );
  const config = loadHostConfig({ configPath: cfgPath, homeDir });
  const env: NodeJS.ProcessEnv = { HOME: homeDir, PATH: process.env.PATH ?? "/usr/bin:/bin" };
  return { root, config, env };
}

function execOrThrow(cmd: string, args: ReadonlyArray<string>, cwd: string): void {
  const res = NodeChildProcess.spawnSync(cmd, args, { cwd, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed: ${res.stderr}`);
  }
}

describe("gh release asset and secret scanning", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("scans tar.gz, zip/apk, raw binaries, #label syntax, and fails closed when gitleaks is missing", () => {
    const fx = makeFixture("public");
    dirs.push(fx.root);
    const stage = NodePath.join(fx.root, "stage");
    NodeFS.mkdirSync(stage, { recursive: true });

    NodeFS.writeFileSync(NodePath.join(stage, "clean.txt"), "release notes ok\n", "utf8");
    const cleanTar = NodePath.join(fx.root, "clean.tar.gz");
    execOrThrow("tar", ["-czf", cleanTar, "-C", stage, "clean.txt"], fx.root);
    const cleanVerdict = decideGhText(
      ["release", "upload", "v1.0.0", cleanTar, "-R", REPO],
      fx.root,
      fx.config,
      { env: fx.env, testMode: true },
    );
    expect(cleanVerdict.verdict, cleanVerdict.reason).toBe("allow");

    const missing = decideGhText(
      ["release", "upload", "v1.0.0", cleanTar, "-R", REPO],
      fx.root,
      fx.config,
      { env: fx.env, gitleaksBin: null, testMode: true },
    );
    expect(missing.verdict).toBe("deny");
    expect(missing.reason).toContain("gitleaks is not installed");

    const labelLeak = decideGhText(
      ["release", "upload", "v1.0.0", `${cleanTar}#Built on ${BANNED_HOST}`, "-R", REPO],
      fx.root,
      fx.config,
      { env: fx.env, testMode: true },
    );
    expect(labelLeak.verdict).toBe("deny");
    expect(labelLeak.reason).toContain("asset-label");

    NodeFS.writeFileSync(NodePath.join(stage, "leak.txt"), `token=${SAMPLE_TS_TOKEN}\n`, "utf8");
    const secretTar = NodePath.join(fx.root, "secret.tar.gz");
    execOrThrow("tar", ["-czf", secretTar, "-C", stage, "leak.txt"], fx.root);
    const tarSecretVerdict = decideGhText(
      ["release", "create", "v1.0.0", secretTar, "-R", REPO, "-t", "v1", "-n", "notes"],
      fx.root,
      fx.config,
      { env: fx.env, testMode: true },
    );
    expect(tarSecretVerdict.verdict).toBe("deny");
    expect(tarSecretVerdict.reason).toContain("tailscale-key");
    expect(tarSecretVerdict.reason).not.toContain(SAMPLE_TS_TOKEN);

    NodeFS.writeFileSync(NodePath.join(stage, "pii.txt"), `endpoint=${BANNED_HOST}\n`, "utf8");
    const piiZip = NodePath.join(fx.root, "app.apk");
    execOrThrow(
      "python3",
      [
        "-c",
        "import sys, zipfile\nwith zipfile.ZipFile(sys.argv[1], 'w') as z:\n z.write(sys.argv[2], 'pii.txt')",
        piiZip,
        NodePath.join(stage, "pii.txt"),
      ],
      stage,
    );
    const zipPiiVerdict = decideGhText(
      ["release", "upload", "v1.0.0", piiZip, "-R", REPO],
      fx.root,
      fx.config,
      { env: fx.env, testMode: true },
    );
    expect(zipPiiVerdict.verdict).toBe("deny");
    expect(zipPiiVerdict.reason).toContain("PLAYBOOK §16");

    const fakeElf = NodePath.join(fx.root, "tool.bin");
    NodeFS.writeFileSync(
      fakeElf,
      Buffer.concat([
        Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x00]),
        Buffer.from(`API_ENUM_CONSTANT_NAME\0embedded=${SAMPLE_TS_TOKEN}\0`),
      ]),
    );
    const elfVerdict = decideGhText(
      ["release", "upload", "v1.0.0", fakeElf, "-R", REPO],
      fx.root,
      fx.config,
      { env: fx.env, testMode: true },
    );
    expect(elfVerdict.verdict).toBe("deny");
    expect(elfVerdict.reason).toContain("tailscale-key");
  });

  it("still blocks secrets on private repos while allowing non-secret text", () => {
    const fx = makeFixture("private");
    dirs.push(fx.root);
    const secretComment = decideGhText(
      ["issue", "comment", "1", "-R", "example-org/private-app", "-b", `key=${SAMPLE_TS_TOKEN}`],
      fx.root,
      fx.config,
      { env: fx.env, testMode: true },
    );
    expect(secretComment.verdict).toBe("deny");
    expect(secretComment.reason).toContain("tailscale-key");

    const okComment = decideGhText(
      ["issue", "comment", "1", "-R", "example-org/private-app", "-b", `host=${BANNED_HOST}`],
      fx.root,
      fx.config,
      { env: fx.env, testMode: true },
    );
    expect(okComment.verdict).toBe("allow");
  });

  it("allows compiled UPPER_SNAKE_CASE enum strings inside tar.gz binaries while blocking real secrets, .ipa/.aab archives, and inline allow comments", () => {
    const fx = makeFixture("public");
    dirs.push(fx.root);
    const stage = NodePath.join(fx.root, "bin-stage");
    NodeFS.mkdirSync(stage, { recursive: true });

    // Reproduces Go .rodata packing where a JSON key sits next to an UPPER_SNAKE_CASE enum name.
    const enumPayload = ["keyAlgorithm", '":"', "KEY_ALG", "_RSA_", "2048", '"'].join("");
    const cleanBin = NodePath.join(stage, "tool");
    NodeFS.writeFileSync(
      cleanBin,
      Buffer.concat([
        Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x00]),
        Buffer.from(`${enumPayload}\0normal_rodata_symbol\0`),
      ]),
    );
    const cleanBinTar = NodePath.join(fx.root, "tool_linux_amd64.tar.gz");
    execOrThrow("tar", ["-czf", cleanBinTar, "-C", stage, "tool"], fx.root);
    const cleanBinVerdict = decideGhText(
      ["release", "create", "v1.0.0", cleanBinTar, "-R", REPO, "-t", "v1", "-n", "notes"],
      fx.root,
      fx.config,
      { env: fx.env, testMode: true },
    );
    expect(cleanBinVerdict.verdict, cleanBinVerdict.reason).toBe("allow");

    // A real high-entropy generic secret inside a compiled binary in a tar.gz must still be blocked.
    const realApiVal = ["a8f9k2m7", "p4q1r6s3", "t0v5w8x2", "y7z4b9c1"].join("");
    const realUpperVal = ["JBSW", "Y3DP", "EHPK", "3PXP", "7Q2R", "8T4V", "9W6X", "3Y5Z"].join("");
    const leakBin = NodePath.join(stage, "leak-tool");
    NodeFS.writeFileSync(
      leakBin,
      Buffer.concat([
        Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x00]),
        Buffer.from(`${["api", "_key"].join("")}="${realApiVal}"\0`),
      ]),
    );
    const leakBinTar = NodePath.join(fx.root, "leak_linux_amd64.tar.gz");
    execOrThrow("tar", ["-czf", leakBinTar, "-C", stage, "leak-tool"], fx.root);
    const leakBinVerdict = decideGhText(
      ["release", "upload", "v1.0.0", leakBinTar, "-R", REPO],
      fx.root,
      fx.config,
      { env: fx.env, testMode: true },
    );
    expect(leakBinVerdict.verdict).toBe("deny");
    expect(leakBinVerdict.reason).toContain("generic-api-key");

    const upperSecretBin = NodePath.join(stage, "upper-secret-tool");
    NodeFS.writeFileSync(
      upperSecretBin,
      Buffer.concat([
        Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x00]),
        Buffer.from(`${["totp", "_secret"].join("")}="${realUpperVal}"\0`),
      ]),
    );
    const upperBinTar = NodePath.join(fx.root, "upper_linux_amd64.tar.gz");
    execOrThrow("tar", ["-czf", upperBinTar, "-C", stage, "upper-secret-tool"], fx.root);
    const upperVerdict = decideGhText(
      ["release", "upload", "v1.0.0", upperBinTar, "-R", REPO],
      fx.root,
      fx.config,
      { env: fx.env, testMode: true },
    );
    expect(upperVerdict.verdict).toBe("deny");
    expect(upperVerdict.reason).toContain("generic-api-key");

    // .ipa and .aab compressed zip payloads must be decompressed and scanned for secrets and PII.
    for (const ext of [".ipa", ".aab"]) {
      const secretCfg = NodePath.join(stage, `cfg${ext}.txt`);
      NodeFS.writeFileSync(secretCfg, `token=${SAMPLE_TS_TOKEN}\n`, "utf8");
      const archivePath = NodePath.join(fx.root, `app${ext}`);
      execOrThrow(
        "python3",
        [
          "-c",
          "import sys, zipfile\nwith zipfile.ZipFile(sys.argv[1], 'w', zipfile.ZIP_DEFLATED) as z:\n z.write(sys.argv[2], 'Payload/App/config.txt')",
          archivePath,
          secretCfg,
        ],
        stage,
      );
      const verdict = decideGhText(
        ["release", "upload", "v1.0.0", archivePath, "-R", REPO],
        fx.root,
        fx.config,
        { env: fx.env, testMode: true },
      );
      expect(verdict.verdict, `${ext} secret should be denied`).toBe("deny");
      expect(verdict.reason).toContain("tailscale-key");
    }

    // Inline gitleaks allow marker must not suppress secret detection in posted gh text.
    const allowMarker = ["gitleaks", "allow"].join(":");
    const inlineComment = decideGhText(
      ["issue", "comment", "1", "-R", REPO, "-b", `token=${SAMPLE_TS_TOKEN} // ${allowMarker}`],
      fx.root,
      fx.config,
      { env: fx.env, testMode: true },
    );
    expect(inlineComment.verdict).toBe("deny");
    expect(inlineComment.reason).toContain("tailscale-key");
  });
});
