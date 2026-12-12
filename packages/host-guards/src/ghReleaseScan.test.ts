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
      { env: fx.env },
    );
    expect(cleanVerdict.verdict, cleanVerdict.reason).toBe("allow");

    const missing = decideGhText(
      ["release", "upload", "v1.0.0", cleanTar, "-R", REPO],
      fx.root,
      fx.config,
      { env: fx.env, gitleaksBin: null },
    );
    expect(missing.verdict).toBe("deny");
    expect(missing.reason).toContain("gitleaks is not installed");

    const labelLeak = decideGhText(
      ["release", "upload", "v1.0.0", `${cleanTar}#Built on ${BANNED_HOST}`, "-R", REPO],
      fx.root,
      fx.config,
      { env: fx.env },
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
      { env: fx.env },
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
      { env: fx.env },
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
      { env: fx.env },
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
      { env: fx.env },
    );
    expect(secretComment.verdict).toBe("deny");
    expect(secretComment.reason).toContain("tailscale-key");

    const okComment = decideGhText(
      ["issue", "comment", "1", "-R", "example-org/private-app", "-b", `host=${BANNED_HOST}`],
      fx.root,
      fx.config,
      { env: fx.env },
    );
    expect(okComment.verdict).toBe("allow");
  });
});
