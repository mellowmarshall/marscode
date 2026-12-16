// oxlint-disable effecttsgo/node-builtin-import -- Real behavioral tests for mergeGuard, ghApiGuard, and argvGuard.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { checkArgvSecrets } from "./argvGuard.ts";
import { redactGuardCommand } from "@t3tools/guard-protocol/command-redact";
import { loadHostConfig, type HostGuardsConfig } from "./hostConfig.ts";
import { decideGh, isManualMergeDrill } from "./mergeGuard.ts";

function runGit(cwd: string, args: ReadonlyArray<string>): void {
  const res = NodeChildProcess.spawnSync("/usr/bin/git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      PATH: "/usr/bin:/bin",
      HOME: cwd,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
  });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
}

function makeFakeGh(root: string): string {
  const binPath = NodePath.join(root, "fake-gh");
  NodeFS.writeFileSync(
    binPath,
    `#!/bin/sh
if [ "$1" = "alias" ] && [ "$2" = "list" ]; then
  printf 'm:\\tpr merge -R example-org/demo-app\\n'
  printf 'm1:\\tm2\\n'
  printf 'm2:\\tpr merge -R example-org/demo-app\\n'
  printf 'cyc1:\\tcyc2\\n'
  printf 'cyc2:\\tcyc1\\n'
  printf 'shmerge:\\t!gh pr merge 1\\n'
  exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "view" ]; then
  echo "not found" >&2
  exit 1
fi
exit 0
`,
    { mode: 0o755 },
  );
  return binPath;
}

function setupMergeFixture(root: string): {
  readonly config: HostGuardsConfig;
  readonly repoDir: string;
} {
  const bare = NodePath.join(root, "origin.git");
  const repoDir = NodePath.join(root, "repo");
  NodeFS.mkdirSync(bare, { recursive: true });
  NodeFS.mkdirSync(repoDir, { recursive: true });
  runGit(bare, ["init", "--bare", "-b", "main"]);
  runGit(repoDir, ["init", "-b", "main"]);
  runGit(repoDir, ["remote", "add", "origin", bare]);
  NodeFS.mkdirSync(NodePath.join(repoDir, "scripts"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(repoDir, "scripts", "merge-pr.sh"), "#!/bin/sh\n", {
    mode: 0o755,
  });
  NodeFS.writeFileSync(
    NodePath.join(repoDir, ".tree-guard.conf"),
    "ship_repo=example-org/demo-app\nmerge_drill=scripts/merge-pr.sh\n",
    "utf8",
  );
  runGit(repoDir, ["add", "."]);
  runGit(repoDir, ["commit", "-m", "init"]);
  runGit(repoDir, ["push", "-u", "origin", "main"]);
  runGit(repoDir, ["remote", "set-head", "origin", "main"]);
  runGit(repoDir, ["remote", "set-url", "origin", "https://github.com/example-org/demo-app.git"]);
  // The default `gh repo set-default` records, so gh writes without -R target this repo.
  runGit(repoDir, ["config", "remote.origin.gh-resolved", "base"]);

  const fakeGh = makeFakeGh(root);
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
  return {
    config: loadHostConfig({ configPath: cfgPath }),
    repoDir,
  };
}

describe("mergeGuard and ghApiGuard", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks gh pr merge, gh repo sync, gh api REST/GraphQL base writes, aliases, and manual merge drills", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hg-merge-"));
    tempDirs.push(root);
    const { config, repoDir } = setupMergeFixture(root);

    // gh pr merge on in-scope repo (via -R, PR URL, or unresolvable)
    expect(
      decideGh(["pr", "merge", "-R", "example-org/demo-app", "12"], repoDir, config).verdict,
    ).toBe("deny");
    expect(
      decideGh(["pr", "merge", "https://github.com/example-org/demo-app/pull/12"], repoDir, config)
        .verdict,
    ).toBe("deny");
    expect(decideGh(["pr", "merge"], repoDir, config).verdict).toBe("deny");
    // A PR merge outside the owner's orgs is refused by the org guard, naming the repo.
    expect(
      decideGh(["pr", "merge", "-R", "other-org/other-repo", "5"], repoDir, config).reason,
    ).toContain("its target repository other-org/other-repo is outside the owner's orgs");

    // gh repo sync (with and without -b / --branch / -s flags)
    expect(decideGh(["repo", "sync", "example-org/demo-app"], repoDir, config).verdict).toBe(
      "deny",
    );
    expect(
      decideGh(["repo", "sync", "-b", "main", "example-org/demo-app"], repoDir, config).verdict,
    ).toBe("deny");
    expect(
      decideGh(["repo", "sync", "--branch", "main", "example-org/demo-app"], repoDir, config)
        .verdict,
    ).toBe("deny");
    expect(
      decideGh(
        ["repo", "sync", "--branch=main", "-s", "other/fork", "example-org/demo-app"],
        repoDir,
        config,
      ).verdict,
    ).toBe("deny");
    expect(
      decideGh(["repo", "sync", "--branch", "main", "other-org/other-repo"], repoDir, config)
        .verdict,
    ).toBe("allow");
    expect(decideGh(["repo", "sync", "other-org/other-repo"], repoDir, config).verdict).toBe(
      "allow",
    );

    // gh api REST writes (path, full URL, template {owner}/{repo})
    expect(
      decideGh(["api", "-X", "PUT", "repos/example-org/demo-app/pulls/12/merge"], repoDir, config)
        .verdict,
    ).toBe("deny");
    expect(
      decideGh(
        ["api", "-X", "POST", "https://api.github.com/repos/example-org/demo-app/merges"],
        repoDir,
        config,
      ).verdict,
    ).toBe("deny");
    expect(
      decideGh(
        ["api", "-X", "PATCH", "repos/{owner}/{repo}/git/refs/heads/main", "-f", "sha=abc"],
        repoDir,
        config,
      ).verdict,
    ).toBe("deny");
    expect(
      decideGh(
        ["api", "-X", "DELETE", "repos/example-org/demo-app/branches/main/protection"],
        repoDir,
        config,
      ).verdict,
    ).toBe("deny");
    expect(
      decideGh(
        [
          "api",
          "-X",
          "POST",
          "repos/example-org/demo-app/branches/main/rename",
          "-f",
          "new_name=legacy",
        ],
        repoDir,
        config,
      ).verdict,
    ).toBe("deny");
    expect(
      decideGh(
        ["api", "-X", "PUT", "repos/example-org/demo-app/contents/README.md", "-f", "branch=main"],
        repoDir,
        config,
      ).verdict,
    ).toBe("deny");
    // Contents write to non-base feature branch allowed, GET allowed
    expect(
      decideGh(
        [
          "api",
          "-X",
          "PUT",
          "repos/example-org/demo-app/contents/README.md",
          "-f",
          "branch=feat/1",
        ],
        repoDir,
        config,
      ).verdict,
    ).toBe("deny");
    expect(decideGh(["api", "repos/example-org/demo-app/pulls/12"], repoDir, config).verdict).toBe(
      "allow",
    );

    // Repo settings, renames, creation, deletion: owner-only with their own reason, not the merge one
    const repoAdmin = [
      ["api", "-X", "PATCH", "repos/example-org/demo-app", "-f", "name=demo-app-next"],
      ["api", "-X", "DELETE", "repos/example-org/demo-app"],
      ["api", "-X", "POST", "repos/example-org/demo-app/transfer", "-f", "new_owner=x"],
      ["api", "-X", "POST", "orgs/example-org/repos", "-f", "name=fresh"],
      ["repo", "rename", "demo-app-next", "-R", "example-org/demo-app"],
      ["repo", "rename", "demo-app-next"],
      ["repo", "edit", "example-org/demo-app", "--description", "new words"],
      ["repo", "edit", "--enable-wiki=false"],
      ["repo", "delete", "example-org/demo-app", "--yes"],
      ["repo", "create", "example-org/fresh", "--private"],
      ["repo", "create", "fresh"],
    ];
    for (const args of repoAdmin) {
      const verdict = decideGh(args, repoDir, config);
      expect(verdict.verdict, args.join(" ")).toBe("deny");
      expect(verdict.verdict === "deny" ? verdict.reason : "").toContain(
        "repo settings change: owner approval required",
      );
    }
    // The cwd repo is always a candidate target, so a managed cwd needs the owner.
    expect(
      decideGh(["repo", "edit", "other-org/other-repo", "-d", "x"], repoDir, config).verdict,
    ).toBe("deny");
    expect(decideGh(["repo", "view", "example-org/demo-app"], repoDir, config).verdict).toBe(
      "allow",
    );
    expect(decideGh(["api", "repos/example-org/demo-app"], repoDir, config).verdict).toBe("allow");

    // Probes: the target resolves as gh does, value flags never pose as the repo, unknown flags fail closed.
    const outside = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hg-outside-"));
    tempDirs.push(outside);
    const ghRepoEnv = { ...process.env, GH_REPO: "example-org/demo-app" };
    const adminProbes: Array<{ args: string[]; cwd: string; env?: NodeJS.ProcessEnv }> = [
      { args: ["repo", "delete", "--yes"], cwd: outside, env: ghRepoEnv },
      { args: ["repo", "rename", "demo-app-next", "--yes"], cwd: outside, env: ghRepoEnv },
      { args: ["repo", "edit", "--description", "x"], cwd: outside, env: ghRepoEnv },
      { args: ["repo", "delete", "-Rexample-org/demo-app", "--yes"], cwd: outside },
      { args: ["repo", "rename", "next", "--repo=example-org/demo-app"], cwd: outside },
      { args: ["repo", "edit", "--default-branch", "release/v2"], cwd: repoDir },
      { args: ["repo", "edit", "--description", "other-org/other-repo"], cwd: repoDir },
      { args: ["repo", "edit", "--homepage", "other-org/other-repo"], cwd: repoDir },
      { args: ["repo", "edit", "--template", "example-org/demo-app"], cwd: outside },
      { args: ["repo", "fork", "--remote", "example-org/demo-app"], cwd: outside },
      { args: ["repo", "fork", "example-org/demo-app", "--remote", "--clone"], cwd: outside },
      {
        args: ["repo", "deploy-key", "add", "key.pub", "-w", "-R", "example-org/demo-app"],
        cwd: outside,
      },
      { args: ["repo", "deploy-key", "add", "key.pub", "-w"], cwd: repoDir },
      { args: ["repo", "deploy-key", "list", "-R", "example-org/demo-app"], cwd: outside },
      { args: ["repo", "archive", "example-org/demo-app", "-y"], cwd: outside },
      { args: ["repo", "autolink", "create", "X-", "https://x/<num>"], cwd: repoDir },
      {
        args: ["api", "-X", "POST", "repos/other-org/other-repo/forks", "--input", "-"],
        cwd: outside,
      },
      {
        args: ["api", "-X", "POST", "repos/example-org/demo-app/hooks", "-f", "name=web"],
        cwd: outside,
      },
      { args: ["api", "-X", "PUT", "repos/example-org/demo-app/environments/prod"], cwd: outside },
      {
        args: [
          "api",
          "-X",
          "PUT",
          "repos/example-org/demo-app/actions/permissions",
          "-F",
          "enabled=false",
        ],
        cwd: outside,
      },
      { args: ["api", "-X", "PATCH", "repos/example-org/demo-app/invitations/1"], cwd: outside },
      { args: ["api", "-X", "POST", "orgs/example-org/hooks", "-f", "name=web"], cwd: outside },
      { args: ["api", "-X", "PUT", "repos/example-org/demo-app/rulesets/1"], cwd: outside },
      { args: ["repo", "deploy-key", "add", "key.pub", "--allow-write"], cwd: repoDir },
      { args: ["repo", "fork", "other-org/other-repo", "--org", "example-org"], cwd: outside },
      { args: ["api", "-X", "POST", "user/repos", "-f", "name=x"], cwd: outside },
      {
        args: [
          "api",
          "-X",
          "POST",
          "repos/other-org/other-repo/forks",
          "-f",
          "organization=example-org",
        ],
        cwd: outside,
      },
      {
        args: ["api", "-X", "POST", "repos/other-org/tpl/generate", "-f", "owner=example-org"],
        cwd: outside,
      },
      {
        args: ["api", "-X", "PUT", "repos/example-org/demo-app/collaborators/someone"],
        cwd: outside,
      },
      {
        args: ["api", "-X", "POST", "repos/example-org/demo-app/keys", "-f", "key=x"],
        cwd: outside,
      },
    ];
    for (const probe of adminProbes) {
      const verdict = decideGh(
        probe.args,
        probe.cwd,
        config,
        probe.env ? { env: probe.env } : undefined,
      );
      expect(verdict.verdict, probe.args.join(" ")).toBe("deny");
      expect(verdict.verdict === "deny" ? verdict.reason : "").toContain("repo settings change");
    }
    for (const args of [
      ["repo", "view", "example-org/demo-app"],
      ["repo", "clone", "example-org/demo-app"],
      ["api", "-X", "POST", "repos/example-org/demo-app/issues", "-f", "title=t"],
      ["api", "-X", "POST", "repos/example-org/demo-app/issues/3/comments", "-f", "body=b"],
      ["api", "-X", "POST", "repos/example-org/demo-app/pulls/3/reviews", "-f", "event=COMMENT"],
      ["api", "-X", "POST", "repos/example-org/demo-app/labels", "-f", "name=bug"],
      ["api", "-X", "POST", "repos/example-org/demo-app/statuses/abc1234", "-f", "state=success"],
      ["api", "-X", "POST", "repos/example-org/demo-app/check-runs", "-f", "name=ci"],
    ]) {
      expect(decideGh(args, outside, config).verdict, args.join(" ")).toBe("allow");
    }
    // Writes to another org's repo are refused by the org guard.
    for (const args of [
      ["repo", "delete", "other-org/other-repo", "--yes"],
      ["api", "-X", "POST", "repos/other-org/other-repo/forks"],
    ]) {
      expect(decideGh(args, outside, config).verdict, args.join(" ")).toBe("deny");
    }

    // GraphQL mutations refused (raw, unicode-escaped JSON --input, unreadable -F @- / @/dev/stdin), read query allowed
    expect(
      decideGh(
        [
          "api",
          "graphql",
          "-f",
          'query=mutation { mergePullRequest(input:{pullRequestId:"1"}) { clientMutationId } }',
        ],
        repoDir,
        config,
      ).verdict,
    ).toBe("deny");
    expect(
      decideGh(["api", "graphql", "-f", "query={ viewer { login } }"], repoDir, config).verdict,
    ).toBe("allow");
    expect(decideGh(["api", "graphql", "--input", "-"], repoDir, config).verdict).toBe("deny");
    expect(decideGh(["api", "graphql", "-F", "query=@-"], repoDir, config).verdict).toBe("deny");
    expect(decideGh(["api", "graphql", "-F", "query=@/dev/stdin"], repoDir, config).verdict).toBe(
      "deny",
    );
    const unicodeInputPath = NodePath.join(root, "gql-unicode.json");
    NodeFS.writeFileSync(
      unicodeInputPath,
      '{"query":"mutation { \\u006dergePullRequest(input:{pullRequestId:\\"1\\"}) { clientMutationId } }"}',
      "utf8",
    );
    expect(decideGh(["api", "graphql", "--input", unicodeInputPath], repoDir, config).verdict).toBe(
      "deny",
    );

    // Alias expansion (1-hop, 2-hop chain, alias cycle, and shell alias refusal)
    expect(decideGh(["m", "12"], repoDir, config).verdict).toBe("deny");
    expect(decideGh(["m1", "12"], repoDir, config).verdict).toBe("deny");
    expect(decideGh(["cyc1"], repoDir, config).verdict).toBe("deny");
    expect(decideGh(["shmerge"], repoDir, config).verdict).toBe("deny");

    // Manual execution of declared merge drill
    expect(isManualMergeDrill(["./scripts/merge-pr.sh", "12"], repoDir, config)).toBe(true);
    expect(isManualMergeDrill(["echo", "hello"], repoDir, config)).toBe(false);
  });

  it("enforces queue-only gh pr create and base-retargeting while allowing gh issue close", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hg-pr-create-"));
    tempDirs.push(root);
    const { config, repoDir } = setupMergeFixture(root);

    // Direct gh pr create refused in in-scope repo (cwd or -R) with explicit repo slug, allowed out-of-scope
    const createHere = decideGh(
      ["pr", "create", "--title", "Feat", "--body", "Details"],
      repoDir,
      config,
    );
    expect(createHere.verdict).toBe("deny");
    expect(createHere.repo).toBe("example-org/demo-app");
    const createExplicit = decideGh(
      ["pr", "create", "-R", "example-org/demo-app", "-t", "Feat", "-b", "Details"],
      root,
      config,
    );
    expect(createExplicit.verdict).toBe("deny");
    expect(createExplicit.repo).toBe("example-org/demo-app");
    const apiOther = decideGh(
      ["api", "-X", "DELETE", "repos/example-org/other-app/branches/main/protection"],
      repoDir,
      config,
    );
    expect(apiOther.verdict).toBe("deny");
    expect(apiOther.repo).toBe("example-org/other-app");
    const repoDeleteOther = decideGh(
      ["repo", "delete", "example-org/other-app", "--yes"],
      repoDir,
      config,
    );
    expect(repoDeleteOther.verdict).toBe("deny");
    expect(repoDeleteOther.repo).toBe("example-org/other-app");
    expect(
      decideGh(
        ["pr", "create", "-R", "other-org/other-repo", "-t", "Feat", "-b", "x"],
        repoDir,
        config,
      ).verdict,
    ).toBe("deny");

    // gh pr edit retargeting to base branch refused; retargeting to feature branch or editing body allowed
    expect(decideGh(["pr", "edit", "12", "-B", "main"], repoDir, config).verdict).toBe("deny");
    expect(decideGh(["pr", "edit", "12", "--base=main"], repoDir, config).verdict).toBe("deny");
    expect(decideGh(["pr", "edit", "12", "-Brefs/heads/main"], repoDir, config).verdict).toBe(
      "deny",
    );
    expect(
      decideGh(
        ["pr", "edit", "https://github.com/example-org/demo-app/pull/12", "--base", "main"],
        root,
        config,
      ).verdict,
    ).toBe("deny");
    expect(decideGh(["pr", "edit", "12", "--base", "feat/parent"], repoDir, config).verdict).toBe(
      "allow",
    );
    expect(
      decideGh(
        ["pr", "edit", "12", "--title", "Updated", "--body", "Better notes"],
        repoDir,
        config,
      ).verdict,
    ).toBe("allow");
    expect(
      decideGh(
        ["pr", "edit", "12", "-R", "other-org/other-repo", "--base", "main"],
        repoDir,
        config,
      ).verdict,
    ).toBe("deny");

    // REST PATCH repos/{owner}/{repo}/pulls/{n} modifying base to a base branch refused
    expect(
      decideGh(
        ["api", "-X", "PATCH", "repos/example-org/demo-app/pulls/12", "-f", "base=main"],
        repoDir,
        config,
      ).verdict,
    ).toBe("deny");
    expect(
      decideGh(
        ["api", "-X", "PATCH", "repos/{owner}/{repo}/pulls/12", "-f", "base=refs/heads/main"],
        repoDir,
        config,
      ).verdict,
    ).toBe("deny");
    const patchBaseJson = NodePath.join(root, "patch-base.json");
    NodeFS.writeFileSync(patchBaseJson, JSON.stringify({ base: "main", title: "x" }), "utf8");
    expect(
      decideGh(
        ["api", "-X", "PATCH", "repos/example-org/demo-app/pulls/12", "--input", patchBaseJson],
        repoDir,
        config,
      ).verdict,
    ).toBe("deny");
    expect(
      decideGh(
        ["api", "-X", "PATCH", "repos/example-org/demo-app/pulls/12", "--input", "-"],
        repoDir,
        config,
      ).verdict,
    ).toBe("deny");
    // REST PATCH modifying only body or non-base branch allowed
    expect(
      decideGh(
        ["api", "-X", "PATCH", "repos/example-org/demo-app/pulls/12", "-f", "base=feat/parent"],
        repoDir,
        config,
      ).verdict,
    ).toBe("allow");
    expect(
      decideGh(
        ["api", "-X", "PATCH", "repos/example-org/demo-app/pulls/12", "-f", "body=Updated body"],
        repoDir,
        config,
      ).verdict,
    ).toBe("allow");

    // GraphQL updatePullRequest modifying baseRefName to a base branch refused (inline, variable, JSON input)
    expect(
      decideGh(
        [
          "api",
          "graphql",
          "-f",
          'query=mutation { updatePullRequest(input:{pullRequestId:"1", baseRefName:"main"}) { clientMutationId } }',
        ],
        repoDir,
        config,
      ).verdict,
    ).toBe("deny");
    expect(
      decideGh(
        [
          "api",
          "graphql",
          "-f",
          'query=mutation($b: String!) { updatePullRequest(input:{pullRequestId:"1", baseRefName:$b}) { clientMutationId } }',
          "-f",
          "b=main",
        ],
        repoDir,
        config,
      ).verdict,
    ).toBe("deny");
    const gqlVarJson = NodePath.join(root, "gql-retarget.json");
    NodeFS.writeFileSync(
      gqlVarJson,
      JSON.stringify({
        query:
          "mutation($input: UpdatePullRequestInput!) { updatePullRequest(input: $input) { clientMutationId } }",
        variables: { input: { pullRequestId: "1", baseRefName: "main" } },
      }),
      "utf8",
    );
    expect(decideGh(["api", "graphql", "--input", gqlVarJson], repoDir, config).verdict).toBe(
      "deny",
    );
    // GraphQL updatePullRequest targeting a non-base branch or editing body/title allowed
    expect(
      decideGh(
        [
          "api",
          "graphql",
          "-f",
          'query=mutation { updatePullRequest(input:{pullRequestId:"1", baseRefName:"feat/parent"}) { clientMutationId } }',
        ],
        repoDir,
        config,
      ).verdict,
    ).toBe("allow");
    // B4 regressions: G1 (nested x[b] + variable default), G2 (comma before colon + safe alias),
    // G3 (comment before colon + unused zz[baseRefName]), G11 (comment before colon + safe alias)
    expect(
      decideGh(
        [
          "api",
          "graphql",
          "-f",
          'query=mutation($b:String="main"){updatePullRequest(input:{pullRequestId:"1",baseRefName:$b}){clientMutationId}}',
          "-f",
          "x[b]=feature",
        ],
        repoDir,
        config,
      ).verdict,
    ).toBe("deny");
    expect(
      decideGh(
        [
          "api",
          "graphql",
          "-f",
          'query=mutation{a:updatePullRequest(input:{pullRequestId:"1",baseRefName:"feature"}){clientMutationId} b:updatePullRequest(input:{pullRequestId:"1",baseRefName,:"main"}){clientMutationId}}',
        ],
        repoDir,
        config,
      ).verdict,
    ).toBe("deny");
    expect(
      decideGh(
        [
          "api",
          "graphql",
          "-f",
          'query=mutation{updatePullRequest(input:{pullRequestId:"1",baseRefName#c\n:"main"}){clientMutationId}}',
          "-f",
          "zz[baseRefName]=feature",
        ],
        repoDir,
        config,
      ).verdict,
    ).toBe("deny");
    expect(
      decideGh(
        [
          "api",
          "graphql",
          "-f",
          'query=mutation{a:updatePullRequest(input:{pullRequestId:"1",baseRefName:"feature"}){clientMutationId} b:updatePullRequest(input:{pullRequestId:"1",baseRefName#c\n:"main"}){clientMutationId}}',
        ],
        repoDir,
        config,
      ).verdict,
    ).toBe("deny");
    // {branch} placeholder bypass regressions (GraphQL -F variable, GraphQL nested input, REST PATCH pull base, REST git/refs)
    expect(
      decideGh(
        [
          "api",
          "graphql",
          "-f",
          'query=mutation($b:String!){updatePullRequest(input:{pullRequestId:"1",baseRefName:$b}){clientMutationId}}',
          "-F",
          "b={branch}",
        ],
        repoDir,
        config,
      ).verdict,
    ).toBe("deny");
    expect(
      decideGh(
        [
          "api",
          "graphql",
          "-f",
          "query=mutation($in:UpdatePullRequestInput!){updatePullRequest(input:$in){clientMutationId}}",
          "-F",
          "in[pullRequestId]=1",
          "-F",
          "in[baseRefName]={branch}",
        ],
        repoDir,
        config,
      ).verdict,
    ).toBe("deny");
    expect(
      decideGh(
        ["api", "-X", "PATCH", "repos/example-org/demo-app/pulls/12", "-F", "base={branch}"],
        repoDir,
        config,
      ).verdict,
    ).toBe("deny");
    expect(
      decideGh(
        ["api", "-X", "PATCH", "repos/{owner}/{repo}/git/refs/heads/{branch}", "-f", "sha=abc"],
        repoDir,
        config,
      ).verdict,
    ).toBe("deny");
    // Safe response selection of baseRefName without setting input.baseRefName is allowed
    expect(
      decideGh(
        [
          "api",
          "graphql",
          "-f",
          'query=mutation{updatePullRequest(input:{pullRequestId:"1",title:"hi"}){pullRequest{baseRefName}}}',
        ],
        repoDir,
        config,
      ).verdict,
    ).toBe("allow");
    expect(
      decideGh(
        [
          "api",
          "graphql",
          "-f",
          'query=mutation { updatePullRequest(input:{pullRequestId:"1", title:"New title"}) { clientMutationId } }',
        ],
        repoDir,
        config,
      ).verdict,
    ).toBe("allow");

    // Explicitly do NOT block gh issue close or REST issue state closing
    expect(decideGh(["issue", "close", "42"], repoDir, config).verdict).toBe("allow");
    expect(
      decideGh(
        ["issue", "close", "-R", "example-org/demo-app", "42", "-r", "completed"],
        root,
        config,
      ).verdict,
    ).toBe("allow");
    expect(
      decideGh(
        ["api", "-X", "PATCH", "repos/example-org/demo-app/issues/42", "-f", "state=closed"],
        repoDir,
        config,
      ).verdict,
    ).toBe("allow");
  });

  it("blocks B1-B7 bypasses: pr new, REST POST pulls, GraphQL createPullRequest/escapes/nested fields, and GH_REPO fallback", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hg-b1-b7-"));
    tempDirs.push(root);
    const { config, repoDir } = setupMergeFixture(root);

    // B1: gh pr new treated identically to gh pr create
    expect(
      decideGh(["pr", "new", "--title", "Feat", "--body", "Details"], repoDir, config).verdict,
    ).toBe("deny");
    expect(
      decideGh(["pr", "new", "-R", "example-org/demo-app", "-t", "Feat"], root, config).verdict,
    ).toBe("deny");
    expect(
      decideGh(["pr", "new", "-R", "other-org/other-repo", "-t", "Feat"], repoDir, config).verdict,
    ).toBe("deny");

    // B2: REST POST repos/<in-scope>/pulls denied when !queued, allowed out-of-scope
    expect(
      decideGh(
        [
          "api",
          "-X",
          "POST",
          "repos/example-org/demo-app/pulls",
          "-f",
          "title=Direct",
          "-f",
          "head=feat/x",
          "-f",
          "base=main",
        ],
        repoDir,
        config,
      ).verdict,
    ).toBe("deny");
    expect(
      decideGh(
        ["api", "repos/example-org/demo-app/pulls", "-f", "title=ImplicitPost"],
        repoDir,
        config,
      ).verdict,
    ).toBe("deny");
    expect(
      decideGh(
        ["api", "-X", "POST", "repos/other-org/other-repo/pulls", "-f", "title=Ok"],
        repoDir,
        config,
      ).verdict,
    ).toBe("deny");

    // B3: GraphQL createPullRequest denied (inline and unicode-escaped JSON input)
    expect(
      decideGh(
        [
          "api",
          "graphql",
          "-f",
          'query=mutation { createPullRequest(input:{repositoryId:"R1",baseRefName:"main",headRefName:"feat",title:"x"}) { pullRequest { id } } }',
        ],
        repoDir,
        config,
      ).verdict,
    ).toBe("deny");
    const createPrJson = NodePath.join(root, "gql-create-pr.json");
    NodeFS.writeFileSync(
      createPrJson,
      '{"query":"mutation { \\u0063reatePullRequest(input:{repositoryId:\\"R1\\"}) { clientMutationId } }"}',
      "utf8",
    );
    expect(decideGh(["api", "graphql", "--input", createPrJson], repoDir, config).verdict).toBe(
      "deny",
    );

    // B4-B5: Fail-closed GraphQL updatePullRequest touching baseRefName
    // Nested field syntax (-F / -f input[baseRefName]=...)
    expect(
      decideGh(
        [
          "api",
          "graphql",
          "-f",
          "query=mutation($input: UpdatePullRequestInput!) { updatePullRequest(input: $input) { clientMutationId } }",
          "-F",
          "input[baseRefName]=main",
        ],
        repoDir,
        config,
      ).verdict,
    ).toBe("deny");
    expect(
      decideGh(
        [
          "api",
          "graphql",
          "-f",
          "query=mutation($input: UpdatePullRequestInput!) { updatePullRequest(input: $input) { clientMutationId } }",
          "-f",
          "input[baseRefName]=main",
        ],
        repoDir,
        config,
      ).verdict,
    ).toBe("deny");
    expect(
      decideGh(
        [
          "api",
          "graphql",
          "-f",
          "query=mutation($input: UpdatePullRequestInput!) { updatePullRequest(input: $input) { clientMutationId } }",
          "-f",
          "input[baseRefName]=feat/parent",
        ],
        repoDir,
        config,
      ).verdict,
    ).toBe("allow");
    // GraphQL unicode escape inside string literal
    expect(
      decideGh(
        [
          "api",
          "graphql",
          "-f",
          'query=mutation { updatePullRequest(input:{pullRequestId:"1", baseRefName:"\\u006dain"}) { clientMutationId } }',
        ],
        repoDir,
        config,
      ).verdict,
    ).toBe("deny");
    // GraphQL block string
    expect(
      decideGh(
        [
          "api",
          "graphql",
          "-f",
          'query=mutation { updatePullRequest(input:{pullRequestId:"1", baseRefName:"""main"""}) { clientMutationId } }',
        ],
        repoDir,
        config,
      ).verdict,
    ).toBe("deny");
    // Unresolved variable & unreadable @-
    expect(
      decideGh(
        [
          "api",
          "graphql",
          "-f",
          'query=mutation($b: String!) { updatePullRequest(input:{pullRequestId:"1", baseRefName:$b}) { clientMutationId } }',
        ],
        repoDir,
        config,
      ).verdict,
    ).toBe("deny");
    expect(
      decideGh(
        [
          "api",
          "graphql",
          "-f",
          "query=mutation($input: UpdatePullRequestInput!) { updatePullRequest(input: $input) { clientMutationId } }",
          "-F",
          "input[baseRefName]=@-",
        ],
        repoDir,
        config,
      ).verdict,
    ).toBe("deny");

    // B6-B7: GH_REPO env fallback from out-of-scope cwd (and explicit -R precedence)
    const ghRepoEnv = { GH_REPO: "example-org/demo-app" };
    expect(
      decideGh(["pr", "create", "-t", "From env", "-b", "Body"], root, config, { env: ghRepoEnv })
        .verdict,
    ).toBe("deny");
    expect(
      decideGh(["pr", "new", "-t", "From env", "-b", "Body"], root, config, { env: ghRepoEnv })
        .verdict,
    ).toBe("deny");
    expect(
      decideGh(["pr", "edit", "3", "-B", "main"], root, config, { env: ghRepoEnv }).verdict,
    ).toBe("deny");
    expect(
      decideGh(
        ["api", "-X", "POST", "repos/{owner}/{repo}/pulls", "-f", "title=EnvPull"],
        root,
        config,
        { env: ghRepoEnv },
      ).verdict,
    ).toBe("deny");
    // Explicit -R takes precedence over GH_REPO, and a repo outside the orgs is refused.
    expect(
      decideGh(
        ["pr", "create", "-R", "other-org/other-repo", "-t", "Other", "-b", "Body"],
        root,
        config,
        { env: ghRepoEnv },
      ).reason,
    ).toContain("its target repository other-org/other-repo is outside the owner's orgs");
  });
});

describe("org guard: gh writes stay in the owner's orgs", () => {
  const roots: string[] = [];
  const children: NodeChildProcess.ChildProcess[] = [];
  afterEach(() => {
    for (const child of children.splice(0)) child.kill("SIGKILL");
    for (const dir of roots.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
  });

  /** The repo real gh targets, offline: a dead proxy stops the request; GH_DEBUG prints it first. */
  const realGhTarget = (cwd: string, args: ReadonlyArray<string>) =>
    new Promise<string>((resolve, reject) => {
      const child = NodeChildProcess.spawn("/usr/bin/gh", args, {
        cwd,
        env: {
          PATH: "/usr/bin:/bin",
          HOME: cwd,
          GH_CONFIG_DIR: NodePath.join(cwd, ".gh-config"),
          GH_TOKEN: "placeholder-token",
          GH_PROMPT_DISABLED: "1",
          GH_DEBUG: "api",
          HTTPS_PROXY: "http://127.0.0.1:9",
          GIT_CONFIG_GLOBAL: "/dev/null",
        },
      });
      children.push(child);
      let out = "";
      child.stderr.on("data", (chunk: Buffer) => {
        out += chunk.toString("utf8");
        if (/"owner":"[^"]+"/.test(out) && /"repo":"[^"]+"/.test(out)) resolve(out);
      });
      child.on("close", () => reject(new Error(`gh printed no target:\n${out}`)));
    });

  it("refuses an implicit write in a fork checkout, where real gh picks the upstream", async () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hg-org-"));
    roots.push(root);
    const { config } = setupMergeFixture(root);
    const fork = NodePath.join(root, "fork");
    NodeFS.mkdirSync(fork);
    runGit(fork, ["init", "-q", "-b", "main"]);
    runGit(fork, ["remote", "add", "origin", "https://github.com/example-org/demo-app.git"]);
    runGit(fork, ["remote", "add", "upstream", "https://github.com/upstream-org/project.git"]);

    expect(await realGhTarget(fork, ["issue", "list"])).toContain('"owner":"upstream-org"');
    const refused = decideGh(["issue", "create", "-t", "Bug", "-b", "x"], fork, config, {
      env: {},
    });
    expect(refused.reason).toContain("no -R names its repository and no gh default is set");
    expect(refused.reason).toContain("Pass -R <org>/<repo>");

    const named = ["issue", "create", "-R", "example-org/demo-app", "-t", "Bug"];
    expect(decideGh(named, fork, config, { env: {} }).verdict).toBe("allow");
    expect(
      decideGh(["issue", "comment", "3", "-R", "upstream-org/project", "-b", "x"], fork, config, {
        env: {},
      }).reason,
    ).toContain("its target repository upstream-org/project is outside the owner's orgs");
    expect(decideGh(["issue", "view", "3"], fork, config, { env: {} }).verdict).toBe("allow");

    // With the default `gh repo set-default` records on origin, gh and the guard both use origin.
    runGit(fork, ["config", "remote.origin.gh-resolved", "base"]);
    expect(await realGhTarget(fork, ["issue", "list"])).toContain('"owner":"example-org"');
    const implicit = ["issue", "create", "-t", "Bug", "-b", "x"];
    expect(decideGh(implicit, fork, config, { env: {} }).verdict).toBe("allow");
  });
});

describe("argvGuard command-line secret detection and redaction", () => {
  it("refuses and redacts credentials in curl, wget, httpie, and fly ssh", () => {
    const authHdr = checkArgvSecrets([
      "curl",
      "-H",
      "Authorization: Bearer super-secret-token",
      "https://api.example.com/v1",
    ]);
    expect(authHdr.verdict).toBe("deny");
    expect(authHdr.redactedCommand.join(" ")).not.toContain("super-secret-token");

    const userPass = checkArgvSecrets(["curl", "-u", "alice:s3cr3t", "https://api.example.com"]);
    expect(userPass.verdict).toBe("deny");
    expect(userPass.redactedCommand.join(" ")).not.toContain("s3cr3t");

    const urlCreds = checkArgvSecrets(["wget", "https://bob:pass123@example.com/file"]);
    expect(urlCreds.verdict).toBe("deny");
    expect(urlCreds.redactedCommand.join(" ")).not.toContain("pass123");

    const querySecret = checkArgvSecrets(["http", "https://api.example.com/data?api_key=tok999"]);
    expect(querySecret.verdict).toBe("deny");
    expect(querySecret.redactedCommand.join(" ")).not.toContain("tok999");

    const flyRemote = checkArgvSecrets([
      "fly",
      "ssh",
      "console",
      "-a",
      "example-api",
      "-C",
      "API_TOKEN=secretval node check.js",
    ]);
    expect(flyRemote.verdict).toBe("deny");
    expect(flyRemote.redactedCommand.join(" ")).not.toContain("secretval");

    const flyTok = checkArgvSecrets(["flyctl", "ssh", "console", "-t", "fo1_secret"]);
    expect(flyTok.verdict).toBe("deny");
    expect(flyTok.redactedCommand.join(" ")).not.toContain("fo1_secret");

    // Safe invocations pass
    expect(
      checkArgvSecrets(["curl", "-H", "@headers.txt", "https://api.example.com"]).verdict,
    ).toBe("allow");
    expect(checkArgvSecrets(["curl", "-u", "alice", "https://api.example.com"]).verdict).toBe(
      "allow",
    );
    expect(
      checkArgvSecrets(["fly", "ssh", "console", "-a", "example-api", "-C", "ls -la"]).verdict,
    ).toBe("allow");
  });

  it("redacts secrets across env assignments, git extraHeader, gh secret, npm _authToken, docker login, and mysql", () => {
    const cases: ReadonlyArray<{
      readonly argv: ReadonlyArray<string>;
      readonly secret: string;
    }> = [
      {
        argv: ["env", "AWS_SECRET_ACCESS_KEY=akia_supersecret", "cmd"],
        secret: "akia_supersecret",
      },
      { argv: ["env", "STRIPE_SECRET_KEY=sk_live_99999", "cmd"], secret: "sk_live_99999" },
      {
        argv: ["git", "-c", "http.extraHeader=Authorization: Basic dXNlcjpwYXNz", "push"],
        secret: "dXNlcjpwYXNz",
      },
      {
        argv: ["git", "-chttp.https://example.com.extraHeader=Bearer tok123", "push"],
        secret: "tok123",
      },
      {
        argv: ["gh", "secret", "set", "MY_SECRET", "--body", "gh_secret_val"],
        secret: "gh_secret_val",
      },
      {
        argv: ["gh", "secret", "set", "MY_SECRET", "-b", "gh_short_val"],
        secret: "gh_short_val",
      },
      {
        argv: ["gh", "secret", "set", "MY_SECRET", "-bgh_attached_val"],
        secret: "gh_attached_val",
      },
      {
        argv: ["npm", "publish", "--//registry.npmjs.org/:_authToken=npm_tok_abc"],
        secret: "npm_tok_abc",
      },
      {
        argv: ["npm", "config", "set", "//registry.npmjs.org/:_authToken", "npm_tok_def"],
        secret: "npm_tok_def",
      },
      {
        argv: ["docker", "login", "-u", "bot", "-p", "dock_pass_123", "ghcr.io"],
        secret: "dock_pass_123",
      },
      {
        argv: ["docker", "login", "-u", "bot", "-pdock_pass_456", "ghcr.io"],
        secret: "dock_pass_456",
      },
      {
        argv: ["mysql", "-u", "root", "-pmysql_pass_789", "appdb"],
        secret: "mysql_pass_789",
      },
    ];
    for (const tc of cases) {
      const redacted = redactGuardCommand(tc.argv).join(" ");
      expect(redacted).not.toContain(tc.secret);
    }

    // Non-secret flags like --author remain intact
    expect(redactGuardCommand(["git", "commit", "--author=alice", "-m", "hello"])).toEqual([
      "git",
      "commit",
      "--author=alice",
      "-m",
      "hello",
    ]);
  });
});
