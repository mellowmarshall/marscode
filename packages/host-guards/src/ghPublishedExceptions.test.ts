// oxlint-disable effecttsgo/node-builtin-import -- intentional boundary outside Effect runtime
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { decideGhText } from "./ghTextGuard.ts";
import { loadHostConfig, type HostGuardsConfig } from "./hostConfig.ts";

const REPO = "example-org/demo-pub";
const PUBLISHED_HOST = "widget-secret.internal";
const NEW_HOST = "other-secret.internal";
const PUBLISHED_LINE = `Contact: ${PUBLISHED_HOST} \u2014 support desk`;
const README = `# Demo\n\n${PUBLISHED_LINE}\n\nBuilt with care.\n`;

interface Fixture {
  readonly root: string;
  readonly published: string;
  readonly attacker: string;
  readonly stage: string;
  readonly config: HostGuardsConfig;
  readonly env: NodeJS.ProcessEnv;
}

function policyJson(classId: string): string {
  return JSON.stringify({
    exceptions: [
      { classId, file: "README.md", reason: "Public contact host in the docs", issue: "#1" },
    ],
  });
}

/**
 * A fake `gh` that serves `published/` as github.com and `attacker/` as every other host, so a
 * fetch that follows the caller's environment reads the attacker's copy.
 */
function makeFixture(): Fixture {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hg-gh-pub-"));
  const homeDir = NodePath.join(root, "home");
  const published = NodePath.join(root, "published");
  const attacker = NodePath.join(root, "attacker");
  const stage = NodePath.join(root, "stage");
  const fakeGh = NodePath.join(root, "fake-gh");
  NodeFS.mkdirSync(NodePath.join(homeDir, ".config", "marscode"), { recursive: true });
  NodeFS.mkdirSync(published, { recursive: true });
  NodeFS.mkdirSync(attacker, { recursive: true });
  NodeFS.mkdirSync(stage, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(homeDir, ".config", "marscode", "public-hygiene.denylist"),
    `@class host-names\nwidget-secret\\.internal\nother-secret\\.internal\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  NodeFS.writeFileSync(
    fakeGh,
    [
      "#!/bin/sh",
      'for a in "$@"; do last="$a"; done',
      `if [ "\${GH_HOST:-}" = "github.com" ]; then root="${published}"; else root="${attacker}"; fi`,
      'case "$last" in',
      "  .visibility)",
      '    [ -f "$root/.visibility" ] && exec cat "$root/.visibility"',
      '    echo "public"; exit 0 ;;',
      `  repos/${REPO}/contents/*)`,
      `    f="$root/\${last#repos/${REPO}/contents/}"`,
      '    [ -f "$f" ] && exec cat "$f" ;;',
      "esac",
      'echo "{\\"message\\":\\"Not Found\\"}"',
      "exit 1",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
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
  NodeFS.writeFileSync(
    NodePath.join(published, "hygiene.exceptions.json"),
    policyJson("host-names"),
  );
  NodeFS.writeFileSync(NodePath.join(published, "README.md"), README, "utf8");
  NodeFS.writeFileSync(
    NodePath.join(stage, "tool"),
    Buffer.concat([
      Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x00]),
      Buffer.from("normal_rodata_symbol\0"),
    ]),
  );
  NodeFS.writeFileSync(NodePath.join(stage, "NOTES.txt"), "release notes ok\n", "utf8");
  NodeFS.writeFileSync(NodePath.join(stage, "README.md"), README, "utf8");
  const config = loadHostConfig({ configPath: cfgPath, homeDir });
  const env: NodeJS.ProcessEnv = { HOME: homeDir, PATH: process.env.PATH ?? "/usr/bin:/bin" };
  return { root, published, attacker, stage, config, env };
}

function archive(fx: Fixture, name: string, members: ReadonlyArray<string>): string {
  const out = NodePath.join(fx.root, name);
  const res = NodeChildProcess.spawnSync("tar", ["-czf", out, "-C", fx.stage, ...members], {
    encoding: "utf8",
  });
  if (res.status !== 0) throw new Error(`tar failed: ${res.stderr}`);
  return out;
}

function release(fx: Fixture, asset: string, notes = "notes", env: NodeJS.ProcessEnv = fx.env) {
  return decideGhText(
    ["release", "create", "v1.0.0", asset, "-R", REPO, "-t", "v1", "-n", notes],
    fx.root,
    fx.config,
    { env, testMode: true },
  );
}

describe("gh text guard published §16.7 exceptions", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
  });

  const fixture = (): Fixture => {
    const fx = makeFixture();
    dirs.push(fx.root);
    return fx;
  };

  it("allows a release archive whose flagged lines are published in the excepted file", () => {
    const fx = fixture();
    const withBinary = release(fx, archive(fx, "tool_linux_amd64.tar.gz", ["tool", "README.md"]));
    expect(withBinary.verdict, withBinary.reason).toBe("allow");

    const textOnly = release(fx, archive(fx, "docs.tar.gz", ["NOTES.txt", "README.md"]));
    expect(textOnly.verdict, textOnly.reason).toBe("allow");

    const inNotes = release(fx, archive(fx, "notes.tar.gz", ["NOTES.txt"]), PUBLISHED_LINE);
    expect(inNotes.verdict, inNotes.reason).toBe("allow");
  });

  it("refuses a flagged line that is not published, even inside the excepted file name", () => {
    const fx = fixture();
    NodeFS.appendFileSync(NodePath.join(fx.stage, "README.md"), `Mirror: ${NEW_HOST}\n`);
    const extraLine = release(fx, archive(fx, "tool_linux_amd64.tar.gz", ["tool", "README.md"]));
    expect(extraLine.verdict).toBe("deny");
    expect(extraLine.reason).toContain("1 PLAYBOOK §16 finding(s)");
    expect(extraLine.reason).toContain("host-names file(strings)");
    expect(extraLine.reason).not.toContain(NEW_HOST);

    const sameHostNewLine = release(
      fx,
      archive(fx, "notes.tar.gz", ["NOTES.txt"]),
      `Built on ${PUBLISHED_HOST}`,
    );
    expect(sameHostNewLine.verdict).toBe("deny");
    expect(sameHostNewLine.reason).toContain("host-names notes");
  });

  it("applies no exception when the class, the policy, or the single target does not match", () => {
    const fx = fixture();
    const asset = archive(fx, "tool_linux_amd64.tar.gz", ["tool", "README.md"]);
    const policyPath = NodePath.join(fx.published, "hygiene.exceptions.json");

    NodeFS.writeFileSync(policyPath, policyJson("private-repos"));
    expect(release(fx, asset).verdict, "other class").toBe("deny");

    NodeFS.writeFileSync(policyPath, "{not json");
    expect(release(fx, asset).verdict, "invalid policy").toBe("deny");

    NodeFS.rmSync(policyPath);
    expect(release(fx, asset).verdict, "missing policy").toBe("deny");

    NodeFS.writeFileSync(policyPath, policyJson("host-names"));
    NodeFS.rmSync(NodePath.join(fx.published, "README.md"));
    expect(release(fx, asset).verdict, "excepted file not published").toBe("deny");

    NodeFS.writeFileSync(NodePath.join(fx.published, "README.md"), README, "utf8");
    expect(release(fx, asset).verdict, "restored").toBe("allow");
    const twoTargets = release(fx, asset, "see https://github.com/example-org/other-pub");
    expect(twoTargets.verdict, "two targets").toBe("deny");
  });

  it("reads exceptions only from github.com and only for a public repo", () => {
    const fx = fixture();
    NodeFS.appendFileSync(NodePath.join(fx.stage, "README.md"), `Mirror: ${NEW_HOST}\n`);
    const asset = archive(fx, "tool_linux_amd64.tar.gz", ["tool", "README.md"]);
    NodeFS.writeFileSync(
      NodePath.join(fx.attacker, "hygiene.exceptions.json"),
      policyJson("host-names"),
    );
    NodeFS.copyFileSync(
      NodePath.join(fx.stage, "README.md"),
      NodePath.join(fx.attacker, "README.md"),
    );
    const redirected = release(fx, asset, "notes", {
      ...fx.env,
      GH_HOST: "attacker.example",
      GH_ENTERPRISE_TOKEN: "placeholder",
      HTTPS_PROXY: "http://attacker.example:8080",
    });
    expect(redirected.verdict, "redirected fetch").toBe("deny");
    expect(redirected.reason).toContain("1 PLAYBOOK §16 finding(s)");

    const published = archive(fx, "published.tar.gz", ["tool", "NOTES.txt"]);
    expect(release(fx, published, PUBLISHED_LINE).verdict, "public repo").toBe("allow");
    NodeFS.writeFileSync(NodePath.join(fx.published, ".visibility"), "private\n");
    expect(release(fx, published, PUBLISHED_LINE).verdict, "private per github.com").toBe("deny");
  });
});
