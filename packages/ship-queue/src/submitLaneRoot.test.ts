// oxlint-disable effecttsgo/node-builtin-import -- Submit checks over real temporary git repositories laid out as on the Mac.
// Regression: a host with no /data (the Mac) ships from its T3 worktrees. The legacy
// devtools queue refused every worktree outside the repo's declared ship_worktree_root
// ("... is not under <lane root>: lanes ship from a worktree there"). The MarsCode
// submit and preflight checks never hold a worktree to that one, host-independent path.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { defaultDeps } from "./cli.ts";
import { nodeProcessRunner } from "./nodeProcess.ts";
import { checkSubmission } from "./submit.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function git(cwd: string, args: ReadonlyArray<string>): string {
  const res = NodeChildProcess.spawnSync(
    "git",
    ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
  );
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

describe("submit checks on a host with no /data", () => {
  it("accept a worktree under ~/.t3/worktrees/<repo> when the declaration names a lane root this host lacks", async () => {
    const tmp = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sq-lane-")));
    cleanups.push(() => NodeFS.rmSync(tmp, { recursive: true, force: true }));
    const home = NodePath.join(tmp, "Users", "dev");
    const remote = NodePath.join(tmp, "remotes", "acme-fixture", "sample-repo.git");
    NodeFS.mkdirSync(remote, { recursive: true });
    git(remote, ["init", "-q", "--bare", "-b", "main"]);
    const primary = NodePath.join(home, "Dev", "sample-repo");
    NodeFS.mkdirSync(NodePath.dirname(primary), { recursive: true });
    git(tmp, ["clone", "-q", remote, primary]);
    git(primary, ["config", "user.name", "Fixture Lane"]);
    git(primary, ["config", "user.email", "lane@example.invalid"]);
    // A declaration as repos write it: one lane root for every host, on a volume the Mac does not have.
    NodeFS.writeFileSync(
      NodePath.join(primary, ".tree-guard.conf"),
      "base_ref=origin/main\nship_repo=sample-repo\nship_gh_repo=acme-fixture/sample-repo\nship_worktree_root=/data/lanes/sample-repo\n",
    );
    git(primary, ["add", "-A"]);
    git(primary, ["commit", "-q", "-m", "init"]);
    git(primary, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
    git(primary, ["remote", "set-head", "origin", "main"]);

    const branch = "fix/one-badge";
    const worktree = NodePath.join(home, ".t3", "worktrees", "sample-repo", "one-badge");
    git(primary, ["worktree", "add", "-q", "-b", branch, worktree, "origin/main"]);
    NodeFS.writeFileSync(NodePath.join(worktree, "badge.txt"), "one badge\n");
    git(worktree, ["add", "-A"]);
    git(worktree, ["commit", "-q", "-m", "one badge"]);

    const root = NodePath.join(tmp, "queue");
    const res = await checkSubmission(
      { ...defaultDeps(root), run: nodeProcessRunner },
      { worktree, branch },
    );

    if (!res.ok) throw new Error(`preflight refused: ${res.reason}`);
    expect(res.value.worktree).toBe(worktree);
    expect(res.value.primary).toBe(primary);
    // The declaration was read at the base, and its lane root is not a gate on this host.
    expect(res.value.decl?.worktreeRoot).toBe("/data/lanes/sample-repo");
  });
});
