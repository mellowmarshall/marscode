// oxlint-disable effecttsgo/node-builtin-import -- `ship-queue init` over real git repositories: the scaffold, its refusals, CI detection, the doctor, and the generated steps run as bash.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { runInitSubcommand } from "./repoInit.ts";
import { makeSandbox, sandboxCleanups, type Sandbox } from "./testing/repoSandbox.ts";

afterEach(() => {
  for (const cleanup of sandboxCleanups.splice(0)) cleanup();
});

async function init(sb: Sandbox, args: ReadonlyArray<string>, cwd?: string) {
  const io = sb.io(cwd);
  const code = await runInitSubcommand(sb.root, args, io, { run: sb.run });
  return { code, out: io.out(), err: io.err() };
}

function bareRepo(sb: Sandbox, name: string, origin?: string): string {
  const dir = NodePath.join(sb.tmp, name);
  NodeFS.mkdirSync(dir, { recursive: true });
  sb.git(dir, ["init", "-q", "-b", "main"]);
  if (origin) sb.git(dir, ["remote", "add", "origin", origin]);
  return dir;
}

function bash(
  sb: Sandbox,
  cwd: string,
  args: ReadonlyArray<string>,
  env: Record<string, string> = {},
) {
  return NodeChildProcess.spawnSync("bash", [...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...sb.env, ...env },
  });
}

describe("ship-queue init", () => {
  it("writes the declaration and an executable steps script, base from origin's default branch", async () => {
    const sb = makeSandbox();
    const repo = sb.seed("sample-owner/sample-repo");
    const wtRoot = NodePath.join(sb.tmp, "lanes");
    const res = await init(sb, ["--worktree-root", wtRoot, "--ci-entry", "./test.sh", repo]);
    expect(res.code).toBe(0);
    expect(res.out).toBe(
      `wrote .tree-guard.conf\nwrote scripts/ship/ship-steps.sh\ninitialized ship-queue in ${repo} (repo: sample-repo, base: origin/main)\n`,
    );
    const conf = NodeFS.readFileSync(NodePath.join(repo, ".tree-guard.conf"), "utf8");
    expect(conf).toContain("base_ref=origin/main\n");
    expect(conf).toContain("ship_repo=sample-repo\n");
    expect(conf).toContain("ship_gh_repo=sample-owner/sample-repo\n");
    expect(conf).toContain(`ship_worktree_root=${wtRoot}\n`);
    expect(conf).toContain("ship_body_check=scripts/ship/ship-steps.sh body\n");
    expect(conf).toContain("ship_ci=scripts/ship/ship-steps.sh ci\n");
    expect(conf).toContain("ship_merge=scripts/ship/ship-steps.sh merge\n");
    const steps = NodePath.join(repo, "scripts/ship/ship-steps.sh");
    expect(NodeFS.statSync(steps).mode & 0o111).not.toBe(0);
    expect(bash(sb, repo, ["-n", steps]).status).toBe(0);
  });

  it("skips existing files unless --force, and --dry-run writes nothing", async () => {
    const sb = makeSandbox();
    const repo = bareRepo(sb, "dry-repo", "git@github.com:sample-owner/dry-repo.git");
    const args = ["--worktree-root", NodePath.join(sb.tmp, "lanes"), "--base-ref", "origin/main"];
    const dry = await init(sb, [...args, "--dry-run", repo]);
    expect(dry.code).toBe(0);
    expect(dry.out).toContain(`=== would write ${repo}/.tree-guard.conf ===\n`);
    expect(dry.out).toContain(`=== would write ${repo}/scripts/ship/ship-steps.sh ===\n`);
    expect(dry.out).not.toContain("initialized");
    expect(NodeFS.existsSync(NodePath.join(repo, ".tree-guard.conf"))).toBe(false);

    expect((await init(sb, [...args, repo])).code).toBe(0);
    NodeFS.writeFileSync(NodePath.join(repo, ".tree-guard.conf"), "base_ref=origin/kept\n");
    const again = await init(sb, [...args, repo]);
    expect(again.out).toContain("skip  .tree-guard.conf: exists (use --force to overwrite)\n");
    expect(again.out).toContain(
      "skip  scripts/ship/ship-steps.sh: exists (use --force to overwrite)\n",
    );
    expect(NodeFS.readFileSync(NodePath.join(repo, ".tree-guard.conf"), "utf8")).toBe(
      "base_ref=origin/kept\n",
    );
    const forced = await init(sb, [...args, "--force", repo]);
    expect(forced.out).toContain("wrote .tree-guard.conf\n");
    expect(NodeFS.readFileSync(NodePath.join(repo, ".tree-guard.conf"), "utf8")).toContain(
      "ship_repo=dry-repo\n",
    );
  });

  it("names the repo and slug from --name and --slug, and finds the repo from a subdirectory", async () => {
    const sb = makeSandbox();
    const repo = bareRepo(sb, "named-repo");
    NodeFS.mkdirSync(NodePath.join(repo, "sub"));
    const res = await init(
      sb,
      [
        "--slug",
        "sample-owner/other",
        "--name",
        "renamed",
        "--base-ref",
        "origin/trunk",
        "--worktree-root",
        "/x",
        "sub",
      ],
      repo,
    );
    expect(res.code).toBe(0);
    expect(res.out).toContain(
      `initialized ship-queue in ${repo} (repo: renamed, base: origin/trunk)`,
    );
    const conf = NodeFS.readFileSync(NodePath.join(repo, ".tree-guard.conf"), "utf8");
    expect(conf).toContain("ship_gh_repo=sample-owner/other\n");
  });

  it("refuses a target outside git, a missing origin, a non-GitHub origin, and bad arguments", async () => {
    const sb = makeSandbox();
    const plain = NodePath.join(sb.tmp, "plain");
    NodeFS.mkdirSync(plain);
    expect(await init(sb, [plain])).toEqual({
      code: 1,
      out: "",
      err: `ship-queue: target '${plain}' is not inside a git repository\n`,
    });
    const noRemote = bareRepo(sb, "no-remote");
    expect((await init(sb, [noRemote])).err).toBe(
      "ship-queue: remote 'origin' is not configured: ship-queue requires a GitHub repository remote\n",
    );
    const gitlab = bareRepo(sb, "non-gh", "https://gitlab.com/foo/bar.git");
    expect((await init(sb, [gitlab])).err).toBe(
      "ship-queue: remote 'origin' (https://gitlab.com/foo/bar.git) is not a GitHub repository: ship-queue requires a GitHub repository remote\n",
    );
    expect((await init(sb, ["--bogus"])).err).toBe(
      "ship-queue: unknown option --bogus (see ship-queue init --help)\n",
    );
    expect((await init(sb, ["a", "b"])).err).toBe(
      "ship-queue: unexpected argument 'b' (usage: ship-queue init [OPTIONS] [DIR])\n",
    );
    expect((await init(sb, ["--ci-entry"])).err).toBe(
      "ship-queue: --ci-entry requires an argument\n",
    );
    const help = await init(sb, ["--help"]);
    expect(help.code).toBe(0);
    expect(help.out).toContain("usage: ship-queue init [OPTIONS] [DIR]");
  });

  it("detects the CI entry of each project type", async () => {
    const sb = makeSandbox();
    const cases: ReadonlyArray<[string, Record<string, string>, string]> = [
      ["pnpm-repo", { "package.json": "{}", "pnpm-lock.yaml": "" }, "pnpm test"],
      ["npm-repo", { "package.json": "{}" }, "npm test"],
      ["cargo-repo", { "Cargo.toml": "" }, "cargo test"],
      ["go-repo", { "go.mod": "module example.com/test\n" }, "go test ./..."],
      ["mvn-repo", { "pom.xml": "" }, "mvn test"],
      ["dotnet-repo", { "app.csproj": "" }, "dotnet test"],
      ["make-repo", { Makefile: "test:\n\ttrue\n" }, "make test"],
      ["py-repo", { "pyproject.toml": "" }, "pytest"],
    ];
    for (const [name, files, expected] of cases) {
      const repo = bareRepo(sb, name, `git@github.com:sample-owner/${name}.git`);
      for (const [rel, text] of Object.entries(files))
        NodeFS.writeFileSync(NodePath.join(repo, rel), text);
      const res = await init(sb, [
        "--dry-run",
        "--base-ref",
        "origin/main",
        "--worktree-root",
        "/x",
        repo,
      ]);
      expect(res.out, name).toContain(
        `#   ship-steps.sh ci              ${expected}, then playbook check --ship`,
      );
    }
    const scripted = bareRepo(sb, "scripted", "git@github.com:sample-owner/scripted.git");
    NodeFS.mkdirSync(NodePath.join(scripted, "scripts"));
    NodeFS.writeFileSync(NodePath.join(scripted, "scripts/ci-local.sh"), "#!/bin/sh\n", {
      mode: 0o755,
    });
    NodeFS.writeFileSync(NodePath.join(scripted, "package.json"), "{}");
    const res = await init(sb, [
      "--dry-run",
      "--base-ref",
      "origin/main",
      "--worktree-root",
      "/x",
      scripted,
    ]);
    expect(res.out).toContain('  bash "./scripts/ci-local.sh" || rc=$?\n');
    expect(res.out).toContain("  playbook check --ship || rc=$?\n");
    const empty = bareRepo(sb, "empty", "git@github.com:sample-owner/empty.git");
    const none = await init(sb, [
      "--dry-run",
      "--base-ref",
      "origin/main",
      "--worktree-root",
      "/x",
      empty,
    ]);
    expect(none.out).toContain("playbook check --ship (the repo has no CI entry of its own yet)");
  });

  it("generates steps that run the CI entry with its arguments, then playbook, and refuse a body with no issue", async () => {
    const sb = makeSandbox();
    const repo = bareRepo(sb, "exec-repo", "git@github.com:sample-owner/exec-repo.git");
    NodeFS.mkdirSync(NodePath.join(repo, "scripts"));
    NodeFS.writeFileSync(
      NodePath.join(repo, "scripts/ci-local.sh"),
      '#!/usr/bin/env bash\n[ "$1" = "fast" ] && exit 0 || exit 1\n',
      { mode: 0o755 },
    );
    const base = ["--base-ref", "origin/main", "--worktree-root", "/x"];
    expect((await init(sb, [...base, "--ci-entry", "./scripts/ci-local.sh fast", repo])).code).toBe(
      0,
    );
    const steps = NodePath.join(repo, "scripts/ship/ship-steps.sh");
    expect(bash(sb, repo, [steps, "ci"]).status).toBe(0);
    NodeFS.writeFileSync(
      NodePath.join(repo, "scripts/ci-local.sh"),
      "#!/usr/bin/env bash\nexit 1\n",
    );
    expect(bash(sb, repo, [steps, "ci"]).status).toBe(1);

    const body = NodePath.join(sb.tmp, "body-no-issue.txt");
    NodeFS.writeFileSync(body, "no issue here\n");
    const refused = bash(sb, repo, [steps, "body", body]);
    expect(refused.status).toBe(1);
    expect(refused.stdout).toContain('the PR body names no issue: write "Closes #N"');
    expect(bash(sb, repo, [steps]).status).toBe(2);

    const esc = bareRepo(sb, "esc-repo", "git@github.com:sample-owner/esc-repo.git");
    expect((await init(sb, [...base, "--ci-entry", 'make "x" \\t test', esc])).code).toBe(0);
    const escSteps = NodePath.join(esc, "scripts/ship/ship-steps.sh");
    expect(NodeFS.readFileSync(escSteps, "utf8")).toContain('  make "x" \\t test || rc=$?\n');
    expect(bash(sb, esc, ["-n", escSteps]).status).toBe(0);
  });

  it("--doctor reports each check and fails when the target is not a repository", async () => {
    const sb = makeSandbox();
    const plain = NodePath.join(sb.tmp, "plain");
    NodeFS.mkdirSync(plain);
    const bad = await init(sb, ["--doctor", plain]);
    expect(bad.code).toBe(1);
    expect(bad.out).toBe(
      `ship-queue doctor: ${plain}\n  [FAIL] not a git repository (${plain})\ndoctor summary: 0 passed, 1 failed, 0 warning(s)\n`,
    );

    const repo = sb.seed("sample-owner/doctor-repo");
    const lanes = NodePath.join(sb.tmp, "lanes");
    await init(sb, ["--worktree-root", lanes, "--ci-entry", "true", repo]);
    const good = await init(sb, ["--doctor", repo]);
    expect(good.out).toContain(`  [OK]   git repository (${repo})\n`);
    expect(good.out).toContain("  [OK]   GitHub authentication active (sample-owner)\n");
    expect(good.out).toContain("  [OK]   origin reachable (default branch: main)\n");
    expect(good.out).toContain("  [OK]   base ref 'origin/main' exists locally\n");
    expect(good.out).toContain(
      `  [OK]   worktree root parent is writable (${lanes} can be created)\n`,
    );
    expect(good.out).toContain("  [OK]   .tree-guard.conf declaration valid\n");
    expect(good.out).toContain("  [OK]   scripts/ship/ship-steps.sh executable and syntax valid\n");
    expect(good.out).toMatch(/doctor summary: \d+ passed, 0 failed, \d+ warning\(s\)\n$/);
    expect(good.code).toBe(0);
  });

  it("auto-scaffolds rsi.json when AI/ML/RSI work is present and fails --doctor until valid", async () => {
    const sb = makeSandbox();
    const repo = sb.seed("sample-owner/ai-repo");
    const lanes = NodePath.join(sb.tmp, "ai-lanes");
    NodeFS.mkdirSync(NodePath.join(repo, "scripts/rsi"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(repo, "scripts/rsi/cycle.py"), "pass\n");
    const initRes = await init(sb, ["--worktree-root", lanes, "--ci-entry", "true", repo]);
    expect(initRes.code).toBe(0);
    expect(NodeFS.existsSync(NodePath.join(repo, "rsi.json"))).toBe(true);
    expect(initRes.out).toContain("playbook rsi-check");
    const doc = await init(sb, ["--doctor", repo]);
    expect(doc.code).toBe(1);
    expect(doc.out).toContain("AI/ML/RSI work detected");

    const custom = '{"schema":"marscode-rsi/v1","tier":3}\n';
    NodeFS.writeFileSync(NodePath.join(repo, "rsi.json"), custom);
    const forced = await init(sb, [
      "--force",
      "--worktree-root",
      lanes,
      "--ci-entry",
      "true",
      repo,
    ]);
    expect(forced.code).toBe(0);
    expect(NodeFS.readFileSync(NodePath.join(repo, "rsi.json"), "utf8")).toBe(custom);

    NodeFS.writeFileSync(
      NodePath.join(repo, "playbook.json"),
      JSON.stringify({ contracts: { rsi: { file: "config/custom-rsi.json" } } }),
    );
    const docCustom = await init(sb, ["--doctor", repo]);
    expect(docCustom.code).toBe(1);
    expect(docCustom.out).toContain("config/custom-rsi.json");
  });
});
