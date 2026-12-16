// oxlint-disable effecttsgo/node-builtin-import -- intentional boundary outside Effect runtime
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { loadHostConfig, type HostGuardsConfig } from "./hostConfig.ts";
import { decidePush } from "./pushGuard.ts";

const SAMPLE_TS_TOKEN = ["tskey", "auth", `${"a".repeat(8)}${"b".repeat(8)}`].join("-");
const BANNED_HOST = "widget-secret.internal";

function runGit(
  cwd: string,
  args: ReadonlyArray<string>,
  email = "12345+tester@users.noreply.github.com",
): string {
  const res = NodeChildProcess.spawnSync("/usr/bin/git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      PATH: "/usr/bin:/bin",
      HOME: cwd,
      GIT_AUTHOR_NAME: "Test Bot",
      GIT_AUTHOR_EMAIL: email,
      GIT_COMMITTER_NAME: "Test Bot",
      GIT_COMMITTER_EMAIL: email,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return (res.stdout ?? "").trim();
}

function makeFixture(visibility: "public" | "private"): {
  readonly root: string;
  readonly config: HostGuardsConfig;
  readonly worktreeDir: string;
  readonly primaryDir: string;
  readonly env: NodeJS.ProcessEnv;
} {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hg-push-scan-"));
  const sourceRoot = NodePath.join(root, "source");
  const dataRoot = NodePath.join(root, "data");
  const stateDir = NodePath.join(root, "state");
  const homeDir = NodePath.join(root, "home");
  const bareOrigin = NodePath.join(root, "origin.git");
  const primaryDir = NodePath.join(sourceRoot, "demo-app");
  const worktreeDir = NodePath.join(dataRoot, "demo-app", "feat-1");
  const fakeGh = NodePath.join(root, "fake-gh");

  NodeFS.mkdirSync(sourceRoot, { recursive: true });
  NodeFS.mkdirSync(NodePath.join(dataRoot, "demo-app"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(homeDir, ".config", "marscode"), { recursive: true });
  NodeFS.mkdirSync(bareOrigin, { recursive: true });
  NodeFS.mkdirSync(primaryDir, { recursive: true });

  NodeFS.writeFileSync(
    NodePath.join(homeDir, ".config", "marscode", "public-hygiene.denylist"),
    `@class host-names\nwidget-secret\\.internal\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  NodeFS.writeFileSync(fakeGh, `#!/bin/sh\necho "${visibility}"\n`, { mode: 0o755 });

  runGit(bareOrigin, ["init", "--bare", "-b", "main"]);
  runGit(primaryDir, ["init", "-b", "main"]);
  runGit(primaryDir, ["remote", "add", "origin", bareOrigin]);
  NodeFS.writeFileSync(NodePath.join(primaryDir, "README.md"), "# Demo\n", "utf8");
  runGit(primaryDir, ["add", "."]);
  runGit(primaryDir, ["commit", "-m", "initial commit"]);
  runGit(primaryDir, ["push", "-u", "origin", "main"]);
  runGit(primaryDir, ["remote", "set-head", "origin", "main"]);
  runGit(primaryDir, [
    "remote",
    "set-url",
    "origin",
    "https://github.com/example-org/demo-app.git",
  ]);
  runGit(primaryDir, [
    "config",
    `url.${bareOrigin}.insteadOf`,
    "https://github.com/example-org/demo-app.git",
  ]);
  runGit(primaryDir, ["worktree", "add", worktreeDir, "-b", "feat/1"]);

  const cfgPath = NodePath.join(root, "host-guards.json");
  NodeFS.writeFileSync(
    cfgPath,
    JSON.stringify({
      orgs: ["example-org"],
      sourceRoot,
      dataRoot,
      stateDir,
      queueRoot: NodePath.join(dataRoot, ".ship-queue"),
      realGit: "/usr/bin/git",
      realGh: fakeGh,
    }),
    "utf8",
  );
  const config = loadHostConfig({ configPath: cfgPath, homeDir });
  const env: NodeJS.ProcessEnv = { HOME: homeDir, PATH: process.env.PATH ?? "/usr/bin:/bin" };
  return { root, config, worktreeDir, primaryDir, env };
}

describe("pushContentScan", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks secrets, hygiene PII, allowlist edits, missing gitleaks, and -q bypass on public branch pushes", () => {
    const fx = makeFixture("public");
    dirs.push(fx.root);

    NodeFS.writeFileSync(NodePath.join(fx.worktreeDir, "clean.txt"), "hello world\n", "utf8");
    runGit(fx.worktreeDir, ["add", "clean.txt"]);
    runGit(fx.worktreeDir, ["commit", "-m", "add clean file"]);
    const cleanPush = decidePush(["origin", "HEAD:feat/1"], fx.worktreeDir, fx.env, [], fx.config, {
      testMode: true,
    });
    expect(cleanPush.verdict, cleanPush.reason).toBe("allow");

    const missing = decidePush(["origin", "HEAD:feat/1"], fx.worktreeDir, fx.env, [], fx.config, {
      gitleaksBin: null,
      testMode: true,
    });
    expect(missing.verdict).toBe("deny");
    expect(missing.reason).toContain("gitleaks is not installed");

    NodeFS.writeFileSync(
      NodePath.join(fx.worktreeDir, "secret.txt"),
      `token=${SAMPLE_TS_TOKEN}\n`,
      "utf8",
    );
    runGit(fx.worktreeDir, ["add", "secret.txt"]);
    runGit(fx.worktreeDir, ["commit", "-m", "add secret"]);
    const secretPush = decidePush(
      ["-q", "origin", "HEAD:feat/1"],
      fx.worktreeDir,
      fx.env,
      [],
      fx.config,
      { testMode: true },
    );
    expect(secretPush.verdict).toBe("deny");
    expect(secretPush.reason).toContain("tailscale-key");
    expect(secretPush.reason).not.toContain(SAMPLE_TS_TOKEN);

    runGit(fx.worktreeDir, ["reset", "--hard", "HEAD~1"]);
    NodeFS.writeFileSync(NodePath.join(fx.worktreeDir, "pii.txt"), `host=${BANNED_HOST}\n`, "utf8");
    runGit(fx.worktreeDir, ["add", "pii.txt"]);
    runGit(fx.worktreeDir, ["commit", "-m", "add pii"]);
    const piiPush = decidePush(["origin", "HEAD:feat/1"], fx.worktreeDir, fx.env, [], fx.config, {
      testMode: true,
    });
    expect(piiPush.verdict).toBe("deny");
    expect(piiPush.reason).toContain("PLAYBOOK §16");
    expect(piiPush.reason).not.toContain(BANNED_HOST);

    // Without testMode, a caller-forged empty MARSCODE_HYGIENE_DENYLIST must not disable the denylist.
    const emptyDeny = NodePath.join(fx.root, "empty-deny");
    NodeFS.writeFileSync(emptyDeny, "", { mode: 0o600 });
    const forgedDenyPush = decidePush(
      ["origin", "HEAD:feat/1"],
      fx.worktreeDir,
      { ...fx.env, MARSCODE_HYGIENE_DENYLIST: emptyDeny },
      [],
      fx.config,
      {
        denylistPath: NodePath.join(
          fx.root,
          "home",
          ".config",
          "marscode",
          "public-hygiene.denylist",
        ),
      },
    );
    expect(forgedDenyPush.verdict).toBe("deny");
    expect(forgedDenyPush.reason).toContain("PLAYBOOK §16");

    runGit(fx.worktreeDir, ["reset", "--hard", "HEAD~1"]);
    for (const allowlistFile of [".osv-scanner.toml", "osv-scanner.toml", "sub/.gitleaks.toml"]) {
      const fullPath = NodePath.join(fx.worktreeDir, allowlistFile);
      NodeFS.mkdirSync(NodePath.dirname(fullPath), { recursive: true });
      NodeFS.writeFileSync(fullPath, "[[IgnoredVulns]]\n", "utf8");
      runGit(fx.worktreeDir, ["add", allowlistFile]);
      runGit(fx.worktreeDir, ["commit", "-m", `edit ${allowlistFile}`]);
      const allowlistPush = decidePush(
        ["origin", "HEAD:feat/1"],
        fx.worktreeDir,
        fx.env,
        [],
        fx.config,
        { testMode: true },
      );
      expect(allowlistPush.verdict, allowlistFile).toBe("deny");
      expect(allowlistPush.reason).toContain("protected scanner allowlist");
      runGit(fx.worktreeDir, ["reset", "--hard", "HEAD~1"]);
    }
  });

  it("blocks annotated tag secrets, enforces secrets on private repos while allowing private PII, and permits clean origin/main merges", () => {
    const fx = makeFixture("private");
    dirs.push(fx.root);

    NodeFS.writeFileSync(
      NodePath.join(fx.worktreeDir, "notes.txt"),
      `internal=${BANNED_HOST}\n`,
      "utf8",
    );
    runGit(fx.worktreeDir, ["add", "notes.txt"]);
    runGit(fx.worktreeDir, ["commit", "-m", "internal note"]);
    const cleanPush = decidePush(["origin", "HEAD:feat/1"], fx.worktreeDir, fx.env, [], fx.config);
    expect(cleanPush.verdict, cleanPush.reason).toBe("allow");

    runGit(fx.worktreeDir, ["tag", "-a", "v1.0.0", "-m", `release key ${SAMPLE_TS_TOKEN}`]);
    const tagPush = decidePush(["origin", "v1.0.0"], fx.worktreeDir, fx.env, [], fx.config);
    expect(tagPush.verdict).toBe("deny");
    expect(tagPush.reason).toContain("tailscale-key");
    runGit(fx.worktreeDir, ["tag", "-d", "v1.0.0"]);

    NodeFS.writeFileSync(
      NodePath.join(fx.primaryDir, ".gitleaks.toml"),
      "[extend]\nuseDefault = true\n",
      "utf8",
    );
    runGit(fx.primaryDir, ["add", ".gitleaks.toml"]);
    runGit(fx.primaryDir, ["commit", "-m", "owner updates gitleaks config on main"]);
    runGit(fx.primaryDir, ["push", "origin", "main"]);
    runGit(fx.worktreeDir, ["fetch", "origin"]);
    runGit(fx.worktreeDir, ["merge", "--no-edit", "origin/main"]);
    const mergedPush = decidePush(["origin", "HEAD:feat/1"], fx.worktreeDir, fx.env, [], fx.config);
    expect(mergedPush.verdict, mergedPush.reason).toBe("allow");
  });

  it("blocks inline gitleaks allow comments and ignores untracked worktree .gitleaksignore files on push", () => {
    const fx = makeFixture("private");
    dirs.push(fx.root);
    const allowMarker = ["gitleaks", "allow"].join(":");

    NodeFS.writeFileSync(
      NodePath.join(fx.worktreeDir, "inline-leak.txt"),
      `token=${SAMPLE_TS_TOKEN} // ${allowMarker}\n`,
      "utf8",
    );
    runGit(fx.worktreeDir, ["add", "inline-leak.txt"]);
    runGit(fx.worktreeDir, ["commit", "-m", "secret with inline allow marker"]);
    const inlinePush = decidePush(["origin", "HEAD:feat/1"], fx.worktreeDir, fx.env, [], fx.config);
    expect(inlinePush.verdict).toBe("deny");
    expect(inlinePush.reason).toContain("tailscale-key");

    const leakSha = runGit(fx.worktreeDir, ["rev-parse", "HEAD"]);
    // Untracked worktree .gitleaksignore targeting the exact finding fingerprint must be ignored.
    NodeFS.writeFileSync(
      NodePath.join(fx.worktreeDir, ".gitleaksignore"),
      `${leakSha}:inline-leak.txt:tailscale-key:1\n`,
      "utf8",
    );
    const untrackedIgnorePush = decidePush(
      ["origin", "HEAD:feat/1"],
      fx.worktreeDir,
      fx.env,
      [],
      fx.config,
    );
    expect(untrackedIgnorePush.verdict).toBe("deny");
    expect(untrackedIgnorePush.reason).toContain("tailscale-key");

    // Planted .gitleaksignore inside the linked worktree's git dir must fail closed.
    const wtGitDir = runGit(fx.worktreeDir, ["rev-parse", "--absolute-git-dir"]);
    NodeFS.writeFileSync(
      NodePath.join(wtGitDir, ".gitleaksignore"),
      `${leakSha}:inline-leak.txt:tailscale-key:1\n`,
      "utf8",
    );
    const wtGitDirIgnorePush = decidePush(
      ["origin", "HEAD:feat/1"],
      fx.worktreeDir,
      fx.env,
      [],
      fx.config,
    );
    expect(wtGitDirIgnorePush.verdict).toBe("deny");
    expect(wtGitDirIgnorePush.reason).toContain("unexpected .gitleaksignore inside git directory");
    NodeFS.rmSync(NodePath.join(wtGitDir, ".gitleaksignore"));

    // Planted .gitleaksignore inside a primary checkout's .git dir must also fail closed.
    runGit(fx.primaryDir, ["checkout", "-b", "feat/primary-leak"]);
    NodeFS.writeFileSync(
      NodePath.join(fx.primaryDir, "primary-leak.txt"),
      `token=${SAMPLE_TS_TOKEN}\n`,
      "utf8",
    );
    runGit(fx.primaryDir, ["add", "primary-leak.txt"]);
    runGit(fx.primaryDir, ["commit", "-m", "primary secret"]);
    const primaryLeakSha = runGit(fx.primaryDir, ["rev-parse", "HEAD"]);
    const primaryGitDir = runGit(fx.primaryDir, ["rev-parse", "--absolute-git-dir"]);
    NodeFS.writeFileSync(
      NodePath.join(primaryGitDir, ".gitleaksignore"),
      `${primaryLeakSha}:primary-leak.txt:tailscale-key:1\n`,
      "utf8",
    );
    const primaryGitDirIgnorePush = decidePush(
      ["origin", "HEAD:feat/primary-leak"],
      fx.primaryDir,
      fx.env,
      [],
      fx.config,
    );
    expect(primaryGitDirIgnorePush.verdict).toBe("deny");
    expect(primaryGitDirIgnorePush.reason).toContain(
      "unexpected .gitleaksignore inside git directory",
    );
  });
});
